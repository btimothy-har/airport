use super::controller_command::{CONTROLLER_TEMPLATE, SpacePaths, controller_argv};
use super::folder_claim::FolderClaimErrorKind;
use super::tower_store::TowerClient;
use super::tower_tab::{
    ClaimTicket, FolderClaimContext, TowerTabContext, check_folder_available, claim_before_open,
    ensure_tower_panes, find_controller_tab, open_controller, rollback_claim, tower_tab,
};
use super::types::{AppSpace, AppTab, AppTerminal};
use crate::http::{BaseUrl, RawResponse, RetryPolicy, Transport, TransportError};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::{Clock, SystemClock};
use airport_protocol::{ControllerRecord, Tower};
use std::cell::Cell;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

type RecordedCall = (String, String, Option<String>);

struct TabFixture {
    root: PathBuf,
    install: PathBuf,
    home: PathBuf,
    folder: String,
    tok: PathBuf,
    p: SpacePaths,
    clock: FixedClock,
}
impl TabFixture {
    fn new(tag: &str, now_ms: i64) -> Self {
        let ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let raw_dir =
            std::env::temp_dir().join(format!("airport-tt-{tag}-{}-{ns}", std::process::id()));
        fs::create_dir_all(&raw_dir).unwrap();
        let root = fs::canonicalize(&raw_dir).unwrap();
        let install = root.join("install");
        let tpl = install.join(CONTROLLER_TEMPLATE);
        fs::create_dir_all(tpl.parent().unwrap()).unwrap();
        fs::write(&tpl, "controller of {{label}}\n{{scope}}\n").unwrap();
        let home = root.join("state");
        let folder_p = root.join("alpha");
        fs::create_dir_all(&folder_p).unwrap();
        let tok = root.join("tok_1.tok");
        fs::write(&tok, "secret").unwrap();
        let p = SpacePaths::new(&home, "sp1").unwrap();
        Self {
            root,
            install,
            home,
            folder: folder_p.display().to_string(),
            tok,
            p,
            clock: FixedClock(Cell::new(now_ms)),
        }
    }
    fn ctx<'a>(&'a self, runner: &'a dyn CommandRunner) -> TowerTabContext<'a> {
        TowerTabContext {
            install: &self.install,
            home: &self.home,
            user_home: &self.root,
            runner,
            clock: &self.clock,
        }
    }
    fn mint_json(&self, id: &str) -> String {
        format!(
            r#"{{"token_id":"{id}","token_file":"{}","role":"controller","terminal_key":"controller:sp1"}}"#,
            self.tok.display()
        )
    }
    fn claim_json(&self, tower: &str, tok: &str) -> String {
        format!(
            r#"{{"place_key":"{}","tower_id":"{tower}","token_id":"{tok}","claimed_at":1000}}"#,
            self.folder
        )
    }
    fn claims_json(&self, tower: &str, tok: &str) -> String {
        format!(r#"{{"claims":[{}]}}"#, self.claim_json(tower, tok))
    }
    fn conflict_json(&self, tower: &str) -> String {
        format!(
            r#"{{"error":"folder_claimed","message":"held","claim":{{"place_key":"{}","tower_id":"{tower}"}}}}"#,
            self.folder
        )
    }
    fn symlink_token(&self) -> PathBuf {
        let link = self.p.dir.join("controller.token");
        fs::create_dir_all(&self.p.dir).unwrap();
        let _ = fs::remove_file(&link);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&self.tok, &link).unwrap();
        link
    }
}
impl Drop for TabFixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct FixedClock(Cell<i64>);
impl Clock for FixedClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, _: Duration) {}
    fn epoch_ms(&self) -> i64 {
        self.0.get()
    }
}

