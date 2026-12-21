use super::tests::{ScriptedRunner, out, setup};
use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::test_support::{FakeClock, RecordingHttp, run_git_isolated, spawn_http_with_body};
use airport_machine::env_of;
use airport_machine::run::RunOptions;
use airport_protocol::{FlightEffort, FlightRecord, Tower};
use std::fs;
use std::sync::{Arc, Mutex};

fn tower_of(repo: &Path) -> Tower {
    let s = repo.display().to_string();
    let key = format!("{s}/.git");
    serde_json::from_value(serde_json::json!({
        "id": "sp1", "place_key": key, "place_path": s, "repo_label": "repo",
        "controller_terminal_key": null, "taken_from": null, "reports_enabled": false,
        "created_at": 0, "label": "repo", "folder": s, "space_folder": s,
        "repo": {"key": key, "label": "repo", "main": s}, "controller": null
    }))
    .unwrap()
}

fn flight_of_spec(
    id: &str,
    terminal: &str,
    launched: i64,
    repo: &Path,
    wt: &Path,
    effort: Option<FlightEffort>,
) -> FlightRecord {
    let s = repo.display().to_string();
    serde_json::from_value(serde_json::json!({
        "id": id, "title": "Fix it", "charter": "Do the thing",
        "repo": {"key": format!("{s}/.git"), "label": "repo", "main": s},
        "effort": effort, "terminal": terminal, "launched": launched,
        "copy": {"kind": "full", "path": wt.display().to_string(), "branch": format!("wt/{id}"), "base": "main", "subfolder": null, "custom": null}
    }))
    .unwrap()
}

