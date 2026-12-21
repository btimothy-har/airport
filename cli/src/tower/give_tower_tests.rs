use super::folder_claim::{FolderClaimError, FolderClaimErrorKind};
use super::give_tower::{
    check_server_api_version, give_tower, require_install_dir, run_choose_open_tower_with,
    run_open_tower_with,
};
use super::tower_lock::TOWER_LOCK_WAIT_MS;
use super::tower_tab::TowerTabContext;
use crate::http::RawResponse;
use crate::places::SERVER_OLDER_MESSAGE;
use crate::test_support::FakeHttp;
use airport_machine::claims::folder_held_by_tower_message;
use airport_machine::controller::CONTROLLER_TEMPLATE;
use airport_machine::herdr_app::AppSpace;
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions};
use airport_machine::{Clock, SystemClock};
use airport_protocol::{ControllerRecord, Tower};
use std::cell::Cell;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

fn raw(status: u16, body: &str) -> RawResponse {
    RawResponse {
        status,
        reason: String::new(),
        body: body.into(),
    }
}

#[test]
fn check_server_api_version_accepts_current_and_fails_closed_on_older_or_missing() {
    let ok_http = FakeHttp::new(&[raw(
        200,
        r#"{"status":"ok","version":"0.1.0","commit":"abc","api_version":1}"#,
    )]);
    check_server_api_version(&ok_http.client()).unwrap();

    for resp in [
        raw(200, r#"{"status":"ok","version":"0.1.0"}"#),
        raw(200, r#"{"status":"ok","version":"0.1.0","api_version":0}"#),
        raw(404, ""),
    ] {
        assert_eq!(
            check_server_api_version(&FakeHttp::new(&[resp]).client())
                .unwrap_err()
                .message,
            SERVER_OLDER_MESSAGE
        );
    }
}

#[test]
fn require_install_dir_refuses_missing_install_and_app_space_requires_explicit_null_machine() {
    assert_eq!(
        require_install_dir(None).unwrap_err().message,
        format!("cannot read {CONTROLLER_TEMPLATE}: airport is not installed")
    );
    assert_eq!(
        require_install_dir(Some(Path::new("/inst"))).unwrap(),
        Path::new("/inst")
    );

    let local: AppSpace =
        serde_json::from_str(r#"{"id":"sp1","folder":"/a","machine":null}"#).unwrap();
    let omitted: AppSpace = serde_json::from_str(r#"{"id":"sp1","folder":"/a"}"#).unwrap();
    let remote: AppSpace =
        serde_json::from_str(r#"{"id":"sp1","folder":"/a","machine":"m1"}"#).unwrap();
    assert!(local.is_local_machine());
    assert!(!omitted.is_local_machine());
    assert!(!remote.is_local_machine());
}

struct GiveFixture {
    root: PathBuf,
    install: PathBuf,
    home: PathBuf,
    repo: PathBuf,
    clock: SteppingClock,
}
impl GiveFixture {
    fn new(tag: &str, now_ms: i64) -> Self {
        let ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let raw_dir =
            std::env::temp_dir().join(format!("airport-gt-{tag}-{}-{ns}", std::process::id()));
        fs::create_dir_all(&raw_dir).unwrap();
        let root = fs::canonicalize(&raw_dir).unwrap();
        let install = root.join("install");
        let tpl = install.join(CONTROLLER_TEMPLATE);
        fs::create_dir_all(tpl.parent().unwrap()).unwrap();
        fs::write(&tpl, "controller of {{label}}\n{{scope}}\n").unwrap();
        let (home, repo) = (root.join("state"), root.join("alpha"));
        fs::create_dir_all(&repo).unwrap();
        Self {
            root,
            install,
            home,
            repo,
            clock: SteppingClock {
                ms: Cell::new(now_ms),
                step: 0,
            },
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
}
impl Drop for GiveFixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct SteppingClock {
    ms: Cell<i64>,
    step: i64,
}
impl Clock for SteppingClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, _: Duration) {
        self.ms.set(self.ms.get() + self.step);
    }
    fn epoch_ms(&self) -> i64 {
        self.ms.get()
    }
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
fn fail(s: &str) -> CommandOutput {
    CommandOutput {
        code: 1,
        stdout: String::new(),
        stderr: s.into(),
    }
}
fn no_made() -> Option<fn() -> Result<String, FolderClaimError>> {
    None
}

#[test]
fn run_open_tower_and_choose_post_to_machine_open_tower_and_preserve_layout_warning() {
    let f = GiveFixture::new("cmd", 10_000);

    // Missing install refuses before server calls.
    let client_called = Cell::new(false);
    let err = run_open_tower_with::<FakeHttp, SystemClock, _>(
        None,
        || {
            client_called.set(true);
            Ok(FakeHttp::new(&[]).client())
        },
        |_| Ok(()),
    )
    .unwrap_err();
    assert_eq!(
        err.message,
        format!("cannot read {CONTROLLER_TEMPLATE}: airport is not installed")
    );
    assert!(!client_called.get());

    // open tower syncs layout, POSTs /api/v1/machine/towers/open with restore=true, and appends any layout warning.
    let events = Arc::new(Mutex::new(Vec::<&'static str>::new()));
    let ev_l = Arc::clone(&events);
    let ev_c = Arc::clone(&events);
    let http = FakeHttp::new(&[raw(
        200,
        r#"{"tower_id":"tw_1","workspace_id":"sp1","terminal":"t1","created":true,"plain_omp":false,"text":"starting"}"#,
    )]);
    let http_c = http.clone();
    let lines = run_open_tower_with(
        Some(&f.install),
        || {
            ev_c.lock().unwrap().push("client");
            Ok(http_c.client())
        },
        |_| {
            ev_l.lock().unwrap().push("layout");
            Err(crate::AirportError::new("layout failed"))
        },
    )
    .unwrap();
    assert_eq!(*events.lock().unwrap(), vec!["layout", "client"]);
    assert_eq!(lines, vec!["starting\nlayout: layout failed"]);
    assert_eq!(
        http.call_pairs(),
        vec![("POST".into(), "/api/v1/machine/towers/open".into())]
    );
    let sent: serde_json::Value =
        serde_json::from_str(http.calls()[0].2.as_deref().unwrap()).unwrap();
    assert_eq!(sent, serde_json::json!({ "restore": true }));

    // choose posts folder + restore=false and surfaces server errors directly.
    let choose_http = FakeHttp::new(&[
        raw(
            200,
            r#"{"tower_id":"tw_2","workspace_id":"sp2","terminal":"t2","created":true,"plain_omp":false,"text":""}"#,
        ),
        raw(
            409,
            r#"{"error":"folder_claimed","message":"this folder's tower is already open in workspace sp1"}"#,
        ),
    ]);
    let out = run_choose_open_tower_with(|| Ok(choose_http.client()), "/picked/repo").unwrap();
    assert_eq!(out, None);
    let sent_choose: serde_json::Value =
        serde_json::from_str(choose_http.calls()[0].2.as_deref().unwrap()).unwrap();
    assert_eq!(
        sent_choose,
        serde_json::json!({ "folder": "/picked/repo", "restore": false })
    );
    let held = run_choose_open_tower_with(|| Ok(choose_http.client()), "/picked/repo").unwrap_err();
    assert_eq!(
        held.message,
        "this folder's tower is already open in workspace sp1"
    );
}

#[test]
fn give_tower_guards_lock_omitted_machine_named_workspace_and_chosen_folder() {
    let f = GiveFixture::new("guards", 10_000);
    let repo_s = f.repo.display().to_string();

    // Ruling 2: fresh tower.lock held past TOWER_LOCK_WAIT_MS refuses with zero Herdr/hc calls.
    fs::create_dir_all(f.home.join("tower.lock")).unwrap();
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let lock_clock = SteppingClock {
        ms: Cell::new(now_ms),
        step: TOWER_LOCK_WAIT_MS + 1,
    };
    let noop = RecordingRunner::new(|_: &str, _: &[&str]| fail("unexpected"));
    let lock_ctx = TowerTabContext {
        install: &f.install,
        home: &f.home,
        user_home: &f.root,
        runner: &noop,
        clock: &lock_clock,
    };
    assert_eq!(
        give_tower(
            &lock_ctx,
            &FakeHttp::new(&[]).store(&f.home),
            true,
            no_made(),
            None,
        )
        .unwrap_err()
        .message,
        "another tower open is running: try again in a moment"
    );
    assert!(noop.calls.lock().unwrap().is_empty());
    fs::remove_dir(f.home.join("tower.lock")).unwrap();

    // Ruling 3: omitted machine field (not explicit null) is refused with zero HTTP calls.
    let ls_omitted =
        format!(r#"{{"spaces":[{{"id":"sp1","folder":"{repo_s}","active":true,"tabs":[]}}]}}"#);
    let r_om = RecordingRunner::new(move |p: &str, a: &[&str]| {
        if (p, a[0]) == ("herdr-app", "ls") {
            ok(&ls_omitted)
        } else {
            fail("unexpected")
        }
    });
    let http_om = FakeHttp::new(&[]);
    assert_eq!(
        give_tower(
            &f.ctx(&r_om),
            &http_om.store(&f.home),
            true,
            no_made(),
            None,
        )
        .unwrap_err()
        .message,
        "a workspace on another machine gets no tower"
    );
    assert!(http_om.calls().is_empty());

    // Missing named workspace and chosen-folder pre-check before `made`.
    assert_eq!(
        give_tower(
            &f.ctx(&r_om),
            &FakeHttp::new(&[]).store(&f.home),
            true,
            Some(|| Ok("sp9".into())),
            None,
        )
        .unwrap_err()
        .message,
        "the new workspace sp9 is not listed"
    );
    let ls_held = format!(
        r#"{{"spaces":[{{"id":"sp-other","folder":"{repo_s}","machine":null,"active":true,"tabs":[]}}]}}"#
    );
    let r_held = RecordingRunner::new(move |p: &str, a: &[&str]| {
        if (p, a[0]) == ("herdr-app", "ls") {
            ok(&ls_held)
        } else {
            fail("unexpected")
        }
    });
    let claims = format!(
        r#"{{"claims":[{{"place_key":"{repo_s}","tower_id":"sp-other","token_id":"tok_o","claimed_at":1000}}]}}"#
    );
    let http_held = FakeHttp::new(&[raw(200, r#"{"towers":[]}"#), raw(200, &claims)]);
    let made_called = Cell::new(false);
    let err = give_tower(
        &f.ctx(&r_held),
        &http_held.store(&f.home),
        true,
        Some(|| {
            made_called.set(true);
            Ok("sp2".into())
        }),
        Some(&f.repo),
    )
    .unwrap_err();
    assert_eq!(
        (err.kind, err.message),
        (
            FolderClaimErrorKind::FolderClaimed,
            folder_held_by_tower_message("sp-other", &repo_s)
        )
    );
    assert!(!made_called.get());
}

#[test]
fn give_tower_handles_plain_omp_allow_home_and_starting_message() {
    let f = GiveFixture::new("plain-start", 5_000);
    let (home_s, repo_s) = (f.root.display().to_string(), f.repo.display().to_string());
    let not_git = "fatal: not a git repository (or any of the parent directories): .git\n";

    let ls_home = format!(
        r#"{{"spaces":[{{"id":"sp1","folder":"{home_s}","machine":null,"active":true,"tabs":[{{"id":"tb1","name":"1","terminals":[]}}]}}]}}"#
    );
    let r_p1 = RecordingRunner::new(move |p: &str, a: &[&str]| match (p, a[0]) {
        ("herdr-app", "ls") => ok(&ls_home),
        ("herdr-app", "do") if a[1] == "tab.new" => ok(r#"{"tab":"tb2","terminal":"t2"}"#),
        ("git", "rev-parse") => fail(not_git),
        _ => fail("unexpected"),
    });
    let said = give_tower(
        &f.ctx(&r_p1),
        &FakeHttp::new(&[raw(200, r#"{"towers":[]}"#)]).store(&f.home),
        true,
        no_made(),
        None,
    )
    .unwrap()
    .unwrap();
    assert!(said.contains(&home_s));
    let tab_new = &r_p1.ran("herdr-app", "do")[0];
    assert_eq!(tab_new[2], "tab.new");
    let payload: serde_json::Value = serde_json::from_str(&tab_new[3]).unwrap();
    assert_eq!(payload["space"], "sp1");
    assert_eq!(payload["folder"], home_s);
    assert_eq!(payload["argv"], serde_json::json!(["omp", "--allow-home"]));

    let tower = Tower {
        id: "sp1".into(),
        place_key: repo_s.clone(),
        place_path: repo_s.clone(),
        repo_label: Some("alpha".into()),
        controller_terminal_key: Some("controller:sp1".into()),
        ended_at: None,
        workspace_id: Some("sp1".into()),
        reports_enabled: false,
        created_at: 1_000,
        label: Some("alpha".into()),
        folder: Some(repo_s.clone()),
        space_folder: Some(repo_s.clone()),
        repo: None,
        controller: Some(ControllerRecord {
            terminal: "t1".into(),
            tab: "tb1".into(),
            since: 1_000,
            launched: 1_000,
        }),
    };
    let t_json = serde_json::to_string(&tower).unwrap();
    let ls_ctrl = format!(
        r#"{{"spaces":[{{"id":"sp1","folder":"{repo_s}","machine":null,"active":true,"tabs":[{{"id":"tb1","name":"tower","terminals":[{{"terminal":"t1","pane":"p-t1"}}]}}]}}]}}"#
    );
    let lock_path = f.home.join("tower.lock");
    let lp_run = lock_path.clone();
    let lock_held_on_herdr = Arc::new(Mutex::new(Vec::<bool>::new()));
    let lh_c = Arc::clone(&lock_held_on_herdr);
    let r_st = RecordingRunner::new(move |p: &str, a: &[&str]| {
        if p == "herdr-app" {
            lh_c.lock().unwrap().push(lp_run.exists());
        }
        match (p, a[0]) {
            ("herdr-app", "ls") => ok(&ls_ctrl),
            ("herdr-app", "do") if a[1] == "pane.split" || a[1] == "pane.focus" => ok("{}"),
            ("hc", "get") => {
                ok(r#"{"status":null,"pid":100,"foreground":{"name":"-zsh","pid":100}}"#)
            }
            _ => fail("unexpected"),
        }
    });
    let list = raw(200, &format!(r#"{{"towers":[{t_json}]}}"#));
    let http_st = FakeHttp::new(&[list.clone(), list]);
    let out = give_tower(
        &f.ctx(&r_st),
        &http_st.store(&f.home),
        true,
        no_made(),
        None,
    )
    .unwrap()
    .unwrap();
    assert!(out.contains("still starting"));
    // Ruling 2: lock held on every herdr-app call inside give_tower and released afterwards.
    let seen = lock_held_on_herdr.lock().unwrap();
    assert!(!seen.is_empty() && seen.iter().all(|&held| held));
    assert!(!lock_path.exists());
}

#[test]
fn open_tower_cli_returns_exit_code_1_on_server_error_with_zero_herdr_calls() {
    let f = GiveFixture::new("srv-err", 10_000);
    let tok = f.root.join("tok_1.tok");
    fs::write(&tok, "secret").unwrap();
    for (status, body, want_err) in [
        (
            "409 Conflict",
            r#"{"error":"folder_claimed","message":"held by sp1"}"#,
            "held by sp1",
        ),
        (
            "503 Service Unavailable",
            r#"{"error":"herdr_unavailable","message":"cannot reach Herdr core: try again shortly"}"#,
            "cannot reach Herdr core: try again shortly",
        ),
    ] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let resp_s = format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        let srv = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 512];
            let _ = std::io::Read::read(&mut s, &mut buf);
            let _ = std::io::Write::write_all(&mut s, resp_s.as_bytes());
        });
        let env = airport_machine::env_of(&[
            ("AIRPORT_HOME", &f.home.display().to_string()),
            ("AIRPORT_SERVER_URL", &format!("http://{addr}")),
            ("AIRPORT_ADMIN_TOKEN_FILE", &tok.display().to_string()),
        ]);
        let noop = RecordingRunner::new(|_: &str, _: &[&str]| fail("unexpected"));
        let out = crate::cli::run_cli_with_io(
            &["airport".into(), "open".into(), "tower".into()],
            &env,
            Some(&f.install),
            &noop,
            &f.clock,
            crate::cli::CliIo {
                cwd: None,
                user_home: Some(&f.root),
                columns: None,
            },
        );
        srv.join().unwrap();
        assert_eq!(out.code, 1);
        assert!(out.stdout.is_empty());
        assert_eq!(out.stderr, vec![want_err]);
        assert!(noop.calls.lock().unwrap().is_empty());
    }
}

#[test]
fn sync_layout_seam_prints_layout_error_line_when_main_layout_is_unusable() {
    let f = GiveFixture::new("layout-err", 10_000);
    let herdr_home = f.install.parent().unwrap();
    let layouts = herdr_home.join("layouts");
    fs::create_dir_all(&layouts).unwrap();
    fs::write(layouts.join("airport.json"), "{}").unwrap();
    fs::write(
        layouts.join("main.json"),
        r#"{"id":"root","type":"row","children":[]}"#,
    )
    .unwrap();
    let http = FakeHttp::new(&[raw(
        200,
        r#"{"workspace_id":"sp1","created":false,"plain_omp":true,"text":"plain omp"}"#,
    )]);
    let out = run_open_tower_with(
        Some(&f.install),
        || Ok(http.client()),
        super::give_tower::sync_layout_seam,
    )
    .unwrap();
    assert_eq!(out.len(), 1);
    assert!(
        out[0].ends_with(
            "\nlayout: layouts/main.json has no \"work\" column: Herdr's main layout changed"
        ),
        "got: {:?}",
        out[0]
    );
}
