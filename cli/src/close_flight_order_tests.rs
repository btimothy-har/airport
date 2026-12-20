use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::install::tests::snapshot_tree;
use crate::run::{CommandOutput, RunOptions};
use crate::test_env::env_of;
use crate::test_support::spawn_http_with_body;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

type Timeline = Arc<Mutex<Vec<String>>>;
type RunnerHandler = Box<dyn Fn(&str, &[&str]) -> CommandOutput + Send + Sync>;

struct TimelineRunner {
    events: Timeline,
    handler: RunnerHandler,
}

impl TimelineRunner {
    fn new<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync + 'static>(
        events: Timeline,
        handler: F,
    ) -> Self {
        Self {
            events,
            handler: Box::new(handler),
        }
    }
}

impl CommandRunner for TimelineRunner {
    fn run(&self, prog: &str, args: &[&str], _opts: RunOptions<'_>) -> CommandOutput {
        assert_ne!(prog, "git", "close_gone must never run git: {args:?}");
        let sub = args.first().copied().unwrap_or("");
        self.events.lock().unwrap().push(format!("{prog}:{sub}"));
        (self.handler)(prog, args)
    }
}

fn ok_out(stdout: &str) -> CommandOutput {
    CommandOutput {
        code: 0,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

fn fail_out(stdout: &str) -> CommandOutput {
    CommandOutput {
        code: 1,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

fn mk_fixture(tag: &str) -> (PathBuf, PathBuf, PathBuf, Tower, FlightRecord) {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!(
        "airport-close-order-{tag}-{}-{n}",
        std::process::id()
    ));
    for sub in ["repo", "wt", "a/spaces/sp1", "a/spaces/sp-other"] {
        fs::create_dir_all(base.join(sub)).unwrap();
    }
    let base = fs::canonicalize(&base).unwrap();
    fs::write(base.join("tok"), "admin").unwrap();
    fs::write(base.join("a/spaces/sp1/controller.token"), "ctrl").unwrap();
    fs::write(base.join("a/spaces/sp1/role.md"), "role-text").unwrap();
    fs::write(base.join("a/spaces/sp-other/keep.txt"), "untouched").unwrap();
    fs::write(base.join("wt/work.txt"), "keep-worktree").unwrap();
    let key = base.join("repo/.git").display().to_string();
    let main_s = base.join("repo").display().to_string();
    let wt_s = base.join("wt").display().to_string();
    let tower: Tower = serde_json::from_value(serde_json::json!({
        "id": "sp1", "place_key": key, "place_path": main_s, "repo_label": "repo",
        "controller_terminal_key": null, "taken_from": null, "reports_enabled": false,
        "created_at": 0, "label": "repo", "folder": main_s, "space_folder": main_s,
        "repo": {"key": key, "label": "repo", "main": main_s}, "controller": null
    }))
    .unwrap();
    let flight: FlightRecord = serde_json::from_value(serde_json::json!({
        "id": "kestrel-10", "title": "Fix parser", "charter": "Ship it",
        "repo": {"key": key, "label": "repo", "main": main_s}, "effort": null,
        "terminal": "t-1", "launched": 0,
        "copy": {"kind": "full", "path": wt_s, "branch": "wt/1", "base": "refs/heads/main"}
    }))
    .unwrap();
    (base.clone(), base.join("a"), base.join("wt"), tower, flight)
}

#[test]
fn close_gone_ends_terminal_before_release_removes_flight_last_and_leaves_other_files_untouched() {
    let (base, ahome, wt, tower, flight) = mk_fixture("timeline");
    let tok = base.join("tok");
    let tid_file = ahome.join("spaces/sp1/flight-kestrel-10.token-id");
    fs::write(&tid_file, "tok-99999\n").unwrap();

    let mut before_home = snapshot_tree(&ahome);
    let before_wt = snapshot_tree(&wt);

    let events: Timeline = Arc::new(Mutex::new(Vec::new()));
    let http_events = Arc::clone(&events);
    let release_payload: Arc<Mutex<Option<serde_json::Value>>> = Arc::new(Mutex::new(None));
    let cap_release = Arc::clone(&release_payload);
    let (url, server) = spawn_http_with_body(3, move |m, p, body| {
        http_events.lock().unwrap().push(format!("http:{m} {p}"));
        if m == "POST" && p == "/api/v1/tickets/release-all" {
            *cap_release.lock().unwrap() = serde_json::from_slice(body).ok();
        }
        match (m, p) {
            ("DELETE", "/api/v1/tokens/tok-99999") => (200, String::new()),
            ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
            ("DELETE", "/api/v1/towers/sp1/flights/kestrel-10?expected_terminal=t-1") => {
                (200, String::new())
            }
            other => panic!("unexpected HTTP {other:?}"),
        }
    });
    let env = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, &url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg = ServerConfig::require_from_env(&env).unwrap();
    let live = HashMap::from([(
        "t-1".into(),
        TerminalInfo {
            state: "live".into(),
            status: Some("idle".into()),
        },
    )]);
    let own_body = serde_json::json!({
        "labels": {"flight": "kestrel-10"},
        "argv": ["sh", "sp1", ahome.to_string_lossy()]
    })
    .to_string();
    let runner = TimelineRunner::new(Arc::clone(&events), move |prog, args| {
        assert_eq!(prog, "hc");
        match args[0] {
            "get" => ok_out(&own_body),
            "kill" | "wait" | "rm" => ok_out("{}"),
            other => panic!("unexpected hc {other}"),
        }
    });

    assert_eq!(
        close_gone(&cfg, &env, &runner, &tower, &flight, &live, &HashSet::new()).unwrap(),
        CloseGoneOutcome::Closed
    );

    let seen = server.join().unwrap();
    assert_eq!(
        seen,
        vec![
            ("DELETE".into(), "/api/v1/tokens/tok-99999".into()),
            ("POST".into(), "/api/v1/tickets/release-all".into()),
            (
                "DELETE".into(),
                "/api/v1/towers/sp1/flights/kestrel-10?expected_terminal=t-1".into()
            ),
        ]
    );
    assert_eq!(
        *events.lock().unwrap(),
        vec![
            "hc:get",
            "hc:kill",
            "hc:wait",
            "hc:rm",
            "http:DELETE /api/v1/tokens/tok-99999",
            "http:POST /api/v1/tickets/release-all",
            "http:DELETE /api/v1/towers/sp1/flights/kestrel-10?expected_terminal=t-1",
        ]
    );

    let release_body = release_payload.lock().unwrap().clone().unwrap();
    assert_eq!(release_body["holder"], "sp1/kestrel-10@t-1");
    assert_eq!(
        release_body["reason"],
        format!(
            "{WORKSPACE_GONE}: flight kestrel-10 was closed; its working copy stays at {}",
            wt.display()
        )
    );

    // Only the flight's token-id file changed inside AIRPORT_HOME; working copy is untouched.
    before_home.remove(Path::new("spaces/sp1/flight-kestrel-10.token-id"));
    assert_eq!(snapshot_tree(&ahome), before_home);
    assert_eq!(snapshot_tree(&wt), before_wt);

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn close_gone_aborts_before_revoke_release_or_delete_when_kill_fails() {
    let (base, ahome, _wt, tower, flight) = mk_fixture("kill-fail");
    let tok = base.join("tok");
    let tid_file = ahome.join("spaces/sp1/flight-kestrel-10.token-id");
    fs::write(&tid_file, "tok-stay\n").unwrap();

    // Live recording server that answers 200 to every request and logs it so a mutant
    // ignoring HTTP errors after a failed kill is caught.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let stop_bg = Arc::clone(&stop);
    let recorded_http: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
    let rec_bg = Arc::clone(&recorded_http);
    let bg = std::thread::spawn(move || {
        while !stop_bg.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((mut s, _)) => {
                    let _ = s.set_nonblocking(false);
                    let mut buf = [0u8; 4096];
                    let n = s.read(&mut buf).unwrap_or(0);
                    let head = String::from_utf8_lossy(&buf[..n]);
                    let mut parts = head.lines().next().unwrap_or("").split_whitespace();
                    let m = parts.next().unwrap_or("").to_string();
                    let p = parts.next().unwrap_or("").to_string();
                    rec_bg.lock().unwrap().push((m, p));
                    let body = r#"{"tickets":[]}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = s.write_all(resp.as_bytes());
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break,
            }
        }
    });

    let events: Timeline = Arc::new(Mutex::new(Vec::new()));
    let env = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, &url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg = ServerConfig::require_from_env(&env).unwrap();
    let live = HashMap::from([(
        "t-1".into(),
        TerminalInfo {
            state: "live".into(),
            status: Some("idle".into()),
        },
    )]);
    let own_body = serde_json::json!({
        "labels": {"flight": "kestrel-10"},
        "argv": ["sh", "sp1", ahome.to_string_lossy()]
    })
    .to_string();
    let runner = TimelineRunner::new(Arc::clone(&events), move |_, args| match args[0] {
        "get" => ok_out(&own_body),
        "kill" => fail_out(r#"{"error":{"kind":"denied","message":"busy"}}"#),
        "wait" | "rm" => ok_out("{}"),
        other => panic!("unexpected hc {other}"),
    });

    let err = close_gone(&cfg, &env, &runner, &tower, &flight, &live, &HashSet::new()).unwrap_err();
    stop.store(true, Ordering::SeqCst);
    bg.join().unwrap();

    assert_eq!(
        err.message,
        "flight kestrel-10: terminal t-1 could not be ended (hc kill failed: busy)"
    );
    assert_eq!(
        *recorded_http.lock().unwrap(),
        Vec::<(String, String)>::new(),
        "must issue zero HTTP requests after kill failure"
    );
    assert_eq!(
        *events.lock().unwrap(),
        vec!["hc:get", "hc:kill", "hc:wait", "hc:rm"]
    );
    assert!(tid_file.exists(), "token-id file must remain on kill error");

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn close_gone_handles_non_live_and_absent_argv_terminals() {
    let (base, ahome, _wt, tower, flight) = mk_fixture("edge-cases");
    let tok = base.join("tok");

    let events: Timeline = Arc::new(Mutex::new(Vec::new()));
    let http_events = Arc::clone(&events);
    let (url, server) = spawn_http_with_body(6, move |m, p, _| {
        http_events.lock().unwrap().push(format!("http:{m} {p}"));
        match (m, p) {
            ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
            ("DELETE", "/api/v1/towers/sp1/flights/kestrel-10?expected_terminal=t-1") => {
                (200, String::new())
            }
            other => panic!("unexpected HTTP {other:?}"),
        }
    });
    let env = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, &url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg = ServerConfig::require_from_env(&env).unwrap();

    // 1. Terminal present in hc ls with non-live state ("finished"): skips hc, releases & deletes.
    let finished_live = HashMap::from([(
        "t-1".into(),
        TerminalInfo {
            state: "finished".into(),
            status: None,
        },
    )]);
    let r_no_hc = TimelineRunner::new(Arc::clone(&events), |p, a| {
        panic!("expected no hc call, saw {p} {a:?}")
    });
    assert_eq!(
        close_gone(
            &cfg,
            &env,
            &r_no_hc,
            &tower,
            &flight,
            &finished_live,
            &HashSet::new()
        )
        .unwrap(),
        CloseGoneOutcome::Closed
    );

    // 2. Terminal absent from hc ls: skips hc, releases & deletes.
    assert_eq!(
        close_gone(
            &cfg,
            &env,
            &r_no_hc,
            &tower,
            &flight,
            &HashMap::new(),
            &HashSet::new()
        )
        .unwrap(),
        CloseGoneOutcome::Closed
    );

    // 3. Live terminal whose hc get has no argv field at all: ended by kill->wait->rm, then closed.
    let live = HashMap::from([(
        "t-1".into(),
        TerminalInfo {
            state: "live".into(),
            status: Some("idle".into()),
        },
    )]);
    let r_absent_argv = TimelineRunner::new(Arc::clone(&events), |_, args| match args[0] {
        "get" => ok_out(r#"{"labels":{"flight":"kestrel-10"}}"#),
        "kill" | "wait" | "rm" => ok_out("{}"),
        other => panic!("unexpected hc {other}"),
    });
    events.lock().unwrap().clear();
    assert_eq!(
        close_gone(
            &cfg,
            &env,
            &r_absent_argv,
            &tower,
            &flight,
            &live,
            &HashSet::new()
        )
        .unwrap(),
        CloseGoneOutcome::Closed
    );
    assert_eq!(
        *events.lock().unwrap(),
        vec![
            "hc:get",
            "hc:kill",
            "hc:wait",
            "hc:rm",
            "http:POST /api/v1/tickets/release-all",
            "http:DELETE /api/v1/towers/sp1/flights/kestrel-10?expected_terminal=t-1",
        ]
    );

    assert_eq!(server.join().unwrap().len(), 6);
    let _ = fs::remove_dir_all(&base);
}
