use super::controller_command::CONTROLLER_TEMPLATE;
use super::folder_claim::{FolderClaimError, FolderClaimErrorKind, folder_held_message};
use super::give_tower::{
    check_server_api_version, give_tower, require_install_dir, run_open_tower_with,
};
use super::tower_lock::TOWER_LOCK_WAIT_MS;
use super::tower_store::TowerClient;
use super::tower_tab::TowerTabContext;
use super::types::AppSpace;
use crate::http::{BaseUrl, HttpClient, RawResponse, RetryPolicy, Transport, TransportError};
use crate::places::SERVER_OLDER_MESSAGE;
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::{Clock, SystemClock};
use airport_protocol::{ControllerRecord, Tower};
use std::cell::Cell;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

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
    fn zero_retry() -> RetryPolicy {
        RetryPolicy {
            window: Duration::ZERO,
            initial_delay: Duration::ZERO,
            max_delay: Duration::ZERO,
        }
    }
    fn client(&self) -> HttpClient<Self, SystemClock> {
        HttpClient::with_parts(
            self.clone(),
            SystemClock,
            BaseUrl::Static("http://x".into()),
            None,
            Self::zero_retry(),
        )
    }
    fn store(&self, home: &Path) -> TowerClient<Self, SystemClock> {
        TowerClient::with_parts(
            self.clone(),
            SystemClock,
            BaseUrl::Static("http://x".into()),
            None,
            home.into(),
            Self::zero_retry(),
        )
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
fn run_open_tower_enforces_install_layout_order_and_api_version_before_herdr_or_store() {
    let f = GiveFixture::new("cmd", 10_000);
    let noop = RecordingRunner::new(|_: &str, _: &[&str]| fail("unexpected"));

    // Ruling 4: missing install refuses before server or Herdr calls.
    let store_called = Cell::new(false);
    let err = run_open_tower_with::<FakeHttp, SystemClock, _, _>(
        None,
        &f.home,
        &f.root,
        || {
            store_called.set(true);
            Ok(FakeHttp::new(&[]).store(&f.home))
        },
        &noop,
        &f.clock,
        |_| Ok(()),
        Vec::new,
    )
    .unwrap_err();
    assert_eq!(
        err.message,
        format!("cannot read {CONTROLLER_TEMPLATE}: airport is not installed")
    );
    assert!(!store_called.get() && noop.calls.lock().unwrap().is_empty());

    // Ruling 1 & 5: layout sync runs before api_version; missing api_version and 404 refuse with SERVER_OLDER_MESSAGE and zero Herdr/tower/token calls.
    for resp in [
        raw(200, r#"{"status":"ok","version":"0.1.0"}"#),
        raw(404, ""),
    ] {
        let events = Arc::new(Mutex::new(Vec::<&'static str>::new()));
        let ev_l = Arc::clone(&events);
        let ev_s = Arc::clone(&events);
        let http = FakeHttp::new(&[resp]);
        let http_c = http.clone();
        let err = run_open_tower_with(
            Some(&f.install),
            &f.home,
            &f.root,
            || {
                ev_s.lock().unwrap().push("store");
                Ok(http_c.store(&f.home))
            },
            &noop,
            &f.clock,
            |_| {
                ev_l.lock().unwrap().push("layout");
                Ok(())
            },
            Vec::new,
        )
        .unwrap_err();
        assert_eq!(err.message, SERVER_OLDER_MESSAGE);
        assert_eq!(*events.lock().unwrap(), vec!["layout", "store"]);
        assert_eq!(
            *http.calls.lock().unwrap(),
            vec![("GET".into(), "/api/v1/health".into())]
        );
        assert!(noop.calls.lock().unwrap().is_empty());
    }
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
            Vec::new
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
            Vec::new
        )
        .unwrap_err()
        .message,
        "a workspace on another machine gets no tower"
    );
    assert!(http_om.calls.lock().unwrap().is_empty());

    // Missing named workspace and chosen-folder pre-check before `made`.
    assert_eq!(
        give_tower(
            &f.ctx(&r_om),
            &FakeHttp::new(&[]).store(&f.home),
            true,
            Some(|| Ok("sp9".into())),
            None,
            Vec::new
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
        Vec::new,
    )
    .unwrap_err();
    assert_eq!(
        (err.kind, err.message),
        (
            FolderClaimErrorKind::FolderClaimed,
            folder_held_message("sp-other", &repo_s)
        )
    );
    assert!(!made_called.get());
}

#[test]
fn give_tower_handles_plain_omp_allow_home_and_starting_message_with_sweep_errors() {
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
    let sweep_ran = Cell::new(false);
    let said = give_tower(
        &f.ctx(&r_p1),
        &FakeHttp::new(&[raw(200, r#"{"towers":[]}"#)]).store(&f.home),
        true,
        no_made(),
        None,
        || {
            sweep_ran.set(true);
            vec!["err".into()]
        },
    )
    .unwrap()
    .unwrap();
    assert!(
        said.contains(&format!("{home_s} is plain omp, not an airport"))
            && said.ends_with("A plain omp session is open there.")
            && !sweep_ran.get()
    );
    assert_eq!(
        r_p1.ran("herdr-app", "do")[0][3],
        format!(
            r#"{{"space":"sp1","name":"omp","folder":"{home_s}","argv":["omp","--allow-home"],"focus":true}}"#
        )
    );

    let tower = Tower {
        id: "sp1".into(),
        place_key: repo_s.clone(),
        place_path: repo_s.clone(),
        repo_label: Some("alpha".into()),
        controller_terminal_key: Some("controller:sp1".into()),
        taken_from: None,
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
    let http_st = FakeHttp::new(&[
        raw(200, &format!(r#"{{"towers":[{t_json}]}}"#)),
        raw(200, &t_json),
        raw(200, &t_json),
    ]);
    let sweep_saw_lock = Cell::new(true);
    let out = give_tower(
        &f.ctx(&r_st),
        &http_st.store(&f.home),
        true,
        no_made(),
        None,
        || {
            sweep_saw_lock.set(lock_path.exists());
            vec!["sweep note".into()]
        },
    )
    .unwrap()
    .unwrap();
    assert_eq!(
        out,
        "the controller is still starting: try again in a few seconds\nsweep note"
    );
    assert_eq!(
        r_st.ran("herdr-app", "do")
            .iter()
            .map(|c| c[2].as_str())
            .collect::<Vec<_>>(),
        vec!["pane.split", "pane.focus"]
    );
    // Ruling 2: lock held on every herdr-app call inside give_tower and released before sweep.
    let seen = lock_held_on_herdr.lock().unwrap();
    assert!(!seen.is_empty() && seen.iter().all(|&held| held));
    assert!(!sweep_saw_lock.get());
}

#[test]
fn give_tower_earlier_tower_take_up_and_cli_exit_code_1_on_older_server() {
    let f = GiveFixture::new("earlier", 10_000);
    let repo_s = f.repo.display().to_string();
    let tok = f.root.join("tok_1.tok");
    fs::write(&tok, "secret").unwrap();
    let mint = format!(
        r#"{{"token_id":"tok_1","token_file":"{}","role":"controller","terminal_key":"controller:sp1"}}"#,
        tok.display()
    );
    let not_git = "fatal: not a git repository (or any of the parent directories): .git\n";
    let old_tower = Tower {
        id: "sp-old".into(),
        place_key: repo_s.clone(),
        place_path: repo_s.clone(),
        repo_label: Some("alpha".into()),
        controller_terminal_key: Some("controller:sp-old".into()),
        taken_from: None,
        reports_enabled: false,
        created_at: 1_000,
        label: Some("alpha".into()),
        folder: Some(repo_s.clone()),
        space_folder: Some(repo_s.clone()),
        repo: None,
        controller: Some(ControllerRecord {
            terminal: "t-old".into(),
            tab: "tb0".into(),
            since: 2_000,
            launched: 2_000,
        }),
    };
    let new_ctrl = Tower {
        id: "sp1".into(),
        controller_terminal_key: Some("controller:sp1".into()),
        controller: Some(ControllerRecord {
            terminal: "t-new".into(),
            tab: "tb-new".into(),
            since: 10_000,
            launched: 10_000,
        }),
        ..old_tower.clone()
    };
    let old_j = serde_json::to_string(&old_tower).unwrap();
    let new_j = serde_json::to_string(&new_ctrl).unwrap();
    let claim_old = format!(
        r#"{{"claims":[{{"place_key":"{repo_s}","tower_id":"sp-old","token_id":"tok_old","claimed_at":1000}}]}}"#
    );
    let claim_new = format!(
        r#"{{"place_key":"{repo_s}","tower_id":"sp1","token_id":"tok_1","claimed_at":10000}}"#
    );
    let ls_init = format!(
        r#"{{"spaces":[{{"id":"sp1","folder":"{repo_s}","machine":null,"active":true,"tabs":[{{"id":"tb1","name":"1","terminals":[{{"terminal":"t-old","pane":"p-old"}}]}}]}}]}}"#
    );
    let ls_after = format!(
        r#"{{"spaces":[{{"id":"sp1","folder":"{repo_s}","machine":null,"active":true,"tabs":[{{"id":"tb-new","name":"tower","terminals":[{{"terminal":"t-new","pane":"p-new"}},{{"terminal":"t-sh","pane":"p-sh"}}]}}]}}]}}"#
    );

    // Ruling 3(a)+(c): non-repo folder with unlisted earlier tower takes it up (not plain omp), releases sp-old claim, posts take-up.
    let old_sessions = super::controller_command::SpacePaths::new(&f.home, "sp-old")
        .unwrap()
        .omp_sessions;
    fs::create_dir_all(&old_sessions).unwrap();
    fs::write(old_sessions.join("s.jsonl"), "{}\n").unwrap();
    let ls_i = ls_init.clone();
    let ls_a = ls_after.clone();
    let ls_calls = std::sync::atomic::AtomicUsize::new(0);
    let r_tu = RecordingRunner::new(move |p: &str, a: &[&str]| match (p, a[0]) {
        ("herdr-app", "ls") => {
            let n = ls_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            ok(if n == 0 { &ls_i } else { &ls_a })
        }
        ("herdr-app", "do") if a[1] == "tab.new" => ok(r#"{"tab":"tb-new","terminal":"t-new"}"#),
        ("herdr-app", "do") if a[1] == "tab.move" || a[1] == "pane.focus" => ok("{}"),
        ("hc", "get") => ok(r#"{"created_ms":1500}"#),
        ("hc", "ls") => ok(r#"{"terminals":[]}"#),
        ("git", "rev-parse") => fail(not_git),
        _ => fail("unexpected"),
    });
    let http_tu = FakeHttp::new(&[
        raw(200, &format!(r#"{{"towers":[{old_j}]}}"#)),
        raw(404, "m"),
        raw(200, &claim_old),
        raw(204, ""),
        raw(201, &new_j),
        raw(201, &mint),
        raw(200, &claim_new),
        raw(200, &format!(r#"{{"towers":[{old_j}]}}"#)),
        raw(201, &new_j),
        raw(200, &new_j),
        raw(204, ""),
        raw(200, r#"{"moved":0}"#),
        raw(200, &new_j),
    ]);
    assert_eq!(
        give_tower(
            &f.ctx(&r_tu),
            &http_tu.store(&f.home),
            true,
            no_made(),
            None,
            Vec::new
        )
        .unwrap(),
        None
    );
    let calls = http_tu.calls.lock().unwrap();
    assert!(calls.iter().any(
        |(m, p)| m == "DELETE" && p == "/api/v1/towers/sp-old/claim?expected_token_id=tok_old"
    ));
    assert!(
        calls
            .iter()
            .any(|(m, p)| m == "POST" && p == "/api/v1/towers/sp1/controller/take-up")
    );
    assert!(
        calls
            .iter()
            .any(|(m, p)| m == "POST" && p == "/api/v1/towers/sp1/scratchpad/take-up")
    );
    assert!(r_tu.ran("herdr-app", "do")[0][3].contains(r#""name":"tower""#));

    // Ruling 3(b): workspace that already has its own tower does not consult earlier_tower_of or release sp-old's claim.
    let existing_no_ctrl = Tower {
        controller: None,
        ..new_ctrl.clone()
    };
    let ex_j = serde_json::to_string(&existing_no_ctrl).unwrap();
    let r_ex = RecordingRunner::new(move |p: &str, a: &[&str]| match (p, a[0]) {
        ("herdr-app", "ls") => ok(&ls_init),
        ("hc", "ls") => ok(r#"{"terminals":[{"address":"t-old","state":"live"}]}"#),
        _ => fail("unexpected"),
    });
    let http_ex = FakeHttp::new(&[
        raw(200, &format!(r#"{{"towers":[{old_j},{ex_j}]}}"#)),
        raw(200, &ex_j),
        raw(200, &claim_old),
    ]);
    assert_eq!(
        give_tower(
            &f.ctx(&r_ex),
            &http_ex.store(&f.home),
            true,
            no_made(),
            None,
            Vec::new
        )
        .unwrap_err()
        .kind,
        FolderClaimErrorKind::FolderClaimed
    );
    assert!(r_ex.ran("hc", "get").is_empty());
    assert!(
        !http_ex
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|(m, _)| m == "DELETE" || m == "POST")
    );

    // Ruling 6: command-level run_cli_with_io returns exit code 1 with SERVER_OLDER_MESSAGE on older health & 404.
    for http_resp in [
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 31\r\n\r\n{\"status\":\"ok\",\"version\":\"0.1\"}",
        "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n",
    ] {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let resp_s = http_resp.to_string();
        let srv = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 512];
            let _ = std::io::Read::read(&mut s, &mut buf);
            let _ = std::io::Write::write_all(&mut s, resp_s.as_bytes());
        });
        let env = crate::test_env::env_of(&[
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
        assert_eq!(out.stderr, vec![SERVER_OLDER_MESSAGE]);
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
    let http = FakeHttp::new(&[
        raw(200, r#"{"status":"ok","version":"0.1.0","api_version":1}"#),
        raw(200, r#"{"towers":[]}"#),
    ]);
    let ls_json = format!(
        r#"{{"spaces":[{{"id":"sp1","folder":"{}","machine":null,"active":true,"tabs":[{{"id":"tb1","name":"omp","terminals":[]}}]}}]}}"#,
        f.root.display()
    );
    let runner = RecordingRunner::new(move |prog: &str, args: &[&str]| match (prog, args) {
        ("herdr-app", ["ls"]) => ok(&ls_json),
        ("herdr-app", ["do", "tab.focus", _]) => ok(r#"{"ok":true}"#),
        ("git", _) => fail("fatal: not a git repository (or any of the parent directories): .git"),
        _ => fail(&format!("unexpected {prog} {args:?}")),
    });
    let out = run_open_tower_with(
        Some(&f.install),
        &f.home,
        &f.root,
        || Ok(http.store(&f.home)),
        &runner,
        &f.clock,
        super::give_tower::sync_layout_seam,
        Vec::new,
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
