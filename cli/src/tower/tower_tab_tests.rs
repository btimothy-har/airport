use super::controller_command::{CONTROLLER_TEMPLATE, SpacePaths};
use super::folder_claim::FolderClaimErrorKind;
use super::tower_store::TowerClient;
use super::tower_tab::{
    CONTROLLER_STARTING_MS, EnsureOutcome, FolderClaimContext, TowerTabContext,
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

#[derive(Clone)]
struct FakeHttp {
    calls: Arc<Mutex<Vec<(String, String)>>>,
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
        let url = BaseUrl::Static("http://x".into());
        TowerClient::with_parts(self.clone(), SystemClock, url, None, home.into(), zero)
    }
    fn calls(&self) -> Vec<(String, String)> {
        self.calls.lock().unwrap().clone()
    }
}
impl Transport for FakeHttp {
    fn send(
        &self,
        m: &str,
        url: &str,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        let path = url.strip_prefix("http://x").unwrap_or(url);
        self.calls.lock().unwrap().push((m.into(), path.into()));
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
            .any(|(m, path)| m == "DELETE" && path.contains("/claim"))
    );
    assert!(
        http_race
            .calls()
            .contains(&("DELETE".into(), "/api/v1/tokens/tok_new".into()))
    );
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
    assert!(http_own.calls().contains(&(
        "DELETE".into(),
        "/api/v1/towers/sp1/claim?expected_token_id=tok_old".into()
    )));
}

