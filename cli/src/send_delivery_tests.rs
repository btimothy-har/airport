use super::*;
use crate::delivery::throw_for_stopped_delivery;
use crate::guards::refuse_outside_session;
use crate::http::{ADMIN_TOKEN_FILE_ENV, RawResponse, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::run::{CommandOutput, RunOptions};
use crate::test_env::env_of;
use crate::test_support::{FakeClock, FakeHttp, spawn_http_with_body};
use airport_protocol::{FlightRecord, Tower};
use std::fs;
use std::sync::Mutex;
use std::sync::atomic::AtomicBool;
use std::time::{SystemTime, UNIX_EPOCH};

type RunnerFn = Box<dyn Fn(&str, &[&str]) -> CommandOutput + Send + Sync>;

struct ScriptedRunner(Mutex<Vec<Vec<String>>>, RunnerFn);
impl ScriptedRunner {
    fn new<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync + 'static>(f: F) -> Self {
        Self(Mutex::new(Vec::new()), Box::new(f))
    }
    fn calls(&self) -> Vec<Vec<String>> {
        self.0.lock().unwrap().clone()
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

fn flight(id: &str, terminal: &str, main: &str, wt: &str) -> FlightRecord {
    serde_json::from_value(serde_json::json!({
        "id": id, "title": format!("flight {id}"), "charter": "work",
        "repo": {"key": main, "label": "alpha", "main": main},
        "effort": null, "terminal": terminal, "launched": 1000,
        "copy": {"kind": "full", "path": wt, "branch": format!("wt/{id}"), "base": "refs/heads/main"}
    }))
    .unwrap()
}

fn tower_rec(id: &str, place: &str) -> Tower {
    serde_json::from_value(serde_json::json!({
        "id": id, "place_key": place, "place_path": place, "repo_label": "alpha",
        "controller_terminal_key": null, "taken_from": null, "reports_enabled": false,
        "created_at": 0, "label": "alpha"
    }))
    .unwrap()
}

#[test]
fn role_variants_refused_outside_session_and_only_role_is_checked() {
    // Only exact "controller" (and "flight" for send/status) is accepted; case/whitespace variants refuse.
    for bad_role in [
        "",
        "Controller",
        "controller ",
        " controller",
        "Flight",
        "admin",
    ] {
        let env = env_of(&[("AIRPORT_ROLE", bad_role), ("HC_TERMINAL_ID", "t1")]);
        assert_eq!(
            refuse_outside_session("send", &env).unwrap_err().message,
            "send runs in a controller's or a flight's session: use the flight tool",
            "role={bad_role:?}"
        );
        assert_eq!(
            refuse_outside_session("assign", &env).unwrap_err().message,
            "assign runs in a controller's session: use the flight tool",
            "role={bad_role:?}"
        );
    }
    // Exact "controller" passes even without HC_TERMINAL_ID (only role is checked).
    let ctrl_only = env_of(&[("AIRPORT_ROLE", "controller")]);
    assert!(refuse_outside_session("send", &ctrl_only).is_ok());
    assert!(refuse_outside_session("assign", &ctrl_only).is_ok());
}

#[test]
fn stopped_delivery_reports_may_have_arrived_after_withdraw_error_and_failed_reread() {
    let row = r#"{"id":19,"tower_id":"sp1","terminal_key":"t1","kind":"direct","sender":"controller","nonce":"0123456789ab","payload":"hi","state":"pending","ack_mode":null,"expect_report":false,"created_at":1,"expires_at":5001}"#;
    let fake = FakeHttp::new(&[
        RawResponse {
            status: 200,
            reason: String::new(),
            body: format!(r#"{{"deliveries":[{row}]}}"#),
        },
        RawResponse {
            status: 500,
            reason: String::new(),
            body: r#"{"error":"internal","message":"boom"}"#.into(),
        },
        RawResponse {
            status: 500,
            reason: String::new(),
            body: r#"{"error":"internal","message":"reread failed"}"#.into(),
        },
    ]);
    let client = fake.client();
    let err = throw_for_stopped_delivery(&client, "t1", "owl-1", |_| true);
    assert_eq!(
        err.message,
        "flight owl-1 took the message but did not confirm it: it may have arrived; check its status before you send it again"
    );
    assert_eq!(
        fake.call_pairs(),
        vec![
            ("GET".into(), "/api/v1/deliveries?terminal_key=t1".into()),
            ("POST".into(), "/api/v1/deliveries/19/withdraw".into()),
            ("GET".into(), "/api/v1/deliveries/19".into()),
        ]
    );
}

#[test]
fn run_send_checks_exact_id_astral_bounds_60_lines_and_never_calls_hc_send() {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!("airport-send-deliv-{}-{n}", std::process::id()));
    let (repo, wt, tok) = (base.join("repo"), base.join("wt"), base.join("tok"));
    fs::create_dir_all(repo.join(".git")).unwrap();
    fs::create_dir_all(&wt).unwrap();
    fs::write(wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();
    fs::write(&tok, "fixture-token").unwrap();
    let base = fs::canonicalize(&base).unwrap();
    let (repo_s, wt_s, tok_s) = (
        base.join("repo").display().to_string(),
        base.join("wt").display().to_string(),
        base.join("tok").display().to_string(),
    );
    static STOP_OFF: AtomicBool = AtomicBool::new(false);
    let clock = FakeClock::new(200_000);

    // 1. Flight-send astral 2001 code points refused; 2000 accepted (checked via check_text).
    assert!(check_text("send", &"\u{1F600}".repeat(2000), true, true).is_ok());
    assert_eq!(
        check_text("send", &"\u{1F600}".repeat(2001), true, true)
            .unwrap_err()
            .message,
        "send needs a text of 1 to 2000 characters, not all blank, with no control character or line separator but newline and tab"
    );

    // 2. Prefix and wrong-case ids refused before hc ls, with zero HTTP requests.
    {
        let stop_srv = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_c = std::sync::Arc::clone(&stop_srv);
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        listener.set_nonblocking(true).unwrap();
        let srv = std::thread::spawn(move || {
            let mut seen = Vec::new();
            while !stop_c.load(std::sync::atomic::Ordering::Relaxed) {
                match listener.accept() {
                    Ok((mut s, _)) => {
                        let _ = s.set_read_timeout(Some(std::time::Duration::from_secs(1)));
                        let mut buf = [0u8; 512];
                        let n = std::io::Read::read(&mut s, &mut buf).unwrap_or(0);
                        let line = String::from_utf8_lossy(&buf[..n])
                            .lines()
                            .next()
                            .unwrap_or("")
                            .to_string();
                        seen.push(line);
                        let _ = std::io::Write::write_all(
                            &mut s,
                            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
                        );
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(std::time::Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
            seen
        });
        let url = format!("http://{addr}");
        let home_s = base.display().to_string();
        let air_home = base.join("air-home").display().to_string();
        let r = ScriptedRunner::new(|_, _| out(0, r#"{"terminals":[]}"#));
        let env = env_of(&[
            (SERVER_URL_ENV, &url),
            (TOKEN_FILE_ENV, &tok_s),
            (ADMIN_TOKEN_FILE_ENV, &tok_s),
            ("HOME", &home_s),
            ("AIRPORT_HOME", &air_home),
            ("AIRPORT_SPACE", "sp1"),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        let ctx = TowerContext {
            space: "sp1".into(),
            tower: tower_rec("sp1", &repo_s),
            flights: vec![flight("owl-10", "t1", &repo_s, &wt_s)],
            caller: crate::http::HttpClient::new(crate::http::BaseUrl::Static(url), None),
        };
        let rt = Runtime {
            runner: &r,
            env: &env,
            clock: &clock,
            stop: &STOP_OFF,
        };
        for bad in ["owl-1", "OWL-10"] {
            assert_eq!(
                run_send(&cfg, &ctx, bad, "hi".into(), &rt)
                    .unwrap_err()
                    .message,
                format!("no flight {bad}")
            );
        }
        stop_srv.store(true, std::sync::atomic::Ordering::Relaxed);
        let seen = srv.join().unwrap();
        assert!(
            seen.is_empty(),
            "expected zero HTTP requests, saw: {seen:?}"
        );
        assert!(
            r.calls().is_empty(),
            "expected zero hc calls, saw: {:?}",
            r.calls()
        );
    }

    // 3. 60-line controller send delivers whole and never invokes `hc send`.
    {
        let sixty = (1..=60)
            .map(|i| format!("line {i}"))
            .collect::<Vec<_>>()
            .join("\n");
        let sixty_exp = sixty.clone();
        let wt_sess = serde_json::json!({
            "sessions": [{"key": "sp1/owl-1@t1", "terminal": "t1", "worktree": wt_s, "omp_session_id": null}]
        })
        .to_string();
        let towers = serde_json::json!({"towers": [tower_rec("sp1", &repo_s)]}).to_string();
        let ok_deliv = serde_json::json!({
            "delivery": {
                "id": 1, "tower_id": "sp1", "terminal_key": "t1", "kind": "direct",
                "sender": "controller", "nonce": "0123456789ab", "payload": sixty,
                "state": "delivered", "ack_mode": "idle_started", "expect_report": false,
                "created_at": 1, "expires_at": 5001
            },
            "outcome": "idle_started"
        })
        .to_string();
        let routes = Mutex::new(vec![
            (200, wt_sess.clone()),
            (200, towers),
            (200, wt_sess),
            (200, ok_deliv),
        ]);
        let posted = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
        let posted_c = std::sync::Arc::clone(&posted);
        let (url, handle) = spawn_http_with_body(4, move |m, _, body| {
            if m == "POST" {
                posted_c
                    .lock()
                    .unwrap()
                    .push(String::from_utf8_lossy(body).into_owned());
            }
            routes.lock().unwrap().remove(0)
        });
        let r = ScriptedRunner::new(|_, _| {
            out(
                0,
                r#"{"terminals":[{"address":"t1","state":"live","status":"idle"}]}"#,
            )
        });
        let home_s = base.display().to_string();
        let air_home = base.join("air-home").display().to_string();
        let env = env_of(&[
            (SERVER_URL_ENV, &url),
            (TOKEN_FILE_ENV, &tok_s),
            (ADMIN_TOKEN_FILE_ENV, &tok_s),
            ("HOME", &home_s),
            ("AIRPORT_HOME", &air_home),
            ("AIRPORT_SPACE", "sp1"),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        let ctx = TowerContext {
            space: "sp1".into(),
            tower: tower_rec("sp1", &repo_s),
            flights: vec![flight("owl-1", "t1", &repo_s, &wt_s)],
            caller: crate::http::HttpClient::new(crate::http::BaseUrl::Static(url.clone()), None),
        };
        let rt = Runtime {
            runner: &r,
            env: &env,
            clock: &clock,
            stop: &STOP_OFF,
        };
        assert_eq!(
            run_send(&cfg, &ctx, "owl-1", sixty_exp.clone(), &rt).unwrap(),
            "sent to owl-1"
        );
        let seen = handle.join().unwrap();
        assert_eq!(
            seen,
            vec![
                (
                    "GET".into(),
                    "/api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-1%40t1".into()
                ),
                ("GET".into(), "/api/v1/towers".into()),
                ("GET".into(), "/api/v1/towers/sp1/sessions".into(),),
                ("POST".into(), "/api/v1/deliveries?wait=true".into()),
            ]
        );
        let body: serde_json::Value = serde_json::from_str(&posted.lock().unwrap()[0]).unwrap();
        assert_eq!(body["terminal_key"], "t1");
        assert_eq!(body["sender"], "controller");
        assert_eq!(body["kind"], "direct");
        assert_eq!(body["payload"], sixty_exp);
        // Only `hc ls --all --json` ran; never `hc send`.
        assert_eq!(r.calls(), vec![vec!["hc", "ls", "--all", "--json"]]);
    }

    let _ = fs::remove_dir_all(&base);
}