#[test]
fn start_restarts_no_agent_shell_after_120s_spares_other_flights_and_preserves_fields() {
    let (base, repo, wt, uhome, ahome) = setup("shell120");
    fs::create_dir_all(ahome.join("spaces/sp1")).unwrap();
    fs::write(ahome.join("spaces/sp1/controller.token"), "ctrl").unwrap();
    fs::write(wt.join(".git"), "gitdir: ../repo/.git\n").unwrap();
    let tok = base.join("tok");
    let install = base.join("install");
    let tower = tower_of(&repo);
    let flight_a = flight_of_spec("a", "t1", 1_000, &repo, &wt, Some(FlightEffort::Hi));
    let flight_b = flight_of_spec("b", "t9", 1_000, &repo, &wt, None);

    let put_body = Arc::new(Mutex::new(String::new()));
    let put_body_c = put_body.clone();
    let ptok_s = tok.display().to_string();
    let (url, http) = spawn_http_with_body(7, move |m, p, body| {
        match (m, p) {
        ("GET", p) if p.contains("/sessions?prefix=sp1%2Fa%40") => {
            (200, r#"{"sessions":[]}"#.into())
        }
        ("GET", "/api/v1/towers") => (200, r#"{"towers":[]}"#.into()),
        ("POST", "/api/v1/tickets/release-all") => {
            let s = std::str::from_utf8(body).unwrap();
            assert!(s.contains(r#""holder":"sp1/a@t1""#), "must release only a: {s}");
            (200, r#"{"tickets":[]}"#.into())
        }
        ("GET", "/api/v1/tickets?assigned_to=t1&open=true") => (200, r#"{"tickets":[]}"#.into()),
        ("POST", "/api/v1/tokens") => (
            200,
            serde_json::json!({"token_id":"tok-1","token_file":ptok_s,"role":"pilot","terminal_key":"t2"}).to_string(),
        ),
        ("PUT", "/api/v1/towers/sp1/flights/a?expected_terminal=t1") => {
            *put_body_c.lock().unwrap() = String::from_utf8_lossy(body).into_owned();
            (200, "{}".into())
        }
        other => panic!("unexpected HTTP {other:?}"),
    }
    });
    let env = env_of(&[
        ("HOME", uhome.to_str().unwrap()),
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, &url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg = ServerConfig::require_from_env(&env).unwrap();
    let ctx = TowerContext {
        space: "sp1".into(),
        tower,
        flights: vec![flight_a, flight_b],
        caller: crate::http::HttpClient::new(crate::http::BaseUrl::Static(url), None),
    };
    let runner = ScriptedRunner::new(|_, args| match args[0] {
        "ls" => out(
            0,
            r#"{"terminals":[{"address":"t1","state":"live","status":null},{"address":"t9","state":"finished","status":null}]}"#,
        ),
        "kill" | "rm" => {
            assert!(args.contains(&"t1"), "must end only t1, got {args:?}");
            out(0, "{}")
        }
        "wait" => out(0, r#"{"reason":"timeout"}"#),
        "run" => out(0, r#"{"address":"t2"}"#),
        other => panic!("unexpected hc {other}"),
    });

    // At 121_000 (120_000 ms after launched=1_000), live terminal with status:null is ended and restarted.
    let text = start(
        &cfg,
        &ctx,
        "a",
        &env,
        &runner,
        &FakeClock::new(121_000),
        Some(&install),
        Some(&uhome),
    )
    .unwrap();
    // Nothing released -> no "Back in the queue" line.
    assert!(
        text.contains("a")
            && text.contains("t2")
            && text.contains(&wt.display().to_string())
            && !text.contains("Back in the queue")
    );
    let saved: FlightRecord = serde_json::from_str(&put_body.lock().unwrap()).unwrap();
    assert_eq!(saved.title, "Fix it");
    assert_eq!(saved.charter, "Do the thing");
    assert_eq!(saved.effort, Some(FlightEffort::Hi));
    assert_eq!(saved.terminal, "t2");
    // hc run carried the hi effort flag.
    let run_call = runner
        .0
        .lock()
        .unwrap()
        .iter()
        .find(|c| c[0] == "hc" && c[1] == "run")
        .cloned()
        .unwrap();
    assert!(
        run_call
            .iter()
            .any(|a| a.contains("slow") && a.contains("high"))
    );
    assert_eq!(http.join().unwrap().len(), 7);
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn start_refuses_gone_copy_when_main_is_not_repo_or_has_no_commit() {
    let (base, _repo, _wt, uhome, ahome) = setup("nocopy");
    fs::create_dir_all(ahome.join("spaces/sp1")).unwrap();
    fs::write(ahome.join("spaces/sp1/controller.token"), "ctrl").unwrap();
    let tok = base.join("tok");
    let install = base.join("install");
    let gone_wt = base.join("missing-wt");

    let empty_repo = base.join("empty-repo");
    fs::create_dir_all(&empty_repo).unwrap();
    assert_eq!(
        run_git_isolated(
            &["-C", empty_repo.to_str().unwrap(), "init", "-b", "main"],
            RunOptions::default()
        )
        .code,
        0
    );

    for (label, main_dir) in [("plain folder", uhome.clone()), ("no commit", empty_repo)] {
        let tower = tower_of(&main_dir);
        let flight = flight_of_spec("a", "t1", 1_000, &main_dir, &gone_wt, None);
        let rec = RecordingHttp::with_responses(vec![
            (200, r#"{"sessions":[]}"#.into()),
            (200, r#"{"places":[]}"#.into()),
        ]);
        let env = env_of(&[
            ("HOME", uhome.to_str().unwrap()),
            ("AIRPORT_HOME", ahome.to_str().unwrap()),
            (SERVER_URL_ENV, &rec.url),
            (TOKEN_FILE_ENV, tok.to_str().unwrap()),
            (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        let ctx = TowerContext {
            space: "sp1".into(),
            tower,
            flights: vec![flight],
            caller: crate::http::HttpClient::new(
                crate::http::BaseUrl::Static(rec.url.clone()),
                None,
            ),
        };
        let runner = ScriptedRunner::new(move |_, args| match args[0] {
            "ls" => out(
                0,
                r#"{"terminals":[{"address":"t1","state":"finished","status":null}]}"#,
            ),
            other => panic!("must not call hc {other} for {label}"),
        });
        let err = start(
            &cfg,
            &ctx,
            "a",
            &env,
            &runner,
            &FakeClock::new(5_000),
            Some(&install),
            Some(&uhome),
        )
        .unwrap_err();
        assert!(
            err.message
                .starts_with("flight a: could not make its working copy: "),
            "{label}: {}",
            err.message
        );
        let calls: Vec<(String, String)> =
            rec.finish().into_iter().map(|(m, p, _)| (m, p)).collect();
        assert_eq!(calls.len(), 2, "{label}: {calls:?}");
        assert_eq!(calls[0].0, "GET");
        assert!(
            calls[0].1.contains("/sessions?prefix=sp1%2Fa%40t1"),
            "{calls:?}"
        );
        assert_eq!(calls[1].0, "GET");
        assert!(calls[1].1.starts_with("/api/v1/places"), "{calls:?}");
    }
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn start_detects_main_checkout_via_symlink_and_trailing_slash_and_refuses_case_different_path() {
    let (base, repo, wt, uhome, ahome) = setup("main-spell");
    fs::create_dir_all(ahome.join("spaces/sp1")).unwrap();
    fs::write(ahome.join("spaces/sp1/controller.token"), "ctrl").unwrap();
    fs::write(wt.join(".git"), "gitdir: ../repo/.git\n").unwrap();
    let tok = base.join("tok");
    let install = base.join("install");
    let tower = tower_of(&repo);
    let flight = flight_of_spec("a", "t1", 1_000, &repo, &wt, None);

    let link = base.join("main-link");
    std::os::unix::fs::symlink(&repo, &link).unwrap();
    let trailing = format!("{}/", repo.display());

    // 1. Symlink and trailing-slash spellings of main checkout are treated as unplaced and restarted.
    for (label, spelled) in [
        ("symlink", link.display().to_string()),
        ("trailing slash", trailing),
    ] {
        let ptok_s = tok.display().to_string();
        let sess_json = serde_json::json!({
            "sessions": [{"key": "sp1/a@t1", "terminal": "t1", "worktree": spelled, "omp_session_id": null}]
        })
        .to_string();
        let expected = if label == "symlink" { 7 } else { 8 };
        let (url, http) = spawn_http_with_body(expected, move |m, p, _| {
            match (m, p) {
            ("DELETE", "/api/v1/tokens/tok-s") => (200, String::new()),
            ("GET", p) if p.contains("/sessions?prefix=sp1%2Fa%40t1") => (200, sess_json.clone()),
            ("GET", p) if p.contains("/sessions?prefix=sp1%2Fa%40t2") => {
                (200, r#"{"sessions":[]}"#.into())
            }
            ("GET", "/api/v1/towers") => (200, r#"{"towers":[]}"#.into()),
            ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
            ("GET", "/api/v1/tickets?assigned_to=t1&open=true") => {
                (200, r#"{"tickets":[]}"#.into())
            }
            ("POST", "/api/v1/tokens") => (
                200,
                serde_json::json!({"token_id":"tok-s","token_file":ptok_s,"role":"pilot","terminal_key":"t2"}).to_string(),
            ),
            ("PUT", "/api/v1/towers/sp1/flights/a?expected_terminal=t1") => (200, "{}".into()),
            other => panic!("{label}: unexpected HTTP {other:?}"),
        }
        });
        let env = env_of(&[
            ("HOME", uhome.to_str().unwrap()),
            ("AIRPORT_HOME", ahome.to_str().unwrap()),
            (SERVER_URL_ENV, &url),
            (TOKEN_FILE_ENV, tok.to_str().unwrap()),
            (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        let ctx = TowerContext {
            space: "sp1".into(),
            tower: tower.clone(),
            flights: vec![flight.clone()],
            caller: crate::http::HttpClient::new(crate::http::BaseUrl::Static(url), None),
        };
        let runner = ScriptedRunner::new(move |_, args| match args[0] {
            "ls" => out(
                0,
                r#"{"terminals":[{"address":"t1","state":"live","status":"working"}]}"#,
            ),
            "kill" | "rm" => out(0, "{}"),
            "wait" => out(0, r#"{"reason":"timeout"}"#),
            "run" => out(0, r#"{"address":"t2"}"#),
            other => panic!("{label}: unexpected hc {other}"),
        });
        let text = start(
            &cfg,
            &ctx,
            "a",
            &env,
            &runner,
            &FakeClock::new(5_000),
            Some(&install),
            Some(&uhome),
        )
        .unwrap();
        assert!(
            text.contains("a") && text.contains("t2") && text.contains(&wt.display().to_string()),
            "{label}: {text}"
        );
        assert_eq!(http.join().unwrap().len(), expected);
    }

    // 2. A path differing from main ONLY in letter case (absent/repo vs absent/REPO) is NOT main ->
    // live flight is refused as already running (catches case-folding is_main on both macOS and Linux).
    let absent_main = base.join("absent/repo");
    let case_twin = base.join("absent/REPO").display().to_string();
    let case_tower = tower_of(&absent_main);
    let case_flight = flight_of_spec("a", "t1", 1_000, &absent_main, &wt, None);
    let sess_other = serde_json::json!({
        "sessions": [{"key": "sp1/a@t1", "terminal": "t1", "worktree": case_twin, "omp_session_id": null}]
    })
    .to_string();
    let rec_ref = RecordingHttp::with_responses(vec![(200, sess_other)]);
    let env_ref = env_of(&[
        ("HOME", uhome.to_str().unwrap()),
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, &rec_ref.url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg_ref = ServerConfig::require_from_env(&env_ref).unwrap();
    let ctx_ref = TowerContext {
        space: "sp1".into(),
        tower: case_tower,
        flights: vec![case_flight],
        caller: crate::http::HttpClient::new(
            crate::http::BaseUrl::Static(rec_ref.url.clone()),
            None,
        ),
    };
    let r_ref = ScriptedRunner::new(|_, args| match args[0] {
        "ls" => out(
            0,
            r#"{"terminals":[{"address":"t1","state":"live","status":"working"}]}"#,
        ),
        other => panic!("must not call hc {other}"),
    });
    let err = start(
        &cfg_ref,
        &ctx_ref,
        "a",
        &env_ref,
        &r_ref,
        &FakeClock::new(5_000),
        Some(&install),
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(err.message, "flight a is already running as t1");
    let ref_calls: Vec<(String, String)> = rec_ref
        .finish()
        .into_iter()
        .map(|(m, p, _)| (m, p))
        .collect();
    assert_eq!(
        ref_calls,
        vec![(
            "GET".into(),
            "/api/v1/towers/sp1/sessions?prefix=sp1%2Fa%40t1".into()
        )]
    );
    let _ = fs::remove_dir_all(&base);
}
