use super::controller_command::{CONTROLLER_TEMPLATE, SpacePaths, controller_argv, shell_line};
use super::folder_claim::{FolderClaimErrorKind, folder_held_message};
use super::tower_store::TowerClient;
use super::tower_tab::{
    CONTROLLER_STARTING_MS, ClaimTicket, EnsureOutcome, FolderClaimContext, TowerTabContext,
    check_folder_available, claim_before_open, ensure_controller, ensure_tower_panes,
    find_controller_tab, open_controller, tower_tab,
};
use super::types::{AppSpace, AppTab, AppTerminal};
use crate::http::{BaseUrl, RawResponse, RetryPolicy, Transport, TransportError};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::{Clock, SystemClock};
use airport_protocol::{ControllerRecord, Tower};
use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct TempDir(PathBuf);
impl TempDir {
    fn new(tag: &str) -> Self {
        let ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("airport-tt-{tag}-{}-{ns}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        Self(fs::canonicalize(&dir).unwrap())
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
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

type RecordedCall = (String, String, Option<String>);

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
        let zero = RetryPolicy {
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
            zero,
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
    calls: Mutex<Vec<Vec<String>>>,
    handler: F,
}
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> ScriptedRunner<F> {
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
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for ScriptedRunner<F> {
    fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
        let mut row = vec![prog.to_string()];
        row.extend(args.iter().map(|s| (*s).to_string()));
        self.calls.lock().unwrap().push(row);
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
fn ok(s: &str) -> CommandOutput {
    CommandOutput {
        code: 0,
        stdout: s.into(),
        stderr: String::new(),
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

fn setup_install(root: &Path) -> PathBuf {
    let install = root.join("install");
    let tpl = install.join(CONTROLLER_TEMPLATE);
    fs::create_dir_all(tpl.parent().unwrap()).unwrap();
    fs::write(&tpl, "controller of {{label}}\n{{scope}}\n").unwrap();
    install
}

#[test]
fn claim_before_open_retries_own_old_token_and_never_releases_other_towers_claim() {
    let tmp = TempDir::new("claim");
    let home = tmp.0.join("state");
    let folder = tmp.0.join("alpha");
    fs::create_dir_all(&folder).unwrap();
    let folder_s = folder.display().to_string();
    let tok = tmp.0.join("tok_new.tok");
    fs::write(&tok, "secret").unwrap();
    let mint = format!(
        r#"{{"token_id":"tok_new","token_file":"{}","role":"controller","terminal_key":"controller:sp1"}}"#,
        tok.display()
    );
    let base = mk_tower("sp1", &folder_s);
    let t_json = serde_json::to_string(&base).unwrap();
    let claim_ok = format!(
        r#"{{"place_key":"{folder_s}","tower_id":"sp1","token_id":"tok_new","claimed_at":1000}}"#
    );
    let p = SpacePaths::new(&home, "sp1").unwrap();

    // 1. Race lost to sp-other: never releases sp-other's claim, revokes own minted token.
    let conflict_other = format!(
        r#"{{"error":"folder_claimed","message":"held","claim":{{"place_key":"{folder_s}","tower_id":"sp-other"}}}}"#
    );
    let other_claim = format!(
        r#"{{"claims":[{{"place_key":"{folder_s}","tower_id":"sp-other","token_id":"tok_other","claimed_at":1000}}]}}"#
    );
    let http_race = FakeHttp::new(&[
        raw(201, &t_json),
        raw(201, &mint),
        raw(409, &conflict_other),
        raw(200, &other_claim),
        raw(204, ""),
    ]);
    let err = claim_before_open(&http_race.store(&home), &p, &base).unwrap_err();
    assert_eq!(err.kind, FolderClaimErrorKind::FolderClaimed);
    assert!(
        !http_race
            .calls()
            .iter()
            .any(|(m, path, _)| m == "DELETE" && path.contains("/claim"))
    );
    assert!(http_race.has("DELETE", "/api/v1/tokens/tok_new"));
    assert!(fs::symlink_metadata(p.dir.join("controller.token")).is_err());

    // 2. Own-tower older-token conflict: CAS-releases old token and claims under new token.
    let conflict_own = format!(
        r#"{{"error":"folder_claimed","message":"held","claim":{{"place_key":"{folder_s}","tower_id":"sp1"}}}}"#
    );
    let own_old = format!(
        r#"{{"claims":[{{"place_key":"{folder_s}","tower_id":"sp1","token_id":"tok_old","claimed_at":1000}}]}}"#
    );
    let http_own = FakeHttp::new(&[
        raw(201, &t_json),
        raw(201, &mint),
        raw(409, &conflict_own),
        raw(200, &own_old),
        raw(204, ""),
        raw(200, &claim_ok),
    ]);
    let ticket = claim_before_open(&http_own.store(&home), &p, &base).unwrap();
    assert!(ticket.minted_here);
    assert_eq!(ticket.token_id.as_deref(), Some("tok_new"));
    assert!(http_own.has(
        "DELETE",
        "/api/v1/towers/sp1/claim?expected_token_id=tok_old"
    ));
}

#[test]
fn open_controller_verifies_payload_writes_take_up_and_rollback_for_minted_and_reused_tokens() {
    let tmp = TempDir::new("open");
    let install = setup_install(&tmp.0);
    let home = tmp.0.join("state");
    let folder = tmp.0.join("alpha");
    fs::create_dir_all(&folder).unwrap();
    let folder_s = folder.display().to_string();
    let tok = tmp.0.join("tok_1.tok");
    fs::write(&tok, "secret").unwrap();
    let base = mk_tower("sp1", &folder_s);
    let t_json = serde_json::to_string(&base).unwrap();
    let claim_ok = format!(
        r#"{{"place_key":"{folder_s}","tower_id":"sp1","token_id":"tok_1","claimed_at":1000}}"#
    );
    let p = SpacePaths::new(&home, "sp1").unwrap();
    let clock = FixedClock(Cell::new(10_000));
    let known = HashMap::new();

    // 1. Lazy live reader in FolderClaimContext runs at most once when a foreign claim is checked,
    // and never when unclaimed.
    let live_reads = Cell::new(0usize);
    let read_live = || {
        live_reads.set(live_reads.get() + 1);
        None
    };
    let cc = FolderClaimContext::new(&[], &known, &read_live);
    let noop = ScriptedRunner::new(|_: &str, _: &[&str]| fail("unexpected"));
    let ctx_noop = TowerTabContext {
        install: &install,
        home: &home,
        user_home: &tmp.0,
        runner: &noop,
        clock: &clock,
    };
    let http_free = FakeHttp::new(&[raw(200, r#"{"claims":[]}"#)]);
    check_folder_available(
        &ctx_noop,
        &http_free.store(&home),
        &folder_s,
        "sp1",
        Some(&cc),
        None,
    )
    .unwrap();
    assert_eq!(live_reads.get(), 0);

    let held = format!(
        r#"{{"claims":[{{"place_key":"{folder_s}","tower_id":"sp-other","token_id":"tok_o","claimed_at":1000}}]}}"#
    );
    for _ in 0..2 {
        let http_held = FakeHttp::new(&[raw(200, &held)]);
        let err = check_folder_available(
            &ctx_noop,
            &http_held.store(&home),
            &folder_s,
            "sp1",
            Some(&cc),
            None,
        )
        .unwrap_err();
        assert_eq!(err.kind, FolderClaimErrorKind::FolderClaimed);
    }
    assert_eq!(live_reads.get(), 1);

    // 2. Failed tab.new with minted token revokes token and removes controller.token link.
    fs::create_dir_all(&p.dir).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&tok, p.dir.join("controller.token")).unwrap();
    let minted_ticket = ClaimTicket {
        token_file: p.dir.join("controller.token"),
        token_id: Some("tok_1".into()),
        minted_here: true,
    };
    let http_rb1 = FakeHttp::new(&[raw(204, "")]);
    let fail_r = ScriptedRunner::new(|_: &str, _: &[&str]| fail("boom"));
    let ctx_fail = TowerTabContext {
        install: &install,
        home: &home,
        user_home: &tmp.0,
        runner: &fail_r,
        clock: &clock,
    };
    assert!(
        open_controller(
            &ctx_fail,
            &http_rb1.store(&home),
            &p,
            &base,
            None,
            &minted_ticket
        )
        .is_err()
    );
    assert!(http_rb1.has("DELETE", "/api/v1/tokens/tok_1"));
    assert!(fs::symlink_metadata(p.dir.join("controller.token")).is_err());

    // 3. Failed tab.new with reused token CAS-releases claim, keeps token link, and next claim_before_open re-claims.
    #[cfg(unix)]
    std::os::unix::fs::symlink(&tok, p.dir.join("controller.token")).unwrap();
    let reused_ticket = ClaimTicket {
        token_file: p.dir.join("controller.token"),
        token_id: Some("tok_1".into()),
        minted_here: false,
    };
    let http_rb2 = FakeHttp::new(&[raw(204, "")]);
    assert!(
        open_controller(
            &ctx_fail,
            &http_rb2.store(&home),
            &p,
            &base,
            None,
            &reused_ticket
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
    assert!(p.dir.join("controller.token").exists());
    let http_reclaim = FakeHttp::new(&[raw(201, &t_json), raw(200, &claim_ok)]);
    let reclaimed = claim_before_open(&http_reclaim.store(&home), &p, &base).unwrap();
    assert!(!reclaimed.minted_here);

    // 4. Successful open: exact tab.new key order + payload (incl. --allow-home when folder == real(user_home)),
    // PATCH writes controller record, both take-up POSTs follow PATCH, marker removed, companion shell split down.
    let home_tower = mk_tower("sp1", &tmp.0.display().to_string());
    let home_json = serde_json::to_string(&home_tower).unwrap();
    fs::write(p.dir.join("taken-from"), "sp0").unwrap();
    let http_ok = FakeHttp::new(&[
        raw(201, &home_json),
        raw(200, &home_json),
        raw(204, ""),
        raw(200, r#"{"moved":0}"#),
    ]);
    let ls_after = format!(
        r#"{{"spaces":[{{"id":"sp1","folder":"{folder_s}","machine":null,"tabs":[{{"id":"tb-new","name":"tower","terminals":[{{"terminal":"t-ctrl","pane":"p-t-ctrl"}}]}}]}}]}}"#
    );
    let ok_r = ScriptedRunner::new(move |prog: &str, args: &[&str]| match (prog, args[0]) {
        ("herdr-app", "do") if args[1] == "tab.new" => {
            ok(r#"{"tab":"tb-new","terminal":"t-ctrl"}"#)
        }
        ("herdr-app", "do") if args[1] == "tab.move" || args[1] == "pane.split" => ok("{}"),
        ("herdr-app", "ls") => ok(&ls_after),
        _ => fail("unexpected"),
    });
    let ctx_ok = TowerTabContext {
        install: &install,
        home: &home,
        user_home: &tmp.0,
        runner: &ok_r,
        clock: &clock,
    };
    open_controller(
        &ctx_ok,
        &http_ok.store(&home),
        &p,
        &home_tower,
        Some("sp0"),
        &reused_ticket,
    )
    .unwrap();
    assert!(!p.dir.join("taken-from").exists());

    // Exact tab.new payload + TS key order + --allow-home.
    let do_calls = ok_r.ran("herdr-app", "do");
    assert_eq!(
        do_calls.iter().map(|c| c[2].as_str()).collect::<Vec<_>>(),
        vec!["tab.new", "tab.move", "pane.split"]
    );
    let raw_payload = &do_calls[0][3];
    let expected_argv = controller_argv(
        &install,
        &home,
        "sp1",
        &p,
        true,
        Some(&[(
            "AIRPORT_TOKEN_FILE".into(),
            reused_ticket.token_file.display().to_string(),
        )]),
    );
    assert!(raw_payload.starts_with(r#"{"space":"sp1","name":"tower","folder":"#));
    assert!(raw_payload.ends_with(r#","focus":false}"#));
    let parsed: serde_json::Value = serde_json::from_str(raw_payload).unwrap();
    assert_eq!(parsed["folder"], tmp.0.display().to_string());
    assert_eq!(parsed["argv"], serde_json::json!(expected_argv));

    // Exact PATCH controller body + take-up POSTs after PATCH.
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
            ("POST", "/api/v1/towers/sp1/scratchpad/take-up"),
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
    let ctrl = ControllerRecord {
        terminal: "t-ctrl".into(),
        tab: "tb-new".into(),
        since: 10_000,
        launched: 10_000,
    };
    let two = mk_space(
        "sp1",
        &folder_s,
        vec![("tb-new", "tower", vec!["t-ctrl", "t-shell"])],
    );
    ensure_tower_panes(&noop, &ctrl, &two).unwrap();
    let empty_sp = mk_space("sp1", &folder_s, vec![("tb-new", "tower", vec![])]);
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
    let runner = ScriptedRunner::new(move |_: &str, args: &[&str]| match args[1] {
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

    let bad = ScriptedRunner::new(|_: &str, _: &[&str]| {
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

#[test]
fn own_shell_guards_check_pid_null_status_send_line_launched_stamp_and_held_folder() {
    let tmp = TempDir::new("ownshell");
    let install = setup_install(&tmp.0);
    let home = tmp.0.join("state");
    let folder = tmp.0.join("alpha");
    fs::create_dir_all(&folder).unwrap();
    let folder_s = folder.display().to_string();
    let tok = tmp.0.join("tok_1.tok");
    fs::write(&tok, "secret").unwrap();
    let mint = format!(
        r#"{{"token_id":"tok_1","token_file":"{}","role":"controller","terminal_key":"controller:sp1"}}"#,
        tok.display()
    );
    let mut t = mk_tower("sp1", &folder_s);
    t.controller = Some(ControllerRecord {
        terminal: "t1".into(),
        tab: "tb1".into(),
        since: 1_000,
        launched: 1_000,
    });
    let t_json = serde_json::to_string(&t).unwrap();
    let claim_ok = format!(
        r#"{{"place_key":"{folder_s}","tower_id":"sp1","token_id":"tok_1","claimed_at":1000}}"#
    );

    let cases: &[(&str, &str, i64, EnsureOutcome, bool)] = &[
        (
            "nested shell",
            r#"{"status":null,"pid":100,"foreground":{"name":"zsh","pid":200}}"#,
            20_000,
            EnsureOutcome::Kept,
            false,
        ),
        (
            "editor",
            r#"{"status":null,"pid":100,"foreground":{"name":"vim","pid":100}}"#,
            20_000,
            EnsureOutcome::Kept,
            false,
        ),
        (
            "no pids",
            r#"{"status":null,"foreground":{"name":"zsh"}}"#,
            20_000,
            EnsureOutcome::Kept,
            false,
        ),
        (
            "pid null",
            r#"{"status":null,"pid":null,"foreground":{"name":"zsh","pid":null}}"#,
            20_000,
            EnsureOutcome::Kept,
            false,
        ),
        (
            "running omp",
            r#"{"status":"idle","pid":100,"foreground":{"name":"zsh","pid":100}}"#,
            20_000,
            EnsureOutcome::Kept,
            false,
        ),
        (
            "missing status",
            r#"{"pid":100,"foreground":{"name":"zsh","pid":100}}"#,
            20_000,
            EnsureOutcome::Kept,
            false,
        ),
        (
            "within 10s",
            r#"{"status":null,"pid":100,"foreground":{"name":"-zsh","pid":100}}"#,
            1_000 + CONTROLLER_STARTING_MS - 1,
            EnsureOutcome::Starting,
            false,
        ),
        (
            "own login shell",
            r#"{"status":null,"pid":100,"foreground":{"name":"-zsh","pid":100}}"#,
            1_000 + CONTROLLER_STARTING_MS,
            EnsureOutcome::Kept,
            true,
        ),
    ];
    let listed = HashSet::from(["sp1".to_string()]);
    let empty_known = HashMap::new();
    let no_live = || None;
    let cc = FolderClaimContext::new(&[], &empty_known, &no_live);
    let sp = mk_space("sp1", &folder_s, vec![("tb1", "tower", vec!["t1", "t2"])]);
    let p = SpacePaths::new(&home, "sp1").unwrap();

    for (label, hc_body, now_ms, exp_out, exp_send) in cases {
        let mut resps = vec![raw(200, &t_json)];
        if *exp_send {
            resps.extend([
                raw(200, r#"{"claims":[]}"#),
                raw(201, &t_json),
                raw(201, &mint),
                raw(200, &claim_ok),
                raw(201, &t_json),
                raw(200, &t_json),
            ]);
        }
        let http = FakeHttp::new(&resps);
        let body = (*hc_body).to_string();
        let runner = ScriptedRunner::new(move |prog: &str, args: &[&str]| match (prog, args[0]) {
            ("hc", "get") => ok(&body),
            ("hc", "send") => ok("{}"),
            _ => fail("unexpected"),
        });
        let clock = FixedClock(Cell::new(*now_ms));
        let ctx = TowerTabContext {
            install: &install,
            home: &home,
            user_home: &tmp.0,
            runner: &runner,
            clock: &clock,
        };
        let out = ensure_controller(
            &ctx,
            &http.store(&home),
            &sp,
            true,
            &listed,
            None,
            Some(&cc),
        )
        .unwrap();
        assert_eq!(out, *exp_out, "case: {label}");
        let sends = runner.ran("hc", "send");
        assert_eq!(!sends.is_empty(), *exp_send, "send: {label}");
        if *exp_send {
            // Ruling 2 & 7: verify exact shell_line(controller_argv(..)) and PATCH controller.launched.
            let tok_link = p.dir.join("controller.token").display().to_string();
            let want_line = shell_line(&controller_argv(
                &install,
                &home,
                "sp1",
                &p,
                false,
                Some(&[("AIRPORT_TOKEN_FILE".into(), tok_link)]),
            ));
            assert_eq!(sends[0][4], want_line);
            assert_eq!(
                http.body_of("PATCH", "/api/v1/towers/sp1").unwrap()["controller"]["launched"],
                *now_ms
            );
        }
    }

    // Ruling 3: own-shell relaunch refused when another live workspace holds the folder.
    let held = format!(
        r#"{{"claims":[{{"place_key":"{folder_s}","tower_id":"sp-other","token_id":"tok_o","claimed_at":1000}}]}}"#
    );
    let http_held = FakeHttp::new(&[raw(200, &t_json), raw(200, &held)]);
    let r_held = ScriptedRunner::new(|prog: &str, args: &[&str]| match (prog, args[0]) {
        ("hc", "get") => ok(r#"{"status":null,"pid":100,"foreground":{"name":"-zsh","pid":100}}"#),
        _ => fail("unexpected"),
    });
    let clock = FixedClock(Cell::new(1_000 + CONTROLLER_STARTING_MS));
    let ctx_held = TowerTabContext {
        install: &install,
        home: &home,
        user_home: &tmp.0,
        runner: &r_held,
        clock: &clock,
    };
    let err = ensure_controller(
        &ctx_held,
        &http_held.store(&home),
        &sp,
        true,
        &listed,
        None,
        Some(&cc),
    )
    .unwrap_err();
    assert_eq!(
        (err.kind, err.message),
        (
            FolderClaimErrorKind::FolderClaimed,
            folder_held_message("sp-other", &folder_s)
        )
    );
    assert!(r_held.ran("hc", "send").is_empty());

    // Ruling 7: relaunch at user_home includes --allow-home in hc send line.
    let mut home_t = mk_tower("sp1", &tmp.0.display().to_string());
    home_t.controller = t.controller.clone();
    let home_json = serde_json::to_string(&home_t).unwrap();
    let http_home = FakeHttp::new(&[
        raw(200, &home_json),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &home_json),
        raw(200, &claim_ok),
        raw(201, &home_json),
        raw(200, &home_json),
    ]);
    let r_home = ScriptedRunner::new(|prog: &str, args: &[&str]| match (prog, args[0]) {
        ("hc", "get") => ok(r#"{"status":null,"pid":100,"foreground":{"name":"-zsh","pid":100}}"#),
        ("hc", "send") => ok("{}"),
        _ => fail("unexpected"),
    });
    let ctx_home = TowerTabContext {
        install: &install,
        home: &home,
        user_home: &tmp.0,
        runner: &r_home,
        clock: &clock,
    };
    ensure_controller(
        &ctx_home,
        &http_home.store(&home),
        &sp,
        true,
        &listed,
        None,
        Some(&cc),
    )
    .unwrap();
    assert!(r_home.ran("hc", "send")[0][4].contains(" --allow-home "));
}

#[test]
fn ensure_controller_covers_created_race_restore_false_adoption_sync_and_marker_rules() {
    let tmp = TempDir::new("ensure-all");
    let install = setup_install(&tmp.0);
    let home = tmp.0.join("state");
    let folder = tmp.0.join("alpha");
    fs::create_dir_all(&folder).unwrap();
    let folder_s = folder.display().to_string();
    let tok = tmp.0.join("tok_1.tok");
    fs::write(&tok, "secret").unwrap();
    let mint = format!(
        r#"{{"token_id":"tok_1","token_file":"{}","role":"controller","terminal_key":"controller:sp1"}}"#,
        tok.display()
    );
    let base = mk_tower("sp1", &folder_s);
    let base_json = serde_json::to_string(&base).unwrap();
    let mut with_ctrl = base.clone();
    with_ctrl.controller = Some(ControllerRecord {
        terminal: "t1".into(),
        tab: "tb-old".into(),
        since: 1_000,
        launched: 1_000,
    });
    let t_json = serde_json::to_string(&with_ctrl).unwrap();
    let claim_ok = format!(
        r#"{{"place_key":"{folder_s}","tower_id":"sp1","token_id":"tok_1","claimed_at":1000}}"#
    );
    let listed = HashSet::from(["sp1".to_string()]);
    let empty_known = HashMap::new();
    let no_live = || None;
    let cc = FolderClaimContext::new(&[], &empty_known, &no_live);
    let clock = FixedClock(Cell::new(5_000));
    let p = SpacePaths::new(&home, "sp1").unwrap();
    let role = p.role.display().to_string();
    let plain_sp = mk_space("sp1", &folder_s, vec![("tb0", "1", vec!["t0"])]);
    let ls_after = format!(
        r#"{{"spaces":[{{"id":"sp1","folder":"{folder_s}","machine":null,"tabs":[{{"id":"tb-new","name":"tower","terminals":[{{"terminal":"t-ctrl","pane":"p-t-ctrl"}}]}}]}}]}}"#
    );
    let not_git = "fatal: not a git repository (or any of the parent directories): .git\n";

    // Ruling 6: restore=false keeps closed tab closed (no HTTP after GET, no herdr) and leaves live tab at index 1 untouched.
    let noop = ScriptedRunner::new(|_: &str, _: &[&str]| fail("unexpected"));
    let ctx_noop = TowerTabContext {
        install: &install,
        home: &home,
        user_home: &tmp.0,
        runner: &noop,
        clock: &clock,
    };
    let http_closed = FakeHttp::new(&[raw(200, &t_json)]);
    assert_eq!(
        ensure_controller(
            &ctx_noop,
            &http_closed.store(&home),
            &plain_sp,
            false,
            &listed,
            None,
            Some(&cc)
        )
        .unwrap(),
        EnsureOutcome::Kept
    );
    assert_eq!(http_closed.calls().len(), 1);
    let sp_idx1 = mk_space(
        "sp1",
        &folder_s,
        vec![("tb0", "1", vec!["t0"]), ("tb-cur", "tower", vec!["t1"])],
    );
    let http_live = FakeHttp::new(&[raw(200, &t_json)]);
    assert_eq!(
        ensure_controller(
            &ctx_noop,
            &http_live.store(&home),
            &sp_idx1,
            false,
            &listed,
            None,
            Some(&cc)
        )
        .unwrap(),
        EnsureOutcome::Kept
    );
    assert!(noop.calls.lock().unwrap().is_empty());

    // Ruling 5: claim race lost between check and claim leaves no tab.new, no PATCH, no moved sessions, no token link.
    let old_p = SpacePaths::new(&home, "sp0").unwrap();
    fs::create_dir_all(&old_p.omp_sessions).unwrap();
    fs::write(old_p.omp_sessions.join("s.jsonl"), "{}\n").unwrap();
    let conflict_other = format!(
        r#"{{"error":"folder_claimed","message":"held","claim":{{"place_key":"{folder_s}","tower_id":"sp-other"}}}}"#
    );
    let other_claim = format!(
        r#"{{"claims":[{{"place_key":"{folder_s}","tower_id":"sp-other","token_id":"tok_o","claimed_at":1000}}]}}"#
    );
    let http_race = FakeHttp::new(&[
        raw(404, "m"),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &base_json),
        raw(201, &mint),
        raw(409, &conflict_other),
        raw(200, &other_claim),
        raw(204, ""),
    ]);
    let r_git = ScriptedRunner::new(move |prog: &str, args: &[&str]| match (prog, args[0]) {
        ("git", "rev-parse") => fail(not_git),
        _ => fail("unexpected"),
    });
    let ctx_git = TowerTabContext {
        install: &install,
        home: &home,
        user_home: &tmp.0,
        runner: &r_git,
        clock: &clock,
    };
    assert_eq!(
        ensure_controller(
            &ctx_git,
            &http_race.store(&home),
            &plain_sp,
            true,
            &listed,
            None,
            Some(&cc)
        )
        .unwrap_err()
        .kind,
        FolderClaimErrorKind::FolderClaimed
    );
    assert!(r_git.ran("herdr-app", "do").is_empty());
    assert!(!http_race.has("PATCH", "/api/v1/towers/sp1"));
    assert!(old_p.omp_sessions.join("s.jsonl").exists());
    assert!(fs::symlink_metadata(p.dir.join("controller.token")).is_err());

    // Ruling 1 & 8: tower with no controller, non-empty sessions, and taken-from=sp0 resumes without GET /api/v1/towers, returns Created, posts take-up after PATCH.
    fs::create_dir_all(&p.omp_sessions).unwrap();
    fs::write(p.omp_sessions.join("s.jsonl"), "{}\n").unwrap();
    fs::write(p.dir.join("taken-from"), "sp0").unwrap();
    let http_resume = FakeHttp::new(&[
        raw(200, &base_json),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &base_json),
        raw(201, &mint),
        raw(200, &claim_ok),
        raw(201, &base_json),
        raw(200, &base_json),
        raw(204, ""),
        raw(200, r#"{"moved":1}"#),
    ]);
    let r_open = ScriptedRunner::new(move |prog: &str, args: &[&str]| match (prog, args[0]) {
        ("herdr-app", "do") if args[1] == "tab.new" => {
            ok(r#"{"tab":"tb-new","terminal":"t-ctrl"}"#)
        }
        ("herdr-app", "do") if args[1] == "tab.move" || args[1] == "pane.split" => ok("{}"),
        ("herdr-app", "ls") => ok(&ls_after),
        _ => fail("unexpected"),
    });
    let ctx_open = TowerTabContext {
        install: &install,
        home: &home,
        user_home: &tmp.0,
        runner: &r_open,
        clock: &clock,
    };
    assert_eq!(
        ensure_controller(
            &ctx_open,
            &http_resume.store(&home),
            &plain_sp,
            true,
            &listed,
            None,
            Some(&cc)
        )
        .unwrap(),
        EnsureOutcome::Created
    );
    assert!(!http_resume.has("GET", "/api/v1/towers"));
    assert!(http_resume.has("POST", "/api/v1/towers/sp1/controller/take-up"));
    assert!(old_p.omp_sessions.join("s.jsonl").exists()); // took no other tower
    assert_eq!(
        r_open
            .ran("herdr-app", "do")
            .iter()
            .map(|c| c[2].as_str())
            .collect::<Vec<_>>(),
        vec!["tab.new", "tab.move", "pane.split"]
    );

    // Ruling 2 & 3: adoption writes exact controller record, and refuses on 409 folder_claimed with no PATCH.
    let ad_folder = folder_s.clone();
    let r_ad = ScriptedRunner::new(move |prog: &str, args: &[&str]| match (prog, args[0]) {
        ("hc", "get") => ok(&format!(
            r#"{{"cwd":"{ad_folder}","argv":["omp","--system-prompt-template={role}"]}}"#
        )),
        ("git", "rev-parse") => fail(not_git),
        _ => fail("unexpected"),
    });
    let ctx_ad = TowerTabContext {
        install: &install,
        home: &home,
        user_home: &tmp.0,
        runner: &r_ad,
        clock: &clock,
    };
    let sp_ad = mk_space(
        "sp1",
        &folder_s,
        vec![("tb0", "1", vec!["t0"]), ("tb-ad", "tower", vec!["t-ad"])],
    );
    let http_ad_fail = FakeHttp::new(&[
        raw(404, "m"),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &base_json),
        raw(409, &conflict_other),
        raw(200, &other_claim),
    ]);
    assert_eq!(
        ensure_controller(
            &ctx_ad,
            &http_ad_fail.store(&home),
            &sp_ad,
            false,
            &listed,
            None,
            Some(&cc)
        )
        .unwrap_err()
        .kind,
        FolderClaimErrorKind::FolderClaimed
    );
    assert!(!http_ad_fail.has("PATCH", "/api/v1/towers/sp1"));

    let http_ad_ok = FakeHttp::new(&[
        raw(404, "m"),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &base_json),
        raw(200, &claim_ok),
        raw(201, &base_json),
        raw(200, &t_json),
    ]);
    assert_eq!(
        ensure_controller(
            &ctx_ad,
            &http_ad_ok.store(&home),
            &sp_ad,
            false,
            &listed,
            None,
            Some(&cc)
        )
        .unwrap(),
        EnsureOutcome::Kept
    );
    assert_eq!(
        http_ad_ok.body_of("PATCH", "/api/v1/towers/sp1").unwrap()["controller"],
        serde_json::json!({"terminal":"t-ad","tab":"tb-ad","since":5_000,"launched":5_000})
    );

    // Ruling 1 & 2: stale-tab sync writes tab="tb-cur"; marker retry keeps marker on 500, removes on 409/403.
    let marker = p.dir.join("taken-from");
    let r_sync = ScriptedRunner::new(|prog: &str, args: &[&str]| match (prog, args[0]) {
        ("herdr-app", "do") if args[1] == "tab.move" => ok("{}"),
        ("hc", "get") => ok(r#"{"status":"idle","pid":100,"foreground":{"name":"omp","pid":101}}"#),
        _ => fail("unexpected"),
    });
    let ctx_sync = TowerTabContext {
        install: &install,
        home: &home,
        user_home: &tmp.0,
        runner: &r_sync,
        clock: &clock,
    };
    fs::write(&marker, "sp0").unwrap();
    let http_500 = FakeHttp::new(&[
        raw(200, &t_json),
        raw(500, r#"{"error":"internal","message":"blip"}"#),
    ]);
    assert!(
        ensure_controller(
            &ctx_sync,
            &http_500.store(&home),
            &sp_idx1,
            true,
            &listed,
            None,
            Some(&cc)
        )
        .is_err()
    );
    assert!(marker.exists());

    let http_409 = FakeHttp::new(&[
        raw(200, &t_json),
        raw(409, r#"{"error":"conflict","message":"already taken"}"#),
    ]);
    assert_eq!(
        ensure_controller(
            &ctx_sync,
            &http_409.store(&home),
            &sp_idx1,
            true,
            &listed,
            None,
            Some(&cc)
        )
        .unwrap_err()
        .kind,
        FolderClaimErrorKind::Conflict
    );
    assert!(!marker.exists());

    fs::write(&marker, "sp0").unwrap();
    let http_sync = FakeHttp::new(&[
        raw(200, &t_json),
        raw(204, ""),
        raw(200, r#"{"moved":1}"#),
        raw(201, &t_json),
        raw(200, &t_json),
    ]);
    assert_eq!(
        ensure_controller(
            &ctx_sync,
            &http_sync.store(&home),
            &sp_idx1,
            true,
            &listed,
            None,
            Some(&cc)
        )
        .unwrap(),
        EnsureOutcome::Kept
    );
    assert!(!marker.exists());
    assert_eq!(
        http_sync.body_of("PATCH", "/api/v1/towers/sp1").unwrap()["controller"]["tab"],
        "tb-cur"
    );
}
