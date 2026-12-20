use super::tests::{FakeClock, spawn_http};
use super::*;
use crate::http::ServerConfig;
use crate::run::{CommandOutput, RunOptions};
use crate::test_env::env_of;
use std::sync::Mutex;
use std::time::UNIX_EPOCH;

type ReplyFn = Box<dyn Fn(&[&str]) -> CommandOutput + Send + Sync>;

struct ScriptedRunner(Mutex<Vec<Vec<String>>>, ReplyFn);
impl ScriptedRunner {
    fn new<F: Fn(&[&str]) -> CommandOutput + Send + Sync + 'static>(f: F) -> Self {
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
        (self.1)(args)
    }
}

fn out(code: i32, stdout: &str) -> CommandOutput {
    CommandOutput {
        code,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

struct Harness(PathBuf);
impl Harness {
    fn new(tag: &str, with_template: bool) -> Self {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let raw = std::env::temp_dir().join(format!(
            "airport-launch-core-{tag}-{}-{n}",
            std::process::id()
        ));
        for sub in ["home", "user", "install/prompts/templates", "repo", "wt"] {
            fs::create_dir_all(raw.join(sub)).unwrap();
        }
        let h = Self(fs::canonicalize(&raw).unwrap());
        if with_template {
            fs::write(
                h.p("install").join(FLIGHT_TEMPLATE),
                "flight {{flight}} of {{tower}} {{where}}\n",
            )
            .unwrap();
        }
        fs::write(h.p("human-token"), "human").unwrap();
        fs::write(h.p("pilot-tok"), "pilot").unwrap();
        h
    }
    fn p(&self, rel: &str) -> PathBuf {
        self.0.join(rel)
    }
    fn tower(&self, ctrl: Option<&str>) -> Tower {
        let p = self.p("repo").display().to_string();
        serde_json::from_value(serde_json::json!({
            "id": "sp1", "place_key": p, "place_path": p, "repo_label": "alpha",
            "controller_terminal_key": ctrl, "taken_from": null, "reports_enabled": false,
            "created_at": 0, "label": "alpha", "folder": p, "space_folder": p, "repo": null,
            "controller": ctrl.map(|t| serde_json::json!({"terminal": t, "tab": "tab-1", "since": 0, "launched": 0}))
        }))
        .unwrap()
    }
    fn flight(&self, id: &str, effort: Option<FlightEffort>) -> FlightRecord {
        let (m, w) = (
            self.p("repo").display().to_string(),
            self.p("wt").display().to_string(),
        );
        serde_json::from_value(serde_json::json!({
            "id": id, "title": "Fix parser", "charter": "Ship it",
            "repo": {"key": m, "label": "alpha", "main": m}, "effort": effort,
            "terminal": "", "launched": 0,
            "copy": {"kind": "full", "path": w, "branch": "wt/1", "base": "refs/heads/main"}
        }))
        .unwrap()
    }
    fn run_launch<F>(
        &self,
        url: &str,
        runner: &dyn CommandRunner,
        clock: &dyn Clock,
        opts: (Option<&str>, Option<FlightEffort>, Option<&LaunchRestart>),
        record: F,
    ) -> Result<String, LaunchError>
    where
        F: FnOnce(&FlightRecord) -> Result<(), AirportError>,
    {
        let (home, tok, inst, uhome, repo, wt) = (
            self.p("home"),
            self.p("human-token"),
            self.p("install"),
            self.p("user"),
            self.p("repo"),
            self.p("wt"),
        );
        let env = env_of(&[
            ("AIRPORT_HOME", home.to_str().unwrap()),
            ("AIRPORT_SPACE", "sp1"),
            ("SHELL", "/bin/sh"),
            (SERVER_URL_ENV, url),
            (TOKEN_FILE_ENV, tok.to_str().unwrap()),
            (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        let caller = cfg.admin_client(&env).unwrap();
        let (ctrl, effort, restart) = opts;
        let (tower, flight) = (self.tower(ctrl), self.flight("kestrel-10", effort));
        let spec = LaunchSpec {
            tower_label: "alpha",
            main: &repo,
            worktree: Some(&wt),
            restart,
        };
        let ctx = LaunchContext {
            runner,
            env: &env,
            clock,
            cfg: &cfg,
            caller: &caller,
            install_dir: Some(&inst),
            user_home: Some(&uhome),
        };
        launch_flight(&ctx, &tower, &flight, &spec, record)
    }
}
impl Drop for Harness {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn launch_flight_happy_path_and_missing_template() {
    let h = Harness::new("happy", true);
    let pt = h.p("pilot-tok").display().to_string();
    let (url, bg) = spawn_http(1, move |m, p| {
        assert_eq!((m, p), ("POST", "/api/v1/tokens"));
        (
            200,
            serde_json::json!({"token_id": "tok-1", "token_file": pt, "role": "pilot", "terminal_key": "t-new"}).to_string(),
        )
    });
    let runner = ScriptedRunner::new(|a| match a[0] {
        "ls" => out(
            0,
            r#"{"terminals":[{"address":"t-ctrl","state":"live","status":"idle"}]}"#,
        ),
        "run" => out(0, r#"{"address":"t-new"}"#),
        "wait" => out(0, r#"{"reason":"timeout"}"#),
        other => panic!("unexpected hc {other}"),
    });
    let mut recorded = None;
    let addr = h
        .run_launch(
            &url,
            &runner,
            &FakeClock::new(50_000),
            (Some("t-ctrl"), Some(FlightEffort::Lo), None),
            |n| {
                recorded = Some((n.terminal.clone(), n.launched));
                Ok(())
            },
        )
        .unwrap();
    assert_eq!(
        (addr.as_str(), recorded),
        ("t-new", Some(("t-new".into(), 50_000)))
    );
    assert_eq!(
        fs::read_to_string(flight_role_path(&h.p("home"), "sp1", "kestrel-10")).unwrap(),
        "flight kestrel-10 of alpha in the alpha repository\n"
    );
    assert_eq!(
        fs::read_link(flight_token_path(&h.p("home"), "sp1", "kestrel-10")).unwrap(),
        h.p("pilot-tok")
    );
    let run_call = runner
        .0
        .lock()
        .unwrap()
        .iter()
        .find(|c| c[1] == "run")
        .unwrap()
        .clone();
    assert!(
        run_call.windows(2).any(|w| w == ["--parent", "t-ctrl"])
            && run_call.iter().any(|a| a.contains("--model=@smol"))
    );
    assert_eq!(bg.join().unwrap().len(), 1);

    let no_tpl = Harness::new("notpl", false);
    let err = no_tpl
        .run_launch(
            "http://127.0.0.1:9",
            &ScriptedRunner::new(|a| panic!("unexpected {}", a[0])),
            &FakeClock::new(1000),
            (None, None, None),
            |_| Ok(()),
        )
        .unwrap_err();
    assert!(!err.still_running && err.error.message.contains("FLIGHT_TEMPLATE.md"));
}

#[test]
fn launch_flight_rollback_covers_early_exit_still_running_record_and_shared_worktree() {
    let h = Harness::new("rollback", true);
    let clock = FakeClock::new(100_000);
    let pt = h.p("pilot-tok").display().to_string();
    let mint = |tid: &str, pt: &str| {
        serde_json::json!({"token_id": tid, "token_file": pt, "role": "pilot", "terminal_key": "t"})
            .to_string()
    };

    // 1. Early exit reads last 20 lines, ends terminal, revokes token, releases tickets.
    let pt1 = pt.clone();
    let (u1, b1) = spawn_http(3, move |m, p| match (m, p) {
        ("POST", "/api/v1/tokens") => (200, mint("t1", &pt1)),
        ("DELETE", "/api/v1/tokens/t1") => (200, String::new()),
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        other => panic!("unexpected {other:?}"),
    });
    let lines25: String = (1..=25)
        .map(|i| format!("line {i}"))
        .collect::<Vec<_>>()
        .join("\n");
    let r1 = ScriptedRunner::new(move |a| match a[0] {
        "run" => out(0, r#"{"address":"t-exit"}"#),
        "wait" => out(0, r#"{"reason":"exit","exit_code":3}"#),
        "read" => out(0, &serde_json::json!({"text": lines25}).to_string()),
        "kill" | "rm" => out(0, "{}"),
        other => panic!("unexpected {other}"),
    });
    let e1 = h
        .run_launch(&u1, &r1, &clock, (None, None, None), |_| Ok(()))
        .unwrap_err();
    assert!(
        !e1.still_running
            && e1
                .error
                .message
                .starts_with("flight kestrel-10 did not start (exit 3): line 6\n")
            && e1.error.message.ends_with("line 25")
    );
    assert_eq!(b1.join().unwrap()[2].1, "/api/v1/tickets/release-all");

    // 2. hc wait fails and hc kill fails -> still_running=true and NO ticket release.
    let pt2 = pt.clone();
    let (u2, b2) = spawn_http(2, move |m, p| match (m, p) {
        ("POST", "/api/v1/tokens") => (200, mint("t2", &pt2)),
        ("DELETE", "/api/v1/tokens/t2") => (200, String::new()),
        other => panic!("unexpected {other:?}"),
    });
    let r2 = ScriptedRunner::new(|a| match a[0] {
        "run" => out(0, r#"{"address":"t-stuck"}"#),
        "wait" => out(1, r#"{"error":{"kind":"internal","message":"slow"}}"#),
        "kill" => out(1, r#"{"error":{"kind":"denied","message":"no"}}"#),
        "rm" => out(0, "{}"),
        other => panic!("unexpected {other}"),
    });
    let e2 = h
        .run_launch(&u2, &r2, &clock, (None, None, None), |_| Ok(()))
        .unwrap_err();
    assert!(
        e2.still_running
            && e2.error.message
                == "hc wait failed: slow; terminal t-stuck may still run: it could not be ended (hc kill failed: no); end it in Herdr"
    );
    assert_eq!(b2.join().unwrap().len(), 2);

    // 3. Record fails and token revoke fails -> still_running=false, revoke note appended, tickets released.
    let pt3 = pt.clone();
    let (u3, b3) = spawn_http(3, move |m, p| match (m, p) {
        ("POST", "/api/v1/tokens") => (200, mint("t3", &pt3)),
        ("DELETE", "/api/v1/tokens/t3") => {
            (500, r#"{"error":"internal","message":"db down"}"#.into())
        }
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        other => panic!("unexpected {other:?}"),
    });
    let r3 = ScriptedRunner::new(|a| match a[0] {
        "run" => out(0, r#"{"address":"t-rec"}"#),
        "wait" => out(0, r#"{"reason":"timeout"}"#),
        "kill" | "rm" => out(0, "{}"),
        other => panic!("unexpected {other}"),
    });
    let e3 = h
        .run_launch(&u3, &r3, &clock, (None, None, None), |_| {
            Err(AirportError::new("flight kestrel-10 exists already"))
        })
        .unwrap_err();
    assert!(
        !e3.still_running
            && e3.error.message
                == "flight kestrel-10 exists already; token could not be revoked (db down)"
    );
    assert_eq!(b3.join().unwrap().len(), 3);
    let _ = fs::remove_file(flight_token_id_path(&h.p("home"), "sp1", "kestrel-10"));

    // 4. Continued start into a worktree held by another live flight is refused and rolled back.
    fs::create_dir_all(h.p("repo/.git")).unwrap();
    fs::write(h.p("wt/.git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();
    let (wt_s, pt4) = (h.p("wt").display().to_string(), pt);
    let tower_json = serde_json::to_string(&airport_protocol::TowerListResponse {
        towers: vec![h.tower(None)],
    })
    .unwrap();
    let (u4, b4) = spawn_http(6, move |m, p| {
        match (m, p) {
        ("POST", "/api/v1/tokens") => (200, mint("t4", &pt4)),
        ("GET", p) if p.starts_with("/api/v1/towers/sp1/sessions?prefix=") => (
            200,
            serde_json::json!({"sessions":[{"key":"sp1/kestrel-10@t-cont","terminal":"t-cont","worktree":wt_s,"omp_session_id":null}]}).to_string(),
        ),
        ("GET", "/api/v1/towers") => (200, tower_json.clone()),
        ("GET", "/api/v1/towers/sp1/sessions") => (
            200,
            serde_json::json!({"sessions":[{"key":"sp1/hawk-11@t-other","terminal":"t-other","worktree":wt_s,"omp_session_id":null}]}).to_string(),
        ),
        ("DELETE", "/api/v1/tokens/t4") => (200, String::new()),
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        other => panic!("unexpected {other:?}"),
    }
    });
    let r4 = ScriptedRunner::new(|a| match a[0] {
        "run" => out(0, r#"{"address":"t-cont"}"#),
        "wait" => out(0, r#"{"reason":"timeout"}"#),
        "ls" => out(
            0,
            r#"{"terminals":[{"address":"t-other","state":"live","status":"working"}]}"#,
        ),
        "kill" | "rm" => out(0, "{}"),
        other => panic!("unexpected {other}"),
    });
    let e4 = h
        .run_launch(
            &u4,
            &r4,
            &clock,
            (None, None, Some(&LaunchRestart::Continued)),
            |_| Ok(()),
        )
        .unwrap_err();
    assert!(
        !e4.still_running
            && e4
                .error
                .message
                .contains("the worktree of hawk-11 (t-other)")
    );
    assert_eq!(b4.join().unwrap().len(), 6);
}
