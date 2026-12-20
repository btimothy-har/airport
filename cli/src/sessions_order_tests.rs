use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::test_env::env_of;
use crate::test_support::spawn_http_with_body;
use std::fs;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

#[test]
fn run_sessions_without_omp_folder_keeps_gathering_order_and_filters_other_folders() {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!("airport-sess-ord-{}-{n}", std::process::id()));
    let repo = base.join("repo");
    fs::create_dir_all(&repo).unwrap();
    let tok = base.join("tok");
    fs::write(&tok, "fixture-token").unwrap();
    let base = fs::canonicalize(&base).unwrap();
    let repo_s = base.join("repo").display().to_string();
    let tok_s = base.join("tok").display().to_string();
    let missing_omp = base.join("no-such-omp-dir");
    assert!(!missing_omp.exists());

    // session_files on a missing folder returns an empty map cleanly.
    assert!(session_files(&missing_omp.join("sessions"), &["omp-a"]).is_empty());

    let tower: Tower = serde_json::from_value(serde_json::json!({
        "id": "sp1", "place_key": repo_s, "place_path": repo_s, "repo_label": "alpha",
        "controller_terminal_key": null, "taken_from": null, "reports_enabled": false,
        "created_at": 0, "label": "alpha"
    }))
    .unwrap();
    let towers_json = serde_json::json!({
        "towers": [
            tower,
            {
                "id": "sp-other", "place_key": "/elsewhere", "place_path": "/elsewhere",
                "repo_label": "other", "controller_terminal_key": null, "taken_from": null,
                "reports_enabled": false, "created_at": 0, "label": "other"
            }
        ]
    })
    .to_string();
    let flights_json = serde_json::json!({
        "flights": [{
            "id": "newer", "title": "Listed newer", "charter": "Work",
            "repo": {"key": repo_s, "label": "alpha", "main": repo_s},
            "effort": null, "terminal": "t3", "launched": 5000,
            "copy": {"kind": "full", "path": repo_s, "branch": "wt/newer", "base": "main"}
        }]
    })
    .to_string();
    // Without an omp sessions folder, every entry has no file timestamp, so ties preserve
    // gathering order (tie-a, tie-b, newer) while towers of other folders are filtered out.
    let sessions_json = serde_json::json!({
        "sessions": [
            {"key": "sp1/tie-a@t1", "terminal": "t1", "worktree": null, "omp_session_id": "omp-a"},
            {"key": "sp1/tie-b@t2", "terminal": "t2", "worktree": null, "omp_session_id": "omp-b"},
            {"key": "sp1/newer@t3", "terminal": "t3", "worktree": null, "omp_session_id": "omp-c"}
        ]
    })
    .to_string();
    let tickets_json = serde_json::json!({"tickets": []}).to_string();

    let routes = Arc::new(Mutex::new(vec![
        (200, towers_json),
        (200, flights_json),
        (200, sessions_json),
        (200, tickets_json),
    ]));
    let (url, handle) = spawn_http_with_body(4, move |_, _, _| routes.lock().unwrap().remove(0));
    let env = env_of(&[
        ("HOME", &base.display().to_string()),
        (SERVER_URL_ENV, &url),
        (TOKEN_FILE_ENV, &tok_s),
        (ADMIN_TOKEN_FILE_ENV, &tok_s),
        ("AIRPORT_SPACE", "sp1"),
        ("AIRPORT_HOME", &base.join("air-home").display().to_string()),
        ("PI_CODING_AGENT_DIR", &missing_omp.display().to_string()),
    ]);
    let cfg = ServerConfig::require_from_env(&env).unwrap();
    let ctx = TowerContext {
        space: "sp1".into(),
        tower,
        flights: vec![],
        caller: crate::http::HttpClient::new(crate::http::BaseUrl::Static(url), None),
    };

    let output = run_sessions(&cfg, &ctx, None, 20, &env, Some(&base)).unwrap();
    let seen = handle.join().unwrap();
    assert!(
        seen.iter().all(|(m, _)| m == "GET"),
        "sessions must be read-only (GET only), saw: {seen:?}"
    );

    let pos_tie_a = output.find("tie-a").expect("tie-a listed");
    let pos_tie_b = output.find("tie-b").expect("tie-b listed");
    let pos_newer = output.find("newer").expect("newer listed");
    assert!(
        pos_tie_a < pos_tie_b && pos_tie_b < pos_newer,
        "gathering order must be preserved when omp folder is absent:\n{output}"
    );
    assert!(
        !output.contains("sp-other"),
        "other folder leaked:\n{output}"
    );

    let _ = fs::remove_dir_all(&base);
}
