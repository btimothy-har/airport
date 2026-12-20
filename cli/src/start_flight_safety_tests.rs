use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::launch::FLIGHT_TEMPLATE;
use crate::run::{CommandOutput, RunOptions, SystemRunner};
use crate::test_env::env_of;
use crate::test_support::{FakeClock, RecordingHttp, ScriptedRunner, spawn_http_with_body};
use airport_protocol::{FlightRecord, Tower};
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

fn out(code: i32, stdout: &str) -> CommandOutput {
    CommandOutput {
        code,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

fn init_git(repo: &Path) {
    for args in [
        &["init", "-b", "main"][..],
        &["config", "user.email", "t@t"],
        &["config", "user.name", "t"],
        &["commit", "--allow-empty", "-m", "init"],
    ] {
        let mut full = vec!["-C", repo.to_str().unwrap()];
        full.extend_from_slice(args);
        assert_eq!(
            SystemRunner.run("git", &full, RunOptions::default()).code,
            0
        );
    }
}

fn setup(tag: &str) -> (PathBuf, PathBuf, PathBuf, PathBuf, PathBuf) {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!(
        "airport-start-safety-{tag}-{}-{n}",
        std::process::id()
    ));
    for sub in [
        "repo",
        "wt",
        "u",
        "a/spaces/sp1",
        "install/prompts/templates",
    ] {
        fs::create_dir_all(base.join(sub)).unwrap();
    }
    let base = fs::canonicalize(&base).unwrap();
    fs::write(
        base.join("install").join(FLIGHT_TEMPLATE),
        "hi {{flight}}\n",
    )
    .unwrap();
    fs::write(base.join("tok"), "admin").unwrap();
    fs::write(base.join("a/spaces/sp1/controller.token"), "ctrl").unwrap();
    init_git(&base.join("repo"));
    // Make wt look like an existing git worktree so start continues in it.
    fs::write(base.join("wt/.git"), "gitdir: ../repo/.git\n").unwrap();
    (
        base.clone(),
        base.join("repo"),
        base.join("wt"),
        base.join("u"),
        base.join("a"),
    )
}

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

fn flight_of_spec(id: &str, terminal: &str, launched: i64, repo: &Path, wt: &Path) -> FlightRecord {
    let s = repo.display().to_string();
    serde_json::from_value(serde_json::json!({
        "id": id, "title": "t", "charter": "c",
        "repo": {"key": format!("{s}/.git"), "label": "repo", "main": s},
        "effort": null, "terminal": terminal, "launched": launched,
        "copy": {"kind": "full", "path": wt.display().to_string(), "branch": format!("wt/{id}"), "base": "main", "subfolder": null, "custom": null}
    }))
    .unwrap()
}

#[test]
fn start_stops_on_unendable_no_agent_live_terminal_but_continues_on_unendable_finished_terminal() {
    let (base, repo, wt, uhome, ahome) = setup("unendable");
    let tok = base.join("tok");
    let install = base.join("install");
    let tower = tower_of(&repo);
    let flight = flight_of_spec("a", "t1", 1_000, &repo, &wt);

    // Case 1: live with no agent for >= 120_000 ms, and hc kill fails -> start MUST stop, releasing nothing.
    let rec1 = RecordingHttp::start(|m, p, _| match (m, p) {
        ("GET", p) if p.contains("/sessions?prefix=sp1%2Fa%40t1") => {
            (200, r#"{"sessions":[]}"#.into())
        }
        ("GET", "/api/v1/towers") => (200, r#"{"towers":[]}"#.into()),
        _ => (200, "{}".into()),
    });
    let env1 = env_of(&[
        ("HOME", uhome.to_str().unwrap()),
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, rec1.url()),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg1 = ServerConfig::require_from_env(&env1).unwrap();
    let ctx1 = TowerContext {
        space: "sp1".into(),
        tower: tower.clone(),
        flights: vec![flight.clone()],
        caller: crate::http::HttpClient::new(
            crate::http::BaseUrl::Static(rec1.url().to_string()),
            None,
        ),
    };
    let r1 = ScriptedRunner::new(|_, args| match args[0] {
        "ls" => out(
            0,
            r#"{"terminals":[{"address":"t1","state":"live","status":null}]}"#,
        ),
        "kill" => out(1, r#"{"error":{"kind":"denied","message":"no"}}"#),
        "wait" | "rm" => out(0, "{}"),
        other => panic!("unexpected hc {other}"),
    });
    let err = start(
        &cfg1,
        &ctx1,
        "a",
        &env1,
        &r1,
        &FakeClock::new(121_000),
        Some(&install),
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(
        err.message,
        "flight a: terminal t1 could not be ended (hc kill failed: no): end it, then start again"
    );
    let calls1: Vec<String> = rec1
        .finish()
        .into_iter()
        .map(|(m, p, _)| format!("{m} {p}"))
        .collect();
    assert_eq!(
        calls1,
        vec![
            "GET /api/v1/towers/sp1/sessions?prefix=sp1%2Fa%40t1",
            "GET /api/v1/towers",
        ]
    );

    // Case 2: finished terminal whose hc kill fails -> start DOES NOT stop, releases and launches.
    let (u2, h2) = spawn_http_with_body(7, |m, p, _| match (m, p) {
        ("GET", p) if p.contains("/sessions?prefix=sp1%2Fa%40") => {
            (200, r#"{"sessions":[]}"#.into())
        }
        ("GET", "/api/v1/towers") => (200, r#"{"towers":[]}"#.into()),
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        ("GET", "/api/v1/tickets?assigned_to=t1&open=true") => (200, r#"{"tickets":[]}"#.into()),
        ("POST", "/api/v1/tokens") => (
            200,
            r#"{"token_id":"tok-id","token_file":"/tmp/tok","role":"pilot","terminal_key":"t2"}"#
                .into(),
        ),
        ("PUT", "/api/v1/towers/sp1/flights/a?expected_terminal=t1") => (200, "{}".into()),
        other => panic!("unexpected HTTP {other:?}"),
    });
    let env2 = env_of(&[
        ("HOME", uhome.to_str().unwrap()),
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, &u2),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg2 = ServerConfig::require_from_env(&env2).unwrap();
    let ctx2 = TowerContext {
        space: "sp1".into(),
        tower,
        flights: vec![flight],
        caller: crate::http::HttpClient::new(crate::http::BaseUrl::Static(u2), None),
    };
    let r2 = ScriptedRunner::new(|_, args| match args[0] {
        "ls" => out(
            0,
            r#"{"terminals":[{"address":"t1","state":"finished","status":null}]}"#,
        ),
        "kill" => out(1, r#"{"error":{"kind":"denied","message":"no"}}"#),
        "wait" | "rm" => out(0, "{}"),
        "run" => out(0, r#"{"address":"t2"}"#),
        other => panic!("unexpected hc {other}"),
    });
    let out_text = start(
        &cfg2,
        &ctx2,
        "a",
        &env2,
        &r2,
        &FakeClock::new(121_000),
        Some(&install),
        Some(&uhome),
    )
    .unwrap();
    assert_eq!(
        out_text,
        format!("started a again as t2 in {}", wt.display())
    );
    assert_eq!(h2.join().unwrap().len(), 7);
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn start_matches_exact_flight_id_and_never_ends_unlisted_prefix_terminal() {
    let (base, repo, wt, uhome, ahome) = setup("prefix");
    let tok = base.join("tok");
    let install = base.join("install");
    let tower = tower_of(&repo);
    // Flight `ab` is stored before `a`; `a`'s old terminal `t1` is NOT listed while `t10` IS listed live.
    let flight_ab = flight_of_spec("ab", "t10", 1_000, &repo, &wt);
    let flight_a = flight_of_spec("a", "t1", 1_000, &repo, &wt);

    let (url, http) = spawn_http_with_body(7, |m, p, _| match (m, p) {
        ("GET", p) if p.contains("/sessions?prefix=sp1%2Fa%40") => {
            (200, r#"{"sessions":[]}"#.into())
        }
        ("GET", "/api/v1/towers") => (200, r#"{"towers":[]}"#.into()),
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        ("GET", "/api/v1/tickets?assigned_to=t1&open=true") => (200, r#"{"tickets":[]}"#.into()),
        ("POST", "/api/v1/tokens") => (
            200,
            r#"{"token_id":"tok-id","token_file":"/tmp/tok","role":"pilot","terminal_key":"t2"}"#
                .into(),
        ),
        ("PUT", "/api/v1/towers/sp1/flights/a?expected_terminal=t1") => (200, "{}".into()),
        other => panic!("unexpected HTTP {other:?}"),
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
        flights: vec![flight_ab, flight_a],
        caller: crate::http::HttpClient::new(crate::http::BaseUrl::Static(url), None),
    };
    let runner = ScriptedRunner::new(|_, args| match args[0] {
        "ls" => out(
            0,
            r#"{"terminals":[{"address":"t10","state":"live","status":{"state":"working"}}]}"#,
        ),
        "kill" | "rm" => panic!("must not end unlisted t1 or prefix-matching t10: {args:?}"),
        "run" => out(0, r#"{"address":"t2"}"#),
        "wait" => out(0, r#"{"reason":"timeout"}"#),
        other => panic!("unexpected hc {other}"),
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
    assert_eq!(text, format!("started a again as t2 in {}", wt.display()));
    assert_eq!(http.join().unwrap().len(), 7);
    let _ = fs::remove_dir_all(&base);
}
