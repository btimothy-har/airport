use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::run::CommandOutput;
use crate::test_env::env_of;
use crate::test_support::{RecordingHttp, ScriptedRunner, spawn_http_with_body};
use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

fn out(code: i32, stdout: &str) -> CommandOutput {
    CommandOutput {
        code,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

fn make_flight(id: &str, terminal: &str, main_s: &str, wt_s: &str) -> FlightRecord {
    serde_json::from_value(serde_json::json!({
        "id": id, "title": "t", "charter": "c",
        "repo": {"key": format!("{main_s}/.git"), "label": "repo", "main": main_s},
        "effort": null, "terminal": terminal, "launched": 1000,
        "copy": {"kind": "full", "path": wt_s, "branch": format!("wt/{id}"), "base": "main", "subfolder": null, "custom": null}
    }))
    .unwrap()
}

fn setup(tag: &str) -> (PathBuf, PathBuf, PathBuf, Tower) {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!(
        "airport-close-safety-{tag}-{}-{n}",
        std::process::id()
    ));
    for sub in ["repo", "wt", "u", "a/spaces/sp1"] {
        fs::create_dir_all(base.join(sub)).unwrap();
    }
    let base = fs::canonicalize(&base).unwrap();
    fs::write(base.join("tok"), "admin").unwrap();
    fs::write(base.join("a/spaces/sp1/controller.token"), "ctrl").unwrap();
    let main_s = base.join("repo").display().to_string();
    let key = format!("{main_s}/.git");
    let tower: Tower = serde_json::from_value(serde_json::json!({
        "id": "sp1", "place_key": key, "place_path": main_s, "repo_label": "repo",
        "controller_terminal_key": null, "taken_from": null, "reports_enabled": false,
        "created_at": 0, "label": "repo", "folder": main_s, "space_folder": main_s,
        "repo": {"key": key, "label": "repo", "main": main_s}, "controller": null
    }))
    .unwrap();
    (base.clone(), base.join("u"), base.join("a"), tower)
}

#[test]
fn close_gone_ends_missing_argv_and_refuses_internal_hc_get_without_side_effects() {
    let (base, _uhome, ahome, tower) = setup("gone");
    let main_s = base.join("repo").display().to_string();
    let wt_s = base.join("wt").display().to_string();
    let flight = make_flight("kestrel-10", "t-1", &main_s, &wt_s);
    let tok = base.join("tok");
    let live_map = HashMap::from([(
        "t-1".into(),
        TerminalInfo {
            state: "live".into(),
            status: Some("idle".into()),
        },
    )]);
    let empty_held = HashSet::new();

    // 1. hc get returns internal error: raises error, calls no kill/wait/rm, makes zero HTTP requests.
    let rec = RecordingHttp::start();
    let env_none = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, &rec.url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg_none = ServerConfig::require_from_env(&env_none).unwrap();
    let r_err = ScriptedRunner::new(|_, a| match a[0] {
        "get" => out(
            1,
            r#"{"error":{"kind":"internal","message":"scripted internal"}}"#,
        ),
        other => panic!("must not call hc {other} after hc get error"),
    });
    let err = close_gone(
        &cfg_none,
        &env_none,
        &r_err,
        &tower,
        &flight,
        &live_map,
        &empty_held,
    )
    .unwrap_err();
    assert_eq!(err.message, "hc get failed: scripted internal");
    assert!(
        rec.finish().is_empty(),
        "must make zero HTTP requests after hc get error"
    );
    // 2. hc get omits argv field completely: treated as own terminal, ended with kill/wait/rm and closed.
    let (u_ok, b_ok) = spawn_http_with_body(2, move |m, p, body| match (m, p) {
        ("POST", "/api/v1/tickets/release-all") => {
            let body_s = std::str::from_utf8(body).unwrap();
            assert!(
                body_s.contains("its tower's workspace is gone: flight kestrel-10 was closed; its working copy stays at "),
                "body: {body_s}"
            );
            (200, r#"{"tickets":[]}"#.into())
        }
        ("DELETE", "/api/v1/towers/sp1/flights/kestrel-10?expected_terminal=t-1") => {
            (200, String::new())
        }
        other => panic!("unexpected HTTP {other:?}"),
    });
    let env_ok = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, &u_ok),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg_ok = ServerConfig::require_from_env(&env_ok).unwrap();
    let r_no_argv = ScriptedRunner::new(|_, a| match a[0] {
        "get" => out(0, r#"{"labels":{"flight":"kestrel-10"}}"#),
        "kill" | "wait" | "rm" => out(0, "{}"),
        other => panic!("unexpected hc {other}"),
    });
    assert_eq!(
        close_gone(
            &cfg_ok,
            &env_ok,
            &r_no_argv,
            &tower,
            &flight,
            &live_map,
            &empty_held,
        )
        .unwrap(),
        CloseGoneOutcome::Closed
    );
    let calls: Vec<Vec<String>> = r_no_argv.0.lock().unwrap().clone();
    assert_eq!(
        calls,
        vec![
            vec!["hc", "get", "t-1", "--json"],
            vec!["hc", "kill", "--json", "t-1"],
            vec!["hc", "wait", "t-1", "--timeout", "5", "--json"],
            vec!["hc", "rm", "--json", "t-1"],
        ]
    );
    assert_eq!(b_ok.join().unwrap().len(), 2);
    let _ = fs::remove_dir_all(&base);
}