#[test]
fn open_controller_rolls_back_on_tab_new_failure_and_splits_companion_shell() {
    let tmp = TempDir::new("open");
    let install = setup_install(&tmp.0);
    let home = tmp.0.join("state");
    let folder = tmp.0.join("alpha");
    fs::create_dir_all(&folder).unwrap();
    let folder_s = folder.display().to_string();
    let tok = tmp.0.join("tok_new.tok");
    fs::write(&tok, "secret").unwrap();
    let base = mk_tower("sp1", &folder_s);
    let t_json = serde_json::to_string(&base).unwrap();
    let p = SpacePaths::new(&home, "sp1").unwrap();
    let clock = FixedClock(Cell::new(10_000));
    let known = HashMap::new();
    let cc = FolderClaimContext {
        spaces: &[],
        known: &known,
        live: None,
    };

    // 1. check_folder_available refuses when another tower holds the folder.
    let held = format!(
        r#"{{"claims":[{{"place_key":"{folder_s}","tower_id":"sp-other","token_id":"tok_o","claimed_at":1000}}]}}"#
    );
    let http_held = FakeHttp::new(&[raw(200, &held)]);
    let noop = ScriptedRunner::new(|_: &str, _: &[&str]| fail("unexpected"));
    let ctx_held = TowerTabContext {
        install: &install,
        home: &home,
        user_home: &tmp.0,
        runner: &noop,
        clock: &clock,
    };
    let err = check_folder_available(
        &ctx_held,
        &http_held.store(&home),
        &folder_s,
        "sp1",
        Some(&cc),
        None,
    )
    .unwrap_err();
    assert_eq!(err.kind, FolderClaimErrorKind::FolderClaimed);

    // 2. Failed tab.new rolls back freshly minted token and deletes controller.token symlink.
    fs::create_dir_all(&p.dir).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&tok, p.dir.join("controller.token")).unwrap();
    let ticket = super::tower_tab::ClaimTicket {
        token_file: p.dir.join("controller.token"),
        token_id: Some("tok_new".into()),
        minted_here: true,
    };
    let http_rb = FakeHttp::new(&[raw(204, "")]);
    let fail_r = ScriptedRunner::new(|_: &str, _: &[&str]| fail("boom"));
    let ctx_rb = TowerTabContext {
        install: &install,
        home: &home,
        user_home: &tmp.0,
        runner: &fail_r,
        clock: &clock,
    };
    assert!(open_controller(&ctx_rb, &http_rb.store(&home), &p, &base, None, &ticket).is_err());
    assert!(
        http_rb
            .calls()
            .contains(&("DELETE".into(), "/api/v1/tokens/tok_new".into()))
    );
    assert!(fs::symlink_metadata(p.dir.join("controller.token")).is_err());

    // 3. Successful open moves tab to index 1, removes taken-from, and splits companion shell down.
    fs::write(p.dir.join("taken-from"), "sp0").unwrap();
    let http_ok = FakeHttp::new(&[
        raw(201, &t_json),
        raw(200, &t_json),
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
    #[cfg(unix)]
    std::os::unix::fs::symlink(&tok, p.dir.join("controller.token")).unwrap();
    open_controller(
        &ctx_ok,
        &http_ok.store(&home),
        &p,
        &base,
        Some("sp0"),
        &ticket,
    )
    .unwrap();
    assert!(!p.dir.join("taken-from").exists());
    let ops: Vec<String> = ok_r
        .ran("herdr-app", "do")
        .into_iter()
        .map(|c| c[2].clone())
        .collect();
    assert_eq!(ops, vec!["tab.new", "tab.move", "pane.split"]);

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
fn own_shell_guards_refuse_nested_shell_editor_missing_pids_missing_status_and_running_omp() {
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
    let cc = FolderClaimContext {
        spaces: &[],
        known: &empty_known,
        live: None,
    };
    let sp = mk_space("sp1", &folder_s, vec![("tb1", "tower", vec!["t1", "t2"])]);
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
        assert_eq!(
            !runner.ran("hc", "send").is_empty(),
            *exp_send,
            "send: {label}"
        );
    }
}

#[test]
fn ensure_controller_adopts_syncs_stale_tab_retries_marker_and_rolls_back_list_failure() {
    let tmp = TempDir::new("ensure");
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
        tab: "tb-old".into(),
        since: 1_000,
        launched: 1_000,
    });
    let t_json = serde_json::to_string(&t).unwrap();
    let claim_ok = format!(
        r#"{{"place_key":"{folder_s}","tower_id":"sp1","token_id":"tok_1","claimed_at":1000}}"#
    );
    let listed = HashSet::from(["sp1".to_string()]);
    let empty_known = HashMap::new();
    let cc = FolderClaimContext {
        spaces: &[],
        known: &empty_known,
        live: None,
    };
    let clock = FixedClock(Cell::new(5_000));
    let p = SpacePaths::new(&home, "sp1").unwrap();
    let role = p.role.display().to_string();

    // 1. Adoption: unrecorded tower tab is saved via PATCH without tab.new.
    let http_ad = FakeHttp::new(&[
        raw(404, "missing"),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &t_json),
        raw(201, &mint),
        raw(200, &claim_ok),
        raw(201, &t_json),
        raw(200, &t_json),
    ]);
    let ad_folder = folder_s.clone();
    let r_ad = ScriptedRunner::new(move |prog: &str, args: &[&str]| match (prog, args[0]) {
        ("hc", "get") => ok(&format!(
            r#"{{"cwd":"{ad_folder}","argv":["omp","--system-prompt-template={role}"]}}"#
        )),
        ("git", "rev-parse") => {
            fail("fatal: not a git repository (or any of the parent directories): .git\n")
        }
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
    assert_eq!(
        ensure_controller(
            &ctx_ad,
            &http_ad.store(&home),
            &sp_ad,
            false,
            &listed,
            None,
            Some(&cc)
        )
        .unwrap(),
        EnsureOutcome::Kept
    );
    assert!(r_ad.ran("herdr-app", "do").is_empty());
    assert!(
        http_ad
            .calls()
            .contains(&("PATCH".into(), "/api/v1/towers/sp1".into()))
    );

    // 2. Stale controller.tab sync + taken-from marker retry (success clears marker).
    let marker = p.dir.join("taken-from");
    fs::write(&marker, "sp0").unwrap();
    let http_sync = FakeHttp::new(&[
        raw(200, &t_json),
        raw(204, ""),
        raw(200, r#"{"moved":1}"#),
        raw(201, &t_json),
        raw(200, &t_json),
    ]);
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
    let sp_sync = mk_space(
        "sp1",
        &folder_s,
        vec![("tb0", "1", vec!["t0"]), ("tb-cur", "tower", vec!["t1"])],
    );
    assert_eq!(
        ensure_controller(
            &ctx_sync,
            &http_sync.store(&home),
            &sp_sync,
            true,
            &listed,
            None,
            Some(&cc)
        )
        .unwrap(),
        EnsureOutcome::Kept
    );
    assert!(!marker.exists());
    assert!(http_sync.calls().contains(&(
        "POST".into(),
        "/api/v1/towers/sp1/controller/take-up".into()
    )));
    assert!(
        http_sync
            .calls()
            .contains(&("PATCH".into(), "/api/v1/towers/sp1".into()))
    );
    assert_eq!(r_sync.ran("herdr-app", "do").len(), 1);

    // 3. Final 403 refusal on marker retry removes taken-from and returns Forbidden.
    fs::write(&marker, "sp0").unwrap();
    let http_403 = FakeHttp::new(&[
        raw(200, &t_json),
        raw(403, r#"{"error":"forbidden","message":"denied"}"#),
    ]);
    let err = ensure_controller(
        &ctx_sync,
        &http_403.store(&home),
        &sp_sync,
        true,
        &listed,
        None,
        Some(&cc),
    )
    .unwrap_err();
    assert_eq!(err.kind, FolderClaimErrorKind::Forbidden);
    assert!(!marker.exists());

    // 4. Failed GET /api/v1/towers after claim_before_open rolls back freshly minted token.
    let _ = fs::remove_file(p.dir.join("controller.token"));
    let plain_sp = mk_space("sp1", &folder_s, vec![("tb0", "1", vec!["t0"])]);
    let http_rb = FakeHttp::new(&[
        raw(404, "missing"),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &t_json),
        raw(201, &mint),
        raw(200, &claim_ok),
        raw(500, r#"{"error":"internal","message":"db down"}"#),
        raw(204, ""),
    ]);
    assert!(
        ensure_controller(
            &ctx_ad,
            &http_rb.store(&home),
            &plain_sp,
            true,
            &listed,
            None,
            Some(&cc)
        )
        .is_err()
    );
    assert!(
        http_rb
            .calls()
            .contains(&("DELETE".into(), "/api/v1/tokens/tok_1".into()))
    );
}
