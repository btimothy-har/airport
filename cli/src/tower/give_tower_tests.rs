use super::controller_command::CONTROLLER_TEMPLATE;
use super::folder_claim::{FolderClaimError, FolderClaimErrorKind, folder_held_message};
use super::give_tower::{check_server_api_version, give_tower};
use super::tower_store::TowerClient;
use super::tower_tab::TowerTabContext;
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

struct GiveFixture {
    root: PathBuf,
    install: PathBuf,
    home: PathBuf,
    repo: PathBuf,
    clock: FixedClock,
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
        let home = root.join("state");
        let repo = root.join("alpha");
        fs::create_dir_all(&repo).unwrap();
        Self {
            root,
            install,
            home,
            repo,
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
}
impl Drop for GiveFixture {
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
fn no_made() -> Option<fn() -> Result<String, FolderClaimError>> {
    None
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
fn give_tower_refuses_missing_or_remote_workspace_and_prechecks_chosen_folder_before_made() {
    let f = GiveFixture::new("guards", 10_000);
    let repo_s = f.repo.display().to_string();

    let ls_inactive = format!(
        r#"{{"spaces":[{{"id":"sp1","folder":"{repo_s}","machine":null,"active":false,"tabs":[]}}]}}"#
    );
    let r_in = RecordingRunner::new(move |p: &str, a: &[&str]| {
        if (p, a[0]) == ("herdr-app", "ls") {
            ok(&ls_inactive)
        } else {
            fail("unexpected")
        }
    });
    assert_eq!(
        give_tower(
            &f.ctx(&r_in),
            &FakeHttp::new(&[]).store(&f.home),
            true,
            no_made(),
            None,
            Vec::new
        )
        .unwrap_err()
        .message,
        "open tower needs a workspace"
    );
    assert_eq!(
        give_tower(
            &f.ctx(&r_in),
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

    let ls_remote = format!(
        r#"{{"spaces":[{{"id":"sp1","folder":"{repo_s}","machine":"m1","active":true,"tabs":[]}}]}}"#
    );
    let r_rem = RecordingRunner::new(move |p: &str, a: &[&str]| {
        if (p, a[0]) == ("herdr-app", "ls") {
            ok(&ls_remote)
        } else {
            fail("unexpected")
        }
    });
    let http_rem = FakeHttp::new(&[]);
    assert_eq!(
        give_tower(
            &f.ctx(&r_rem),
            &http_rem.store(&f.home),
            true,
            no_made(),
            None,
            Vec::new
        )
        .unwrap_err()
        .message,
        "a workspace on another machine gets no tower"
    );
    assert!(http_rem.calls.lock().unwrap().is_empty());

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

    // Plain user_home folder opens plain omp with --allow-home, skips sweep; repeat makes no second tab.
    let ls_home = format!(
        r#"{{"spaces":[{{"id":"sp1","folder":"{home_s}","machine":null,"active":true,"tabs":[{{"id":"tb1","name":"1","terminals":[]}}]}}]}}"#
    );
    let ls_has = format!(
        r#"{{"spaces":[{{"id":"sp1","folder":"{home_s}","machine":null,"active":true,"tabs":[{{"id":"tb1","name":"omp","terminals":[]}}]}}]}}"#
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

    let r_p2 = RecordingRunner::new(move |p: &str, a: &[&str]| match (p, a[0]) {
        ("herdr-app", "ls") => ok(&ls_has),
        ("git", "rev-parse") => fail(not_git),
        _ => fail("unexpected"),
    });
    give_tower(
        &f.ctx(&r_p2),
        &FakeHttp::new(&[raw(200, r#"{"towers":[]}"#)]).store(&f.home),
        true,
        no_made(),
        None,
        Vec::new,
    )
    .unwrap();
    assert!(r_p2.ran("herdr-app", "do").is_empty());

    // Starting controller adds missing companion pane on restore, focuses controller pane, joins sweep errors.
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
    let r_st = RecordingRunner::new(move |p: &str, a: &[&str]| match (p, a[0]) {
        ("herdr-app", "ls") => ok(&ls_ctrl),
        ("herdr-app", "do") if a[1] == "pane.split" || a[1] == "pane.focus" => ok("{}"),
        ("hc", "get") => ok(r#"{"status":null,"pid":100,"foreground":{"name":"-zsh","pid":100}}"#),
        _ => fail("unexpected"),
    });
    let http_st = FakeHttp::new(&[
        raw(200, &format!(r#"{{"towers":[{t_json}]}}"#)),
        raw(200, &t_json),
        raw(200, &t_json),
    ]);
    let out = give_tower(
        &f.ctx(&r_st),
        &http_st.store(&f.home),
        true,
        no_made(),
        None,
        || vec!["sweep note".into()],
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
}
