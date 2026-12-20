use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::launch::tests::{FakeClock, spawn_http};
use crate::run::{CommandOutput, RunOptions};
use crate::test_env::env_of;
use std::fs;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

type Handler = Box<dyn Fn(&str, &[&str]) -> CommandOutput + Send + Sync>;
struct ScriptedRunner(Mutex<Vec<Vec<String>>>, Handler);
impl ScriptedRunner {
    fn new<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync + 'static>(f: F) -> Self {
        Self(Mutex::new(Vec::new()), Box::new(f))
    }
}
impl CommandRunner for ScriptedRunner {
    fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
        self.0.lock().unwrap().push(
            std::iter::once(prog)
                .chain(args.iter().copied())
                .map(String::from)
                .collect(),
        );
        (self.1)(prog, args)
    }
}

fn out(code: i32, stdout: &str) -> CommandOutput {
    CommandOutput {
        code,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

fn setup(tag: &str) -> (PathBuf, PathBuf, PathBuf, Tower, FlightRecord) {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!("airport-close-{tag}-{}-{n}", std::process::id()));
    for sub in ["repo", "wt", "u", "a/spaces/sp1"] {
        fs::create_dir_all(base.join(sub)).unwrap();
    }
    let base = fs::canonicalize(&base).unwrap();
    fs::write(base.join("tok"), "admin").unwrap();
    fs::write(base.join("a/spaces/sp1/controller.token"), "ctrl").unwrap();
    let (key, main_s, wt_s) = (
        base.join("repo/.git").display().to_string(),
        base.join("repo").display().to_string(),
        base.join("wt").display().to_string(),
    );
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
    (base.clone(), base.join("u"), base.join("a"), tower, flight)
}

#[test]
fn close_refuses_unendable_terminal_without_side_effects_and_maps_delete_409() {
    let (base, uhome, ahome, tower, flight) = setup("guards");
    let tok = base.join("tok");

    // 1. Unendable terminal refuses before any HTTP call (no revoke, release, or delete).
    let env1 = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        ("AIRPORT_SPACE", "sp1"),
        (SERVER_URL_ENV, "http://127.0.0.1:9"),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg1 = ServerConfig::require_from_env(&env1).unwrap();
    let ctx1 = TowerContext {
        space: "sp1".into(),
        tower: tower.clone(),
        flights: vec![flight.clone()],
        caller: cfg1.admin_client(&env1).unwrap(),
    };
    let r1 = ScriptedRunner::new(|_, a| match a[0] {
        "kill" => out(1, r#"{"error":{"kind":"denied","message":"busy"}}"#),
        "wait" | "rm" => out(0, "{}"),
        other => panic!("unexpected hc {other}"),
    });
    let e1 = close(
        &cfg1,
        &ctx1,
        "kestrel-10",
        &env1,
        &r1,
        &FakeClock::new(1_000),
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(
        e1.message,
        "flight kestrel-10: terminal t-1 could not be ended (hc kill failed: busy): end it, then close again"
    );

    // 2. DELETE /flights/{id} 409 revokes token first, maps conflict wording, and stops before remove_copy.
    fs::write(
        ahome.join("spaces/sp1/flight-kestrel-10.token-id"),
        "tok-close\n",
    )
    .unwrap();
    let (u2, b2) = spawn_http(5, |m, p| match (m, p) {
        ("DELETE", "/api/v1/tokens/tok-close") => (200, String::new()),
        ("GET", p) if p.starts_with("/api/v1/towers/sp1/sessions?prefix=") => {
            (200, r#"{"sessions":[]}"#.into())
        }
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        ("DELETE", p) if p.contains("expected_terminal=t-1") => {
            (409, r#"{"error":"conflict","message":"stale"}"#.into())
        }
        other => panic!("unexpected {other:?}"),
    });
    let env2 = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        ("AIRPORT_SPACE", "sp1"),
        (SERVER_URL_ENV, &u2),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg2 = ServerConfig::require_from_env(&env2).unwrap();
    let ctx2 = TowerContext {
        space: "sp1".into(),
        tower,
        flights: vec![flight],
        caller: cfg2.admin_client(&env2).unwrap(),
    };
    let r2 = ScriptedRunner::new(|prog, a| {
        assert_eq!(prog, "hc", "must not run git/remove_copy after 409");
        match a[0] {
            "kill" | "wait" | "rm" => out(0, "{}"),
            other => panic!("unexpected hc {other}"),
        }
    });
    let e2 = close(
        &cfg2,
        &ctx2,
        "kestrel-10",
        &env2,
        &r2,
        &FakeClock::new(1_000),
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(
        e2.message,
        "flight kestrel-10 was started or closed by another command"
    );
    let seen2 = b2.join().unwrap();
    assert_eq!(seen2.len(), 5);
    assert!(
        seen2
            .iter()
            .any(|(m, p)| m == "DELETE" && p == "/api/v1/tokens/tok-close")
    );
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn close_gone_handles_unlabeled_reused_own_not_found_and_held_terminals() {
    let (base, _u, ahome, tower, flight) = setup("gone");
    let tok = base.join("tok");
    let live_map = HashMap::from([(
        "t-1".into(),
        TerminalInfo {
            state: "live".into(),
            status: Some("idle".into()),
        },
    )]);
    let empty_held = HashSet::new();

    // 1. Live terminal without `flight` label -> Left, zero HTTP calls.
    let env_noop = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, "http://127.0.0.1:9"),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg_noop = ServerConfig::require_from_env(&env_noop).unwrap();
    let r_left = ScriptedRunner::new(|_, a| match a[0] {
        "get" => out(0, r#"{"labels":{},"argv":["omp"]}"#),
        other => panic!("unexpected hc {other}"),
    });
    assert_eq!(
        close_gone(
            &cfg_noop,
            &env_noop,
            &r_left,
            &tower,
            &flight,
            &live_map,
            &empty_held
        )
        .unwrap(),
        CloseGoneOutcome::Left
    );

    // 2. Reused terminal (wrong flight label, wrong tower, or wrong home in argv) -> no kill, still closes.
    let (u_reused, b_reused) = spawn_http(6, |m, p| match (m, p) {
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        ("DELETE", p) if p.contains("/flights/kestrel-10?expected_terminal=t-1") => {
            (200, String::new())
        }
        other => panic!("unexpected {other:?}"),
    });
    let env_reused = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, &u_reused),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg_reused = ServerConfig::require_from_env(&env_reused).unwrap();
    for get_body in [
        r#"{"labels":{"flight":"hawk-99"},"argv":["sp1","x"]}"#.to_string(),
        format!(
            r#"{{"labels":{{"flight":"kestrel-10"}},"argv":["other-space","{}"]}}"#,
            ahome.display()
        ),
        r#"{"labels":{"flight":"kestrel-10"},"argv":["sp1","/other-home"]}"#.to_string(),
    ] {
        let r = ScriptedRunner::new(move |_, a| match a[0] {
            "get" => out(0, &get_body),
            other => panic!("reused terminal must not be killed, saw {other}"),
        });
        assert_eq!(
            close_gone(
                &cfg_reused,
                &env_reused,
                &r,
                &tower,
                &flight,
                &live_map,
                &empty_held
            )
            .unwrap(),
            CloseGoneOutcome::Closed
        );
    }
    assert_eq!(b_reused.join().unwrap().len(), 6);

    // 3. Own live terminal matching label + argv (tower.id + home): unendable -> Err with zero HTTP calls;
    //    endable -> kills, releases, deletes -> Closed; not_found & held -> skips kill -> Closed.
    let own_body = serde_json::json!({"labels": {"flight": "kestrel-10"}, "argv": ["sh", "sp1", ahome.to_string_lossy()]}).to_string();
    let own_fail = own_body.clone();
    let r_unendable = ScriptedRunner::new(move |_, a| match a[0] {
        "get" => out(0, &own_fail),
        "kill" => out(1, r#"{"error":{"kind":"denied","message":"no"}}"#),
        "wait" | "rm" => out(0, "{}"),
        other => panic!("unexpected hc {other}"),
    });
    let e_unend = close_gone(
        &cfg_noop,
        &env_noop,
        &r_unendable,
        &tower,
        &flight,
        &live_map,
        &empty_held,
    )
    .unwrap_err();
    assert_eq!(
        e_unend.message,
        "flight kestrel-10: terminal t-1 could not be ended (hc kill failed: no)"
    );

    fs::write(
        ahome.join("spaces/sp1/flight-kestrel-10.token-id"),
        "tok-gone\n",
    )
    .unwrap();
    let expected_reason = format!(
        "{WORKSPACE_GONE}: flight kestrel-10 was closed; its working copy stays at {}",
        flight.copy.path
    );
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let u_ok = format!("http://{}", listener.local_addr().unwrap());
    let b_ok = std::thread::spawn(move || {
        use std::io::{BufRead, BufReader, Read, Write};
        let mut seen = Vec::new();
        for _ in 0..7 {
            let (mut s, _) = listener.accept().unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let (mut first, mut len) = (String::new(), 0usize);
            r.read_line(&mut first).unwrap();
            loop {
                let mut line = String::new();
                if r.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
                if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap_or(0);
                }
            }
            let mut req_body = vec![0u8; len];
            if len > 0 {
                r.read_exact(&mut req_body).unwrap();
            }
            let mut it = first.split_whitespace();
            let (m, p) = (
                it.next().unwrap_or("").to_string(),
                it.next().unwrap_or("").to_string(),
            );
            if m == "POST" && p == "/api/v1/tickets/release-all" {
                let v: serde_json::Value = serde_json::from_slice(&req_body).unwrap();
                assert_eq!(v["reason"], expected_reason);
            }
            let body = match (m.as_str(), p.as_str()) {
                ("DELETE", "/api/v1/tokens/tok-gone") => String::new(),
                ("POST", "/api/v1/tickets/release-all") => r#"{"tickets":[]}"#.into(),
                ("DELETE", p) if p.contains("/flights/kestrel-10?expected_terminal=t-1") => {
                    String::new()
                }
                other => panic!("unexpected {other:?}"),
            };
            seen.push((m, p));
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            let _ = s.write_all(resp.as_bytes());
        }
        seen
    });
    let env_ok = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, &u_ok),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg_ok = ServerConfig::require_from_env(&env_ok).unwrap();
    let r_own = ScriptedRunner::new(move |_, a| match a[0] {
        "get" => out(0, &own_body),
        "kill" | "wait" | "rm" => out(0, "{}"),
        other => panic!("unexpected hc {other}"),
    });
    assert_eq!(
        close_gone(
            &cfg_ok,
            &env_ok,
            &r_own,
            &tower,
            &flight,
            &live_map,
            &empty_held
        )
        .unwrap(),
        CloseGoneOutcome::Closed
    );
    assert!(r_own.0.lock().unwrap().iter().any(|c| c[1] == "kill"));

    let r_nf = ScriptedRunner::new(|_, a| match a[0] {
        "get" => out(1, r#"{"error":{"kind":"not_found","message":"gone"}}"#),
        other => panic!("unexpected hc {other}"),
    });
    assert_eq!(
        close_gone(
            &cfg_ok,
            &env_ok,
            &r_nf,
            &tower,
            &flight,
            &live_map,
            &empty_held
        )
        .unwrap(),
        CloseGoneOutcome::Closed
    );

    let held = HashSet::from(["t-1".to_string()]);
    let r_held = ScriptedRunner::new(|_, a| panic!("held terminal must not call hc {}", a[0]));
    assert_eq!(
        close_gone(&cfg_ok, &env_ok, &r_held, &tower, &flight, &live_map, &held).unwrap(),
        CloseGoneOutcome::Closed
    );
    let seen_ok = b_ok.join().unwrap();
    assert_eq!(seen_ok.len(), 7);
    assert!(
        seen_ok
            .iter()
            .any(|(m, p)| m == "DELETE" && p == "/api/v1/tokens/tok-gone")
    );
    let _ = fs::remove_dir_all(&base);
}