#[derive(Clone)]
struct FakeHttp {
    calls: Arc<Mutex<Vec<RecordedCall>>>,
    resps: Arc<Mutex<Vec<RawResponse>>>,
}
impl FakeHttp {
    fn new(resps: &[RawResponse]) -> Self {
        Self {
            calls: Arc::new(Mutex::new(Vec::new())),
            resps: Arc::new(Mutex::new(resps.to_vec())),
        }
    }
    fn store(&self, home: &Path) -> TowerClient<Self, SystemClock> {
        let z = RetryPolicy {
            window: Duration::ZERO,
            initial_delay: Duration::ZERO,
            max_delay: Duration::ZERO,
        };
        TowerClient::with_parts(
            self.clone(),
            SystemClock,
            BaseUrl::Static("http://x".into()),
            None,
            home.into(),
            z,
        )
    }
    fn calls(&self) -> Vec<RecordedCall> {
        self.calls.lock().unwrap().clone()
    }
    fn has(&self, m: &str, path: &str) -> bool {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .any(|(cm, cp, _)| cm == m && cp == path)
    }
    fn body_of(&self, m: &str, path: &str) -> Option<serde_json::Value> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .rev()
            .find(|(cm, cp, _)| cm == m && cp == path)
            .and_then(|(_, _, b)| b.as_deref())
            .and_then(|s| serde_json::from_str(s).ok())
    }
}
impl Transport for FakeHttp {
    fn send(
        &self,
        m: &str,
        url: &str,
        _: Option<&str>,
        body: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        let path = url.strip_prefix("http://x").unwrap_or(url);
        self.calls
            .lock()
            .unwrap()
            .push((m.into(), path.into(), body.map(String::from)));
        Ok(self.resps.lock().unwrap().remove(0))
    }
}

struct ScriptedRunner<F> {
    handler: F,
}
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for ScriptedRunner<F> {
    fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
        (self.handler)(prog, args)
    }
}

fn raw(status: u16, body: &str) -> RawResponse {
    RawResponse {
        status,
        reason: String::new(),
        body: body.into(),
    }
}
fn fail(s: &str) -> CommandOutput {
    CommandOutput {
        code: 1,
        stdout: String::new(),
        stderr: s.into(),
    }
}

fn mk_tower(id: &str, folder: &str) -> Tower {
    Tower {
        id: id.into(),
        place_key: folder.into(),
        place_path: folder.into(),
        repo_label: Some("alpha".into()),
        controller_terminal_key: Some(format!("controller:{id}")),
        taken_from: None,
        reports_enabled: false,
        created_at: 1_000,
        label: Some("alpha".into()),
        folder: Some(folder.into()),
        space_folder: Some(folder.into()),
        repo: None,
        controller: None,
    }
}

#[test]
fn claim_before_open_retries_own_old_token_and_never_releases_other_towers_claim() {
    let f = TabFixture::new("claim", 10_000);
    let base = mk_tower("sp1", &f.folder);
    let t_json = serde_json::to_string(&base).unwrap();
    let mint = f.mint_json("tok_1");

    // 1. Race lost to sp-other: never releases sp-other's claim, revokes own minted token.
    let http_race = FakeHttp::new(&[
        raw(201, &t_json),
        raw(201, &mint),
        raw(409, &f.conflict_json("sp-other")),
        raw(200, &f.claims_json("sp-other", "tok_o")),
        raw(204, ""),
    ]);
    let err = claim_before_open(&http_race.store(&f.home), &f.p, &base).unwrap_err();
    assert_eq!(err.kind, FolderClaimErrorKind::FolderClaimed);
    assert!(
        !http_race
            .calls()
            .iter()
            .any(|(m, path, _)| m == "DELETE" && path.contains("/claim"))
    );
    assert!(http_race.has("DELETE", "/api/v1/tokens/tok_1"));
    assert!(fs::symlink_metadata(f.p.dir.join("controller.token")).is_err());

    // 2. Own-tower older-token conflict: CAS-releases old token and claims under new token.
    let http_own = FakeHttp::new(&[
        raw(201, &t_json),
        raw(201, &mint),
        raw(409, &f.conflict_json("sp1")),
        raw(200, &f.claims_json("sp1", "tok_old")),
        raw(204, ""),
        raw(200, &f.claim_json("sp1", "tok_1")),
    ]);
    let ticket = claim_before_open(&http_own.store(&f.home), &f.p, &base).unwrap();
    assert!(ticket.minted_here);
    assert_eq!(ticket.token_id.as_deref(), Some("tok_1"));
    assert!(http_own.has(
        "DELETE",
        "/api/v1/towers/sp1/claim?expected_token_id=tok_old"
    ));
}

