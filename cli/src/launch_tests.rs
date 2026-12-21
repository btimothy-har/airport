use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, ServerConfig, TOKEN_FILE_ENV};
use crate::test_support::{FakeClock, spawn_http};
use airport_machine::env_of;
use airport_machine::run::{CommandOutput, RunOptions};
use airport_protocol::FlightEffort;
use std::sync::{Arc, Mutex};
use std::time::UNIX_EPOCH;

type ReplyFn = Box<dyn Fn(&[&str]) -> CommandOutput + Send + Sync>;

pub(super) struct ScriptedRunner(pub(super) Mutex<Vec<Vec<String>>>, ReplyFn);
impl ScriptedRunner {
    pub(super) fn new<F: Fn(&[&str]) -> CommandOutput + Send + Sync + 'static>(f: F) -> Self {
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

pub(super) fn out(code: i32, stdout: &str) -> CommandOutput {
    CommandOutput {
        code,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

pub(super) struct Harness(PathBuf);
impl Harness {
    pub(super) fn new(tag: &str, with_template: bool) -> Self {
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
    pub(super) fn p(&self, rel: &str) -> PathBuf {
        self.0.join(rel)
    }
    pub(super) fn tower(&self, ctrl: Option<&str>) -> Tower {
        let p = self.p("repo").display().to_string();
        serde_json::from_value(serde_json::json!({
            "id": "sp1", "place_key": p, "place_path": p, "repo_label": "alpha",
            "controller_terminal_key": ctrl, "ended_at": null, "reports_enabled": false,
            "created_at": 0, "label": "alpha", "folder": p, "space_folder": p, "repo": null,
            "controller": ctrl.map(|t| serde_json::json!({"terminal": t, "tab": "tab-1", "since": 0, "launched": 0}))
        }))
        .unwrap()
    }
    pub(super) fn flight(
        &self,
        id: &str,
        effort: Option<FlightEffort>,
        sub: Option<&str>,
    ) -> FlightRecord {
        let (m, w) = (
            self.p("repo").display().to_string(),
            self.p("wt").display().to_string(),
        );
        serde_json::from_value(serde_json::json!({
            "id": id, "title": "Fix parser", "charter": "Ship it",
            "repo": {"key": m, "label": "alpha", "main": m}, "effort": effort,
            "terminal": "", "launched": 0,
            "copy": {"kind": "full", "path": w, "branch": "wt/1", "base": "refs/heads/main", "subfolder": sub}
        }))
        .unwrap()
    }
    pub(super) fn run_launch<F>(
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
        self.run_launch_ex(url, runner, clock, opts, (true, None), record)
    }
    pub(super) fn run_launch_ex<F>(
        &self,
        url: &str,
        runner: &dyn CommandRunner,
        clock: &dyn Clock,
        opts: (Option<&str>, Option<FlightEffort>, Option<&LaunchRestart>),
        wt_opts: (bool, Option<&str>),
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
            ("HOME", uhome.to_str().unwrap()),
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
        let (use_wt, sub) = wt_opts;
        let (tower, flight) = (self.tower(ctrl), self.flight("kestrel-10", effort, sub));
        let spec = LaunchSpec {
            tower_label: "alpha",
            main: &repo,
            worktree: use_wt.then_some(wt.as_path()),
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
fn launch_flight_happy_path_shell_execution_cwd_and_missing_template() {
    let h = Harness::new("happy", true);
    let bin = h.p("stub-bin");
    fs::create_dir_all(&bin).unwrap();
    let stub_omp = bin.join("omp");
    fs::write(
        &stub_omp,
        "#!/bin/sh\nif [ \"$1\" = config ]; then printf '%s' \"${STUB_ROLES:-{}}\"; exit 0; fi\nprintf 'pid=%s|%s\\nrun=%s\\nadmin=%s\\nurl=%s\\ntok=%s\\nflight=%s\\ntitle=%s\\nargs=%s\\n' \"$$\" \"$AIRPORT_PID\" \"$AIRPORT_RUN_ID\" \"${AIRPORT_ADMIN_TOKEN_FILE-UNSET}\" \"$AIRPORT_SERVER_URL\" \"$AIRPORT_TOKEN_FILE\" \"$AIRPORT_FLIGHT\" \"$AIRPORT_FLIGHT_TITLE\" \"$*\"\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&stub_omp, fs::Permissions::from_mode(0o755)).unwrap();
    }

    // Run built shell line in real /bin/sh for (effort, roles, restart) cases.
    let cases = [
        (None, "{}", None, "--config "),
        (
            Some(FlightEffort::Lo),
            r#"{"smol":"x"}"#,
            None,
            "--model=@smol",
        ),
        (Some(FlightEffort::Lo), "{}", None, "--thinking=low"),
        (
            Some(FlightEffort::Hi),
            "{}",
            Some(LaunchRestart::Continued),
            "--continue --thinking=high",
        ),
    ];
    let pt = h.p("pilot-tok").display().to_string();
    let (url, bg) = spawn_http(cases.len() + 1, move |m, p| {
        match (m, p) {
        ("POST", "/api/v1/tokens") => (
            200,
            serde_json::json!({"token_id": "tok-1", "token_file": pt, "role": "pilot", "terminal_key": "t-new"}).to_string(),
        ),
        ("GET", p) if p.starts_with("/api/v1/towers/sp1/sessions?prefix=") => {
            (200, r#"{"sessions":[]}"#.into())
        }
        other => panic!("unexpected {other:?}"),
    }
    });
    for (effort, roles, restart, want_flag) in &cases {
        let _ = fs::remove_file(flight_token_id_path(&h.p("home"), "sp1", "kestrel-10"));
        let runner = ScriptedRunner::new(|a| match a[0] {
            "ls" => out(
                0,
                r#"{"terminals":[{"address":"t-ctrl","state":"live","status":"idle"}]}"#,
            ),
            "run" => out(0, r#"{"address":"t-new"}"#),
            "wait" => out(0, r#"{"reason":"timeout"}"#),
            other => panic!("unexpected hc {other}"),
        });
        let mut rec = None;
        let clock = FakeClock::new(50_000);
        let addr = h
            .run_launch(
                &url,
                &runner,
                &clock,
                (Some("t-ctrl"), *effort, restart.as_ref()),
                |n| {
                    rec = Some((n.terminal.clone(), n.launched));
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(
            (addr.as_str(), rec),
            ("t-new", Some(("t-new".into(), clock.epoch_ms())))
        );
        let run_call = runner
            .0
            .lock()
            .unwrap()
            .iter()
            .find(|c| c[1] == "run")
            .unwrap()
            .clone();
        assert!(run_call.windows(2).any(|w| w == ["--parent", "t-ctrl"]));
        let dash = run_call.iter().position(|a| a == "--").unwrap();
        let labels: Vec<_> = run_call[..dash]
            .windows(2)
            .filter(|w| w[0] == "--label")
            .map(|w| w[1].as_str())
            .collect();
        assert_eq!(
            labels,
            [
                "airport.tower=sp1",
                "airport.role=flight",
                "airport.flight=kestrel-10"
            ]
        );
        let sh_args = &run_call[dash + 3..]; // <line>, "flight", $1..$13
        let line = &sh_args[0];
        assert!(
            line.contains("curl -sS --max-time 2 -K -"),
            "expected stdin curl config in {line}"
        );
        assert!(
            !line.contains("Authorization: Bearer $(cat"),
            "token must never appear in curl argv: {line}"
        );
        assert!(
            !line.contains("pilot-tok"),
            "generated line must hold no token path/text directly: {line}"
        );
        let res = std::process::Command::new("/bin/sh")
            .arg("-c")
            .args(sh_args)
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .env("STUB_ROLES", roles)
            .env(ADMIN_TOKEN_FILE_ENV, "must-be-unset")
            .env_remove("HC_TERMINAL_ID")
            .output()
            .unwrap();
        let text = String::from_utf8(res.stdout).unwrap();
        let pid_line = text.lines().next().unwrap();
        let (p1, p2) = pid_line
            .strip_prefix("pid=")
            .unwrap()
            .split_once('|')
            .unwrap();
        assert_eq!(p1, p2, "wrapper must preserve AIRPORT_PID=$$");
        let run_line = text.lines().nth(1).unwrap().strip_prefix("run=").unwrap();
        assert!(
            run_line.starts_with("run_") && run_line.len() == 20,
            "bad run id: {run_line}"
        );
        assert!(line.contains(&format!("AIRPORT_RUN_ID=\"{run_line}\"")));
        assert!(line.contains(&format!(r#"{{"run_id":"{run_line}"}}"#)));
        assert!(text.contains("admin=UNSET\n"));
        assert!(text.contains(&format!("url={url}\n")));
        assert!(text.contains(&format!(
            "tok={}\n",
            flight_token_path(&h.p("home"), "sp1", "kestrel-10").display()
        )));
        assert!(text.contains("flight=kestrel-10\ntitle=Fix parser\n"));
        assert!(text.contains(want_flag), "missing {want_flag} in {text}");
    }
    assert_eq!(bg.join().unwrap().len(), cases.len() + 1);
    let role_text =
        fs::read_to_string(flight_role_path(&h.p("home"), "sp1", "kestrel-10")).unwrap();
    assert!(role_text.contains("kestrel-10") && role_text.contains("alpha"));

    // Table test for --cwd choice: recorded subfolder dir, file, missing, none, and main checkout.
    fs::create_dir_all(h.p("wt/pkg")).unwrap();
    fs::write(h.p("wt/file"), "x").unwrap();
    let cwd_cases = [
        (true, Some("pkg"), h.p("wt/pkg")),
        (true, Some("file"), h.p("wt")),
        (true, Some("missing"), h.p("wt")),
        (true, None, h.p("wt")),
        (false, None, h.p("repo")),
    ];
    let pt2 = h.p("pilot-tok").display().to_string();
    let (u2, b2) = spawn_http(cwd_cases.len(), move |_, _| {
        (200, serde_json::json!({"token_id": "tok-c", "token_file": pt2, "role": "pilot", "terminal_key": "t-c"}).to_string())
    });
    for &(use_wt, sub, ref expected_cwd) in &cwd_cases {
        let _ = fs::remove_file(flight_token_id_path(&h.p("home"), "sp1", "kestrel-10"));
        let r = ScriptedRunner::new(|a| match a[0] {
            "run" => out(0, r#"{"address":"t-c"}"#),
            "wait" => out(0, r#"{"reason":"timeout"}"#),
            other => panic!("unexpected {other}"),
        });
        h.run_launch_ex(
            &u2,
            &r,
            &FakeClock::new(1000),
            (None, None, None),
            (use_wt, sub),
            |_| Ok(()),
        )
        .unwrap();
        let rc =
            r.0.lock()
                .unwrap()
                .iter()
                .find(|c| c[1] == "run")
                .unwrap()
                .clone();
        let pos = rc.iter().position(|a| a == "--cwd").unwrap();
        assert_eq!(&PathBuf::from(&rc[pos + 1]), expected_cwd);
    }
    assert_eq!(b2.join().unwrap().len(), cwd_cases.len());

    // Missing template fails naming FLIGHT_TEMPLATE.md before any hc call.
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
fn launch_flight_rollback_checks_order_exit_codes_unendable_exit_mint_fail_and_shared_worktree() {
    let h = Harness::new("rollback", true);
    let clock = FakeClock::new(100_000);
    let pt = h.p("pilot-tok").display().to_string();
    let mint = |tid: &str, pt: &str| {
        serde_json::json!({"token_id": tid, "token_file": pt, "role": "pilot", "terminal_key": "t"})
            .to_string()
    };

    // 1. Early exit with null exit_code + last 20 lines, kill/wait/rm BEFORE release-all.
    let seq1 = Arc::new(Mutex::new(Vec::<String>::new()));
    let (seq1_http, pt1) = (Arc::clone(&seq1), pt.clone());
    let (u1, b1) = spawn_http(3, move |m, p| {
        seq1_http.lock().unwrap().push(format!("http:{m}:{p}"));
        match (m, p) {
            ("POST", "/api/v1/tokens") => (200, mint("t1", &pt1)),
            ("DELETE", "/api/v1/tokens/t1") => (200, String::new()),
            ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
            other => panic!("unexpected {other:?}"),
        }
    });
    let seq1_hc = Arc::clone(&seq1);
    let r1 = ScriptedRunner::new(move |a| {
        seq1_hc.lock().unwrap().push(format!("hc:{}", a[0]));
        match a[0] {
            "run" => out(0, r#"{"address":"t-exit"}"#),
            "wait" => out(0, r#"{"reason":"exit","exit_code":null}"#),
            "read" => out(
                0,
                &serde_json::json!({"text": "startup failed\n"}).to_string(),
            ),
            "kill" | "rm" => out(0, "{}"),
            other => panic!("unexpected {other}"),
        }
    });
    let e1 = h
        .run_launch(&u1, &r1, &clock, (None, None, None), |_| Ok(()))
        .unwrap_err();
    assert!(
        !e1.still_running
            && e1.error.message.contains("kestrel-10")
            && e1.error.message.contains("startup failed")
    );
    assert_eq!(b1.join().unwrap().len(), 3);
    let log1 = seq1.lock().unwrap().clone();
    let rm_pos = log1.iter().position(|e| e == "hc:rm").unwrap();
    let rel_pos = log1
        .iter()
        .position(|e| e == "http:POST:/api/v1/tickets/release-all")
        .unwrap();
    assert!(log1.contains(&"hc:kill".into()) && rm_pos < rel_pos);

    // 2. Early exit whose terminal cannot be ended still returns plain error, still_running=false, releases tickets.
    let pt1b = pt.clone();
    let (u1b, b1b) = spawn_http(3, move |m, p| match (m, p) {
        ("POST", "/api/v1/tokens") => (200, mint("t1b", &pt1b)),
        ("DELETE", "/api/v1/tokens/t1b") => (200, String::new()),
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        other => panic!("unexpected {other:?}"),
    });
    let r1b = ScriptedRunner::new(|a| match a[0] {
        "run" => out(0, r#"{"address":"t-ex2"}"#),
        "wait" => out(0, r#"{"reason":"exit"}"#),
        "read" => out(1, "{}"),
        "kill" => out(1, r#"{"error":{"kind":"denied","message":"no"}}"#),
        "rm" => out(0, "{}"),
        other => panic!("unexpected {other}"),
    });
    let e1b = h
        .run_launch(&u1b, &r1b, &clock, (None, None, None), |_| Ok(()))
        .unwrap_err();
    assert!(
        !e1b.still_running
            && e1b.error.message == "flight kestrel-10 did not start (exit undefined)"
    );
    assert_eq!(b1b.join().unwrap()[2].1, "/api/v1/tickets/release-all");

    // 3. Token mint 500 failure ends terminal and releases tickets without DELETE token.
    let (u_mint, b_mint) = spawn_http(2, |m, p| match (m, p) {
        ("POST", "/api/v1/tokens") => (500, r#"{"error":"internal","message":"mint boom"}"#.into()),
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        other => panic!("unexpected {other:?}"),
    });
    let r_mint = ScriptedRunner::new(|a| match a[0] {
        "run" => out(0, r#"{"address":"t-m"}"#),
        "kill" | "wait" | "rm" => out(0, "{}"),
        other => panic!("unexpected {other}"),
    });
    let e_mint = h
        .run_launch(&u_mint, &r_mint, &clock, (None, None, None), |_| Ok(()))
        .unwrap_err();
    assert!(!e_mint.still_running && e_mint.error.message == "mint boom");
    assert_eq!(b_mint.join().unwrap().len(), 2);

    // 4. hc wait fails and hc kill fails -> still_running=true and NO ticket release.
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

    // 5. Record fails and token revoke fails -> still_running=false, revoke note appended, tickets released.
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

    // 6. Continued start into a worktree held by another live flight is refused and rolled back.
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
        ("GET", p) if p.starts_with("/api/v1/towers/sp1/sessions?prefix=") => (200, serde_json::json!({"sessions":[{"key":"sp1/kestrel-10@t-cont","terminal":"t-cont","worktree":wt_s,"omp_session_id":null}]}).to_string()),
        ("GET", "/api/v1/towers") => (200, tower_json.clone()),
        ("GET", "/api/v1/towers/sp1/sessions") => (200, serde_json::json!({"sessions":[{"key":"sp1/hawk-11@t-other","terminal":"t-other","worktree":wt_s,"omp_session_id":null}]}).to_string()),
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
