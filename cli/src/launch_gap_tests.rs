use super::launch_flight_tests::{Harness, ScriptedRunner, out};
use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::test_support::{FakeClock, RecordingHttp, spawn_http};
use airport_machine::env_of;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

#[test]
fn spaced_handles_directory_settled_path_and_launch_ignores_xdg_state_home() {
    let h = Harness::new("spaced-edges", true);
    let uhome = h.p("user");
    let state_dir = uhome.join(".local/state");
    fs::create_dir_all(&state_dir).unwrap();
    let settled = state_dir.join("airport-launch-settled");

    // 1. Unreadable/unwritable settled path (a directory) keeps zero gap and fails no launch.
    fs::create_dir_all(&settled).unwrap();
    let clk = FakeClock::new(50_000);
    let ran = spaced(&clk, &uhome, "a", || Ok(clk.epoch_ms())).unwrap();
    assert_eq!(ran, 50_000);
    assert!(clk.1.lock().unwrap().is_empty());
    fs::remove_dir(&settled).unwrap();

    // 2. XDG_STATE_HOME set to another directory has no effect: launch_flight still uses
    // user_home/.local/state/airport-launch-settled and enforces LAUNCH_GAP_MS against it.
    let xdg_other = h.p("other-xdg");
    fs::create_dir_all(&xdg_other).unwrap();
    fs::write(&settled, "60000\n").unwrap();
    let ptok = h.p("pilot-tok").display().to_string();
    let (url, http) = spawn_http(1, move |m, p| {
        match (m, p) {
        ("POST", "/api/v1/tokens") => (
            200,
            serde_json::json!({"token_id":"tok-xdg","token_file":ptok,"role":"pilot","terminal_key":"t40"}).to_string(),
        ),
        other => panic!("unexpected {other:?}"),
    }
    });
    let (home, tok, inst, repo, wt) = (
        h.p("home"),
        h.p("human-token"),
        h.p("install"),
        h.p("repo"),
        h.p("wt"),
    );
    let uhome = h.p("user");
    let env = env_of(&[
        ("HOME", uhome.to_str().unwrap()),
        ("AIRPORT_HOME", home.to_str().unwrap()),
        ("AIRPORT_SPACE", "sp1"),
        ("SHELL", "/bin/sh"),
        ("XDG_STATE_HOME", xdg_other.to_str().unwrap()),
        (SERVER_URL_ENV, &url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg = ServerConfig::require_from_env(&env).unwrap();
    let caller = cfg.admin_client(&env).unwrap();
    let (tower, flight) = (h.tower(None), h.flight("kestrel-10", None, None));
    let spec = LaunchSpec {
        tower_label: "alpha",
        main: &repo,
        worktree: Some(&wt),
        restart: None,
    };
    let clk_xdg = FakeClock::new(61_000);
    let runner = ScriptedRunner::new(|a| match a[0] {
        "run" => out(0, r#"{"address":"t40"}"#),
        "wait" => out(0, r#"{"reason":"timeout"}"#),
        other => panic!("unexpected hc {other}"),
    });
    let ctx = LaunchContext {
        runner: &runner,
        env: &env,
        clock: &clk_xdg,
        cfg: &cfg,
        caller: &caller,
        install_dir: Some(&inst),
        user_home: Some(&uhome),
    };
    let addr = launch_flight(&ctx, &tower, &flight, &spec, |_| Ok(())).unwrap();
    assert_eq!(addr, "t40");
    assert_eq!(*clk_xdg.1.lock().unwrap(), vec![4_000]);
    assert!(!xdg_other.join("airport-launch-settled").exists());
    assert_eq!(http.join().unwrap().len(), 1);
}

#[test]
fn launch_releases_lock_before_wait_and_unreleasable_lock_loses_no_terminal() {
    let h = Harness::new("lock-release", true);
    let lock_dir = h.p("user").join(".local/state/airport-launch.lock");
    let ptok = h.p("pilot-tok").display().to_string();

    // Case 1: lock exists during hc run and is already released before hc wait.
    let ptok1 = ptok.clone();
    let (u1, b1) = spawn_http(1, move |m, p| {
        match (m, p) {
        ("POST", "/api/v1/tokens") => (
            200,
            serde_json::json!({"token_id":"tok-1","token_file":ptok1,"role":"pilot","terminal_key":"t10"}).to_string(),
        ),
        other => panic!("unexpected {other:?}"),
    }
    });
    let held_at = Arc::new(Mutex::new(Vec::new()));
    let held_c = held_at.clone();
    let lock_c = lock_dir.clone();
    let r1 = ScriptedRunner::new(move |a| match a[0] {
        "run" => {
            held_c.lock().unwrap().push(lock_c.exists());
            out(0, r#"{"address":"t10"}"#)
        }
        "wait" => {
            held_c.lock().unwrap().push(lock_c.exists());
            out(0, r#"{"reason":"timeout"}"#)
        }
        other => panic!("unexpected hc {other}"),
    });
    let recorded1 = Arc::new(Mutex::new(None));
    let rec1_c = recorded1.clone();
    let addr1 = h
        .run_launch(
            &u1,
            &r1,
            &FakeClock::new(10_000),
            (None, None, None),
            move |f| {
                *rec1_c.lock().unwrap() = Some(f.terminal.clone());
                Ok(())
            },
        )
        .unwrap();
    assert_eq!(addr1, "t10");
    assert_eq!(*held_at.lock().unwrap(), vec![true, false]);
    assert_eq!(recorded1.lock().unwrap().as_deref(), Some("t10"));
    assert_eq!(b1.join().unwrap().len(), 1);

    // Case 2: lock directory cannot be removed (non-empty during Drop) -> terminal is NOT lost, flight is recorded.
    let ptok2 = ptok;
    let (u2, b2) = spawn_http(2, move |m, p| {
        match (m, p) {
        ("DELETE", "/api/v1/tokens/tok-1") => (200, String::new()),
        ("POST", "/api/v1/tokens") => (
            200,
            serde_json::json!({"token_id":"tok-2","token_file":ptok2,"role":"pilot","terminal_key":"t11"}).to_string(),
        ),
        other => panic!("unexpected {other:?}"),
    }
    });
    let state_dir = lock_dir.parent().unwrap().to_path_buf();
    let state_c = state_dir.clone();
    let r2 = ScriptedRunner::new(move |a| match a[0] {
        "run" => {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(&state_c, fs::Permissions::from_mode(0o500)).unwrap();
            }
            out(0, r#"{"address":"t11"}"#)
        }
        "wait" => out(0, r#"{"reason":"timeout"}"#),
        other => panic!("unexpected hc {other}"),
    });
    let recorded2 = Arc::new(Mutex::new(None));
    let rec2_c = recorded2.clone();
    let addr2 = h
        .run_launch(
            &u2,
            &r2,
            &FakeClock::new(20_000),
            (None, None, None),
            move |f| {
                *rec2_c.lock().unwrap() = Some(f.terminal.clone());
                Ok(())
            },
        )
        .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&state_dir, fs::Permissions::from_mode(0o700)).unwrap();
    }
    assert_eq!(addr2, "t11");
    assert!(
        lock_dir.exists(),
        "lock directory stayed when remove_dir failed"
    );
    assert_eq!(recorded2.lock().unwrap().as_deref(), Some("t11"));
    assert_eq!(b2.join().unwrap().len(), 2);
}

#[test]
fn launch_exit_zero_unreadable_screen_role_rewrite_launched_time_and_hc_run_refusal() {
    let h = Harness::new("edges", true);
    let ptok = h.p("pilot-tok").display().to_string();

    // 1. Pre-existing stale role file is overwritten; hc wait exit 0 + unreadable hc read gives plain error.
    let role_path = flight_role_path(&h.p("home"), "sp1", "kestrel-10");
    fs::create_dir_all(role_path.parent().unwrap()).unwrap();
    fs::write(&role_path, "STALE ROLE CONTENT").unwrap();

    let ptok1 = ptok.clone();
    let (u1, b1) = spawn_http(3, move |m, p| {
        match (m, p) {
        ("POST", "/api/v1/tokens") => (
            200,
            serde_json::json!({"token_id":"tok-e0","token_file":ptok1,"role":"pilot","terminal_key":"t20"}).to_string(),
        ),
        ("DELETE", "/api/v1/tokens/tok-e0") => (200, String::new()),
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        other => panic!("unexpected {other:?}"),
    }
    });
    let r1 = ScriptedRunner::new(|a| match a[0] {
        "run" => out(0, r#"{"address":"t20"}"#),
        "wait" if a.contains(&"--timeout") => out(0, r#"{"reason":"exit","exit_code":0}"#),
        "read" => out(
            1,
            r#"{"error":{"kind":"internal","message":"screen gone"}}"#,
        ),
        "kill" | "rm" => out(0, "{}"),
        other => panic!("unexpected hc {other}"),
    });
    let err = h
        .run_launch(
            &u1,
            &r1,
            &FakeClock::new(10_000),
            (None, None, None),
            |_| panic!("must not record on exit 0"),
        )
        .unwrap_err();
    assert_eq!(
        err.error.message,
        "flight kestrel-10 did not start (exit 0)"
    );
    assert!(!err.still_running);
    let rewritten = fs::read_to_string(&role_path).unwrap();
    assert_ne!(rewritten, "STALE ROLE CONTENT");
    assert!(rewritten.contains("kestrel-10"));
    assert_eq!(b1.join().unwrap().len(), 3);

    // 2. hc run refusal stores no flight and never calls hc wait or any server endpoint.
    let rec2 = RecordingHttp::start();
    let r2 = ScriptedRunner::new(|a| match a[0] {
        "run" => out(1, r#"{"error":{"kind":"internal","message":"no room"}}"#),
        other => panic!("must not call hc {other} after hc run refusal"),
    });
    let err2 = h
        .run_launch(
            &rec2.url,
            &r2,
            &FakeClock::new(30_000),
            (None, None, None),
            |_| panic!("must not record when hc run fails"),
        )
        .unwrap_err();
    assert_eq!(err2.error.message, "hc run failed: no room");
    assert!(
        rec2.finish().is_empty(),
        "must make zero HTTP requests after hc run refusal"
    );

    // 3. launched timestamp is the time when launch held (after hc run + hc wait), not when command began.
    let ptok3 = ptok;
    let (u3, b3) = spawn_http(1, move |m, p| {
        match (m, p) {
        ("POST", "/api/v1/tokens") => (
            200,
            serde_json::json!({"token_id":"tok-t","token_file":ptok3,"role":"pilot","terminal_key":"t21"}).to_string(),
        ),
        other => panic!("unexpected {other:?}"),
    }
    });
    let clk = Arc::new(FakeClock::new(50_000));
    let clk_r = clk.clone();
    let r3 = ScriptedRunner::new(move |a| match a[0] {
        "run" => {
            clk_r.0.fetch_add(1_000, Ordering::SeqCst);
            out(0, r#"{"address":"t21"}"#)
        }
        "wait" => {
            clk_r.0.fetch_add(5_000, Ordering::SeqCst);
            out(0, r#"{"reason":"timeout"}"#)
        }
        other => panic!("unexpected hc {other}"),
    });
    let got_launched = Arc::new(Mutex::new(0i64));
    let got_c = got_launched.clone();
    let addr3 = h
        .run_launch(&u3, &r3, clk.as_ref(), (None, None, None), move |f| {
            *got_c.lock().unwrap() = f.launched;
            Ok(())
        })
        .unwrap();
    assert_eq!(addr3, "t21");
    assert_eq!(*got_launched.lock().unwrap(), 56_000);
    assert_eq!(b3.join().unwrap().len(), 1);
}

#[test]
fn launch_allows_fresh_in_main_beside_another_and_continued_in_own_earlier_worktree() {
    let h = Harness::new("worktree-ok", true);
    let ptok = h.p("pilot-tok").display().to_string();
    let wt_s = h.p("wt").display().to_string();
    let repo_s = h.p("repo").display().to_string();

    // 1. Fresh launch (restart: None) in main checkout skips others_in_worktree and records.
    let ptok1 = ptok.clone();
    let (u1, b1) = spawn_http(1, move |m, p| {
        match (m, p) {
        ("POST", "/api/v1/tokens") => (
            200,
            serde_json::json!({"token_id":"tok-f","token_file":ptok1,"role":"pilot","terminal_key":"t30"}).to_string(),
        ),
        other => panic!("fresh launch must not query sessions/towers, got {other:?}"),
    }
    });
    let r1 = ScriptedRunner::new(|a| match a[0] {
        "run" => out(0, r#"{"address":"t30"}"#),
        "wait" => out(0, r#"{"reason":"timeout"}"#),
        other => panic!("unexpected hc {other}"),
    });
    let addr1 = h
        .run_launch_ex(
            &u1,
            &r1,
            &FakeClock::new(10_000),
            (None, None, None),
            (false, None),
            |_| Ok(()),
        )
        .unwrap();
    assert_eq!(addr1, "t30");
    assert_eq!(b1.join().unwrap().len(), 1);

    // 2. Continued launch where only own earlier session of kestrel-10 is in wt succeeds.
    let ptok2 = ptok;
    let sessions_json = serde_json::json!({
        "sessions": [
            {"key": "sp1/kestrel-10@t31", "terminal": "t31", "worktree": wt_s, "omp_session_id": null},
            {"key": "sp1/kestrel-10@t01", "terminal": "t01", "worktree": wt_s, "omp_session_id": null}
        ]
    })
    .to_string();
    let towers_json = serde_json::json!({
        "towers": [{
            "id": "sp1", "place_key": repo_s, "place_path": repo_s, "repo_label": "alpha",
            "controller_terminal_key": null, "ended_at": null, "reports_enabled": false,
            "created_at": 0, "label": "alpha", "folder": repo_s, "space_folder": repo_s,
            "repo": null, "controller": null
        }]
    })
    .to_string();
    let (u2, b2) = spawn_http(5, move |m, p| {
        match (m, p) {
        ("DELETE", "/api/v1/tokens/tok-f") => (200, String::new()),
        ("POST", "/api/v1/tokens") => (
            200,
            serde_json::json!({"token_id":"tok-c","token_file":ptok2,"role":"pilot","terminal_key":"t31"}).to_string(),
        ),
        ("GET", p) if p.contains("/sessions?prefix=sp1%2Fkestrel-10%40t31") => {
            (200, sessions_json.clone())
        }
        ("GET", "/api/v1/towers") => (200, towers_json.clone()),
        ("GET", "/api/v1/towers/sp1/sessions") => (200, sessions_json.clone()),
        other => panic!("unexpected {other:?}"),
    }
    });
    let r2 = ScriptedRunner::new(|a| match a[0] {
        "run" => out(0, r#"{"address":"t31"}"#),
        "wait" => out(0, r#"{"reason":"timeout"}"#),
        "ls" => out(
            0,
            r#"{"terminals":[{"address":"t01","state":"live","status":{"state":"idle"}}]}"#,
        ),
        other => panic!("unexpected hc {other}"),
    });
    let addr2 = h
        .run_launch(
            &u2,
            &r2,
            &FakeClock::new(20_000),
            (None, None, Some(&LaunchRestart::Continued)),
            |_| Ok(()),
        )
        .unwrap();
    assert_eq!(addr2, "t31");
    assert_eq!(b2.join().unwrap().len(), 5);
}