#[test]
fn rollback_claim_handles_minted_and_reused_tokens_and_folder_claim_context_reads_live_once() {
    let f = TabFixture::new("rb-ctx", 10_000);
    let base = mk_tower("sp1", &f.folder);
    let t_json = serde_json::to_string(&base).unwrap();
    let known = HashMap::new();

    // 1. Lazy live reader runs 0 times when unclaimed and at most once across repeated foreign claims.
    let live_reads = Cell::new(0usize);
    let read_live = || {
        live_reads.set(live_reads.get() + 1);
        None
    };
    let cc = FolderClaimContext::new(&[], &known, &read_live);
    let noop = ScriptedRunner {
        handler: |_: &str, _: &[&str]| fail("unexpected"),
    };
    let http_free = FakeHttp::new(&[raw(200, r#"{"claims":[]}"#)]);
    check_folder_available(
        &f.ctx(&noop),
        &http_free.store(&f.home),
        &f.folder,
        "sp1",
        Some(&cc),
        None,
    )
    .unwrap();
    assert_eq!(live_reads.get(), 0);
    for _ in 0..2 {
        let http_held = FakeHttp::new(&[raw(200, &f.claims_json("sp-other", "tok_o"))]);
        let err = check_folder_available(
            &f.ctx(&noop),
            &http_held.store(&f.home),
            &f.folder,
            "sp1",
            Some(&cc),
            None,
        )
        .unwrap_err();
        assert_eq!(err.kind, FolderClaimErrorKind::FolderClaimed);
    }
    assert_eq!(live_reads.get(), 1);

    // 2. Minted token rollback revokes token and removes controller.token link.
    let link = f.symlink_token();
    let minted_t = ClaimTicket {
        token_file: link.clone(),
        token_id: Some("tok_1".into()),
        minted_here: true,
    };
    let http_rb1 = FakeHttp::new(&[raw(204, "")]);
    rollback_claim(&http_rb1.store(&f.home), &f.p, "sp1", &minted_t, true);
    assert!(http_rb1.has("DELETE", "/api/v1/tokens/tok_1"));
    assert!(fs::symlink_metadata(&link).is_err());

    // 3. Reused token rollback CAS-releases claim, keeps token link, and next claim_before_open re-claims.
    f.symlink_token();
    let reused_t = ClaimTicket {
        token_file: link.clone(),
        token_id: Some("tok_1".into()),
        minted_here: false,
    };
    let http_rb2 = FakeHttp::new(&[raw(204, "")]);
    rollback_claim(&http_rb2.store(&f.home), &f.p, "sp1", &reused_t, true);
    assert!(http_rb2.has("DELETE", "/api/v1/towers/sp1/claim?expected_token_id=tok_1"));
    assert!(
        !http_rb2
            .calls()
            .iter()
            .any(|(m, path, _)| m == "DELETE" && path.starts_with("/api/v1/tokens/"))
    );
    assert!(link.exists());
    let http_re = FakeHttp::new(&[raw(201, &t_json), raw(200, &f.claim_json("sp1", "tok_1"))]);
    assert!(
        !claim_before_open(&http_re.store(&f.home), &f.p, &base)
            .unwrap()
            .minted_here
    );
}

struct RecordingRunner<F> {
    calls: Mutex<Vec<Vec<String>>>,
    handler: F,
}
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> RecordingRunner<F> {
    fn new(handler: F) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            handler,
        }
    }
    fn ran(&self, prog: &str, sub: &str) -> Vec<Vec<String>> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c[0] == prog && c.get(1).map(String::as_str) == Some(sub))
            .cloned()
            .collect()
    }
}
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for RecordingRunner<F> {
    fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
        let mut row = vec![prog.to_string()];
        row.extend(args.iter().map(|s| (*s).to_string()));
        self.calls.lock().unwrap().push(row);
        (self.handler)(prog, args)
    }
}

fn ok(s: &str) -> CommandOutput {
    CommandOutput {
        code: 0,
        stdout: s.into(),
        stderr: String::new(),
    }
}

