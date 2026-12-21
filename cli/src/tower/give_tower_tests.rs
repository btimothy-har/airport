use super::give_tower::{
    require_install_dir, run_choose_open_tower_with, run_open_tower_with, sync_layout_seam,
};
use crate::http::RawResponse;
use crate::test_support::FakeHttp;
use airport_machine::controller::CONTROLLER_TEMPLATE;
use airport_machine::herdr_app::AppSpace;
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions};
use airport_machine::{Clock, SystemClock};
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

struct GiveFixture {
    root: PathBuf,
    install: PathBuf,
    home: PathBuf,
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
        let home = root.join("state");
        Self {
            root,
            install,
            home,
            clock: SteppingClock {
                ms: Cell::new(now_ms),
            },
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
}
impl Clock for SteppingClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, _: Duration) {}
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
}
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for RecordingRunner<F> {
    fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
        let mut row = vec![prog.to_string()];
        row.extend(args.iter().map(|s| (*s).to_string()));
        self.calls.lock().unwrap().push(row);
        (self.handler)(prog, args)
    }
}

fn fail(s: &str) -> CommandOutput {
    CommandOutput {
        code: 1,
        stdout: String::new(),
        stderr: s.into(),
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
    let out =
        run_open_tower_with(Some(&f.install), || Ok(http.client()), sync_layout_seam).unwrap();
    assert_eq!(out.len(), 1);
    assert!(
        out[0].ends_with(
            "\nlayout: layouts/main.json has no \"work\" column: Herdr's main layout changed"
        ),
        "got: {:?}",
        out[0]
    );
}
