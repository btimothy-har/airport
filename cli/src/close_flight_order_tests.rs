use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::run::{CommandOutput, RunOptions};
use crate::test_env::env_of;
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{SystemTime, UNIX_EPOCH};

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

type RecordedReq = (String, String, Vec<u8>);

fn spawn_timeline_http<F>(
    expected: usize,
    events: Timeline,
    handler: F,
) -> (String, JoinHandle<Vec<RecordedReq>>)
where
    F: Fn(&str, &str, &[u8]) -> (u16, String) + Send + 'static,
{
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let handle = std::thread::spawn(move || {
        let mut seen = Vec::with_capacity(expected);
        for _ in 0..expected {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = Vec::new();
            let mut tmp = [0u8; 4096];
            let header_end = loop {
                let n = stream.read(&mut tmp).unwrap();
                if n == 0 {
                    break buf.len();
                }
                buf.extend_from_slice(&tmp[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break pos + 4;
                }
            };
            let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
            let mut lines = head.lines();
            let req_line = lines.next().unwrap_or("");
            let mut parts = req_line.split_whitespace();
            let method = parts.next().unwrap_or("").to_string();
            let path = parts.next().unwrap_or("").to_string();
            let content_len = lines
                .find_map(|l| {
                    let (k, v) = l.split_once(':')?;
                    k.eq_ignore_ascii_case("content-length")
                        .then(|| v.trim().parse::<usize>().ok())
                        .flatten()
                })
                .unwrap_or(0);
            while buf.len() < header_end + content_len {
                let n = stream.read(&mut tmp).unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&tmp[..n]);
            }
            let body_bytes = buf[header_end..buf.len().min(header_end + content_len)].to_vec();
            events.lock().unwrap().push(format!("http:{method} {path}"));
            let (status, resp_body) = handler(&method, &path, &body_bytes);
            seen.push((method, path, body_bytes));
            let reason = match status {
                200 => "OK",
                404 => "Not Found",
                409 => "Conflict",
                _ => "Error",
            };
            let resp = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{resp_body}",
                resp_body.len()
            );
            stream.write_all(resp.as_bytes()).unwrap();
        }
        seen
    });
    (format!("http://{addr}"), handle)
}

fn snapshot_tree(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn walk(base: &Path, dir: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if path.is_dir() {
                walk(base, &path, out);
            } else {
                let rel = path.strip_prefix(base).unwrap().to_path_buf();
                out.insert(rel, fs::read(&path).unwrap());
            }
        }
    }
    let mut map = BTreeMap::new();
    walk(root, root, &mut map);
    map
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
    let (url, server) = spawn_timeline_http(3, Arc::clone(&events), |m, p, _| match (m, p) {
        ("DELETE", "/api/v1/tokens/tok-99999") => (200, String::new()),
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        ("DELETE", "/api/v1/towers/sp1/flights/kestrel-10?expected_terminal=t-1") => {
            (200, String::new())
        }
        other => panic!("unexpected HTTP {other:?}"),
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

    let reqs = server.join().unwrap();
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

    // Release targets only this flight's exact session (leaving other sessions' tickets untouched).
    let release_body: serde_json::Value = serde_json::from_slice(&reqs[1].2).unwrap();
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

    let events: Timeline = Arc::new(Mutex::new(Vec::new()));
    let env = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, "http://127.0.0.1:9"),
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
    assert_eq!(
        err.message,
        "flight kestrel-10: terminal t-1 could not be ended (hc kill failed: busy)"
    );
    assert_eq!(
        *events.lock().unwrap(),
        vec!["hc:get", "hc:kill", "hc:wait", "hc:rm"]
    );
    assert!(tid_file.exists(), "token-id file must remain on kill error");

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn close_gone_handles_non_live_absent_argv_and_other_tower_held_terminals() {
    let (base, ahome, _wt, tower, flight) = mk_fixture("edge-cases");
    let tok = base.join("tok");

    let events: Timeline = Arc::new(Mutex::new(Vec::new()));
    let (url, server) = spawn_timeline_http(8, Arc::clone(&events), |m, p, _| match (m, p) {
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        ("DELETE", "/api/v1/towers/sp1/flights/kestrel-10?expected_terminal=t-1") => {
            (200, String::new())
        }
        other => panic!("unexpected HTTP {other:?}"),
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

    // 4. Live terminal held by another tower's flight: zero hc calls, releases & deletes.
    let held_by_other_flight = HashSet::from(["t-1".to_string()]);
    assert_eq!(
        close_gone(
            &cfg,
            &env,
            &r_no_hc,
            &tower,
            &flight,
            &live,
            &held_by_other_flight
        )
        .unwrap(),
        CloseGoneOutcome::Closed
    );

    assert_eq!(server.join().unwrap().len(), 8);
    let _ = fs::remove_dir_all(&base);
}
