use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::test_support::{FakeClock, ScriptedRunner, spawn_http};
use airport_machine::env_of;
use airport_machine::run::{CommandOutput, RunOptions};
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

    // 1b. Failed token revoke (500) stops before release-all and DELETE /flights, leaving token-id file.
    let tid_path = ahome.join("spaces/sp1/flight-kestrel-10.token-id");
    fs::write(&tid_path, "tok-fail\n").unwrap();
    let (u_rev, b_rev) = spawn_http(1, |m, p| match (m, p) {
        ("DELETE", "/api/v1/tokens/tok-fail") => (
            500,
            r#"{"error":"internal","message":"revoke boom"}"#.into(),
        ),
        other => panic!("unexpected {other:?}"),
    });
    let env_rev = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        ("AIRPORT_SPACE", "sp1"),
        (SERVER_URL_ENV, &u_rev),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg_rev = ServerConfig::require_from_env(&env_rev).unwrap();
    let ctx_rev = TowerContext {
        space: "sp1".into(),
        tower: tower.clone(),
        flights: vec![flight.clone()],
        caller: cfg_rev.admin_client(&env_rev).unwrap(),
    };
    let r_rev = ScriptedRunner::new(|_, a| match a[0] {
        "kill" | "wait" | "rm" => out(0, "{}"),
        other => panic!("unexpected {other}"),
    });
    let e_rev = close(
        &cfg_rev,
        &ctx_rev,
        "kestrel-10",
        &env_rev,
        &r_rev,
        &FakeClock::new(1_000),
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(e_rev.message, "revoke boom");
    assert_eq!(b_rev.join().unwrap().len(), 1);
    assert!(
        tid_path.exists(),
        "token-id file must remain when revoke fails"
    );

    // 2. DELETE /flights/{id} 409 on a real linked worktree revokes token, maps conflict, and leaves worktree + no patch.
    let repo_dir = base.join("repo");
    let wt_dir = base.join("wt");
    fs::remove_dir_all(&wt_dir).unwrap();
    for args in [
        &["init", "-b", "main"][..],
        &["config", "user.email", "t@t"],
        &["config", "user.name", "t"],
        &["commit", "--allow-empty", "-m", "init"],
        &["worktree", "add", "-b", "wt/1", wt_dir.to_str().unwrap()],
    ] {
        let mut full = vec!["-C", repo_dir.to_str().unwrap()];
        full.extend_from_slice(args);
        assert_eq!(
            airport_machine::run::SystemRunner
                .run("git", &full, RunOptions::default())
                .code,
            0
        );
    }
    fs::write(wt_dir.join("dirty.txt"), "keep me\n").unwrap();
    fs::write(&tid_path, "tok-close\n").unwrap();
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
        tower: tower.clone(),
        flights: vec![flight.clone()],
        caller: cfg2.admin_client(&env2).unwrap(),
    };
    let r2 = ScriptedRunner::new(|_, a| match a[0] {
        "kill" | "wait" | "rm" => out(0, "{}"),
        other => panic!("unexpected hc {other}"),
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
    assert_eq!(
        fs::read_to_string(wt_dir.join("dirty.txt")).unwrap(),
        "keep me\n"
    );
    assert!(
        !uhome.join(".airport/wt").exists(),
        "no patch written on 409"
    );

    // 3. A record with a custom-copy mark is left untouched with explicit server-mode message.
    let mut custom_flight = flight;
    custom_flight.copy.custom = Some("20260101-custom".into());
    let (u3, b3) = spawn_http(5, |m, p| match (m, p) {
        ("GET", p) if p.starts_with("/api/v1/towers/sp1/sessions?prefix=") => {
            (200, r#"{"sessions":[]}"#.into())
        }
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        ("DELETE", p) if p.contains("expected_terminal=t-1") => (200, String::new()),
        ("GET", p) if p.starts_with("/api/v1/tickets?assigned_to=") => {
            (200, r#"{"tickets":[]}"#.into())
        }
        other => panic!("unexpected {other:?}"),
    });
    let env3 = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        ("AIRPORT_SPACE", "sp1"),
        (SERVER_URL_ENV, &u3),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg3 = ServerConfig::require_from_env(&env3).unwrap();
    let ctx3 = TowerContext {
        space: "sp1".into(),
        tower,
        flights: vec![custom_flight],
        caller: cfg3.admin_client(&env3).unwrap(),
    };
    let r3 = ScriptedRunner::new(|_, a| match a[0] {
        "kill" | "wait" | "rm" => out(0, "{}"),
        other => panic!("unexpected {other}"),
    });
    let msg3 = close(
        &cfg3,
        &ctx3,
        "kestrel-10",
        &env3,
        &r3,
        &FakeClock::new(1_000),
        Some(&uhome),
    )
    .unwrap();
    assert!(msg3.contains("its place has no clean command"));
    assert!(
        wt_dir.join("dirty.txt").exists(),
        "custom copy must not be removed by git"
    );
    assert_eq!(b3.join().unwrap().len(), 5);
    let _ = fs::remove_dir_all(&base);
}