fn mk_space(id: &str, folder: &str, tabs: Vec<(&str, &str, Vec<&str>)>) -> AppSpace {
    let tabs = tabs
        .into_iter()
        .map(|(tid, name, terms)| AppTab {
            id: tid.into(),
            name: name.into(),
            terminals: terms
                .into_iter()
                .map(|t| AppTerminal {
                    terminal: t.into(),
                    pane: format!("p-{t}"),
                })
                .collect(),
        })
        .collect();
    AppSpace {
        id: id.into(),
        folder: folder.into(),
        machine: None,
        tabs,
    }
}

#[test]
fn open_controller_verifies_payload_writes_take_up_rollback_and_companion_shell() {
    let f = TabFixture::new("open", 10_000);
    let base = mk_tower("sp1", &f.folder);
    let fail_r = RecordingRunner::new(|_: &str, _: &[&str]| fail("boom"));

    // 1. Failed tab.new with minted token revokes token and removes link; reused token CAS-releases and keeps link.
    let link = f.symlink_token();
    let minted_t = ClaimTicket {
        token_file: link.clone(),
        token_id: Some("tok_1".into()),
        minted_here: true,
    };
    let http_rb1 = FakeHttp::new(&[raw(204, "")]);
    assert!(
        open_controller(
            &f.ctx(&fail_r),
            &http_rb1.store(&f.home),
            &f.p,
            &base,
            None,
            &minted_t
        )
        .is_err()
    );
    assert!(http_rb1.has("DELETE", "/api/v1/tokens/tok_1"));
    assert!(fs::symlink_metadata(&link).is_err());

    f.symlink_token();
    let reused_t = ClaimTicket {
        token_file: link.clone(),
        token_id: Some("tok_1".into()),
        minted_here: false,
    };
    let http_rb2 = FakeHttp::new(&[raw(204, "")]);
    assert!(
        open_controller(
            &f.ctx(&fail_r),
            &http_rb2.store(&f.home),
            &f.p,
            &base,
            None,
            &reused_t
        )
        .is_err()
    );
    assert!(http_rb2.has("DELETE", "/api/v1/towers/sp1/claim?expected_token_id=tok_1"));
    assert!(
        !http_rb2
            .calls()
            .iter()
            .any(|(m, path, _)| m == "DELETE" && path.starts_with("/api/v1/tokens/"))
    );
    assert!(link.exists());

    // 2. Successful open: exact tab.new key order + --allow-home, PATCH controller record, take-up POSTs after PATCH, companion split down.
    let home_t = mk_tower("sp1", &f.root.display().to_string());
    let home_json = serde_json::to_string(&home_t).unwrap();
    fs::write(f.p.dir.join("taken-from"), "sp0").unwrap();
    let http_ok = FakeHttp::new(&[
        raw(201, &home_json),
        raw(200, &home_json),
        raw(204, ""),
        raw(200, r#"{"moved":0}"#),
    ]);
    let ls_after = format!(
        r#"{{"spaces":[{{"id":"sp1","folder":"{}","machine":null,"tabs":[{{"id":"tb-new","name":"tower","terminals":[{{"terminal":"t-ctrl","pane":"p-t-ctrl"}}]}}]}}]}}"#,
        f.folder
    );
    let ok_r = RecordingRunner::new(move |prog: &str, args: &[&str]| match (prog, args[0]) {
        ("herdr-app", "do") if args[1] == "tab.new" => {
            ok(r#"{"tab":"tb-new","terminal":"t-ctrl"}"#)
        }
        ("herdr-app", "do") if args[1] == "tab.move" || args[1] == "pane.split" => ok("{}"),
        ("herdr-app", "ls") => ok(&ls_after),
        _ => fail("unexpected"),
    });
    open_controller(
        &f.ctx(&ok_r),
        &http_ok.store(&f.home),
        &f.p,
        &home_t,
        Some("sp0"),
        &reused_t,
    )
    .unwrap();
    assert!(!f.p.dir.join("taken-from").exists());

    let do_calls = ok_r.ran("herdr-app", "do");
    assert_eq!(
        do_calls.iter().map(|c| c[2].as_str()).collect::<Vec<_>>(),
        vec!["tab.new", "tab.move", "pane.split"]
    );
    let raw_p = &do_calls[0][3];
    let want_argv = controller_argv(
        &f.install,
        &f.home,
        "sp1",
        &f.p,
        true,
        Some(&[("AIRPORT_TOKEN_FILE".into(), link.display().to_string())]),
    );
    assert!(raw_p.starts_with(r#"{"space":"sp1","name":"tower","folder":"#));
    assert!(raw_p.ends_with(r#","focus":false}"#));
    let parsed: serde_json::Value = serde_json::from_str(raw_p).unwrap();
    assert_eq!(
        (&parsed["folder"], &parsed["argv"]),
        (
            &serde_json::json!(f.root.display().to_string()),
            &serde_json::json!(want_argv)
        )
    );

    let patch_body = http_ok.body_of("PATCH", "/api/v1/towers/sp1").unwrap();
    assert_eq!(
        patch_body["controller"],
        serde_json::json!({"terminal":"t-ctrl","tab":"tb-new","since":10_000,"launched":10_000})
    );
    let calls = http_ok.calls();
    let seq: Vec<(&str, &str)> = calls
        .iter()
        .map(|(m, path, _)| (m.as_str(), path.as_str()))
        .collect();
    assert_eq!(
        seq,
        vec![
            ("POST", "/api/v1/towers"),
            ("PATCH", "/api/v1/towers/sp1"),
            ("POST", "/api/v1/towers/sp1/controller/take-up"),
            ("POST", "/api/v1/towers/sp1/scratchpad/take-up")
        ]
    );
    assert_eq!(
        http_ok
            .body_of("POST", "/api/v1/towers/sp1/controller/take-up")
            .unwrap()["from_tower_id"],
        "sp0"
    );
    assert_eq!(
        http_ok
            .body_of("POST", "/api/v1/towers/sp1/scratchpad/take-up")
            .unwrap()["from_tower_id"],
        "sp0"
    );

    // Companion already present skips split; missing terminal reports exact tower_tab error.
    let noop = RecordingRunner::new(|_: &str, _: &[&str]| fail("unexpected"));
    let ctrl = ControllerRecord {
        terminal: "t-ctrl".into(),
        tab: "tb-new".into(),
        since: 10_000,
        launched: 10_000,
    };
    ensure_tower_panes(
        &noop,
        &ctrl,
        &mk_space(
            "sp1",
            &f.folder,
            vec![("tb-new", "tower", vec!["t-ctrl", "t-shell"])],
        ),
    )
    .unwrap();
    let empty_sp = mk_space("sp1", &f.folder, vec![("tb-new", "tower", vec![])]);
    assert_eq!(
        tower_tab(&empty_sp, &ctrl).unwrap_err().message,
        "tower tab tb-new does not list controller terminal t-ctrl"
    );
}

#[test]
fn find_controller_tab_matches_exact_name_and_role_option_and_propagates_unreadable_tab() {
    let p = SpacePaths::new(Path::new("/c"), "sp1").unwrap();
    let role = p.role.display().to_string();
    let sp = mk_space(
        "sp1",
        "/repos/alpha",
        vec![
            ("tb1", "Tower", vec!["t1"]),
            ("tb2", "tower", vec!["t2", "t3"]),
        ],
    );
    let runner = RecordingRunner::new(move |_: &str, args: &[&str]| match args[1] {
        "t2" => ok(&format!(
            r#"{{"argv":["omp","--system-prompt-template={role}.bak"]}}"#
        )),
        "t3" => ok(&format!(
            r#"{{"argv":["/bin/zsh"],"foreground":{{"argv":["omp","--system-prompt-template={role}"]}}}}"#
        )),
        _ => fail("unexpected"),
    });
    let (tab, term) = find_controller_tab(&runner, &p, &sp).unwrap().unwrap();
    assert_eq!((tab.id.as_str(), term.as_str()), ("tb2", "t3"));

    let bad = RecordingRunner::new(|_: &str, _: &[&str]| {
        fail(r#"{"error":{"message":"no terminal t9"}}"#)
    });
    let unreadable = mk_space("sp1", "/repos/alpha", vec![("tb-bad", "tower", vec!["t9"])]);
    assert_eq!(
        find_controller_tab(&bad, &p, &unreadable)
            .unwrap_err()
            .message,
        "hc get failed: no terminal t9"
    );
}
