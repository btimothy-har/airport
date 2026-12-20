use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::launch::tests::{FakeClock, spawn_http};
use crate::run::SystemRunner;
use crate::test_env::env_of;
use std::time::{SystemTime, UNIX_EPOCH};

#[test]
fn parses_stdin_json_matching_typescript_shape() {
    let ok = parse_new_flight(r#"{"title":"T","charter":"C","extra":123}"#).unwrap();
    assert_eq!(
        (ok.id, ok.title.as_str(), ok.charter.as_str()),
        (None, "T", "C")
    );
    for bad in [
        "",
        "null",
        "[]",
        "{}",
        r#"{"title":"T"}"#,
        r#"{"title":"T","charter":"C","id":null}"#,
        r#"{"title":"T","charter":"C","repo":1}"#,
        r#"{"title":"T","charter":"C","effort":false}"#,
    ] {
        assert_eq!(
            parse_new_flight(bad).unwrap_err().message,
            NEW_USAGE,
            "bad={bad}"
        );
    }
}

#[test]
fn picks_callsigns_preferring_fresh_birds_and_detecting_exhaustion() {
    assert_eq!(bird_of("kestrel-10"), "kestrel");
    assert_eq!(bird_of("custom-name"), "custom-name");
    let taken = HashSet::from(["kestrel-10".to_string()]);
    let beside = HashSet::from(["kestrel".to_string()]);
    assert_eq!(
        pick_callsign(&taken, &beside, 0.0).as_deref(),
        Some("heron-10")
    );

    let mut all = HashSet::new();
    for b in BIRDS {
        for n in 10..=99 {
            all.insert(format!("{b}-{n}"));
        }
    }
    assert_eq!(pick_callsign(&all, &beside, 0.5), None);
    all.remove("kestrel-99");
    assert_eq!(
        pick_callsign(&all, &beside, 0.0).as_deref(),
        Some("kestrel-99")
    );
}

#[test]
fn normalizes_title_and_trims_charter_with_js_whitespace() {
    assert_eq!(normalize_title("\u{FEFF}"), "");
    assert_eq!(normalize_title("a\u{FEFF}b\u{0085}c"), "a b c");
    assert!("\u{FEFF}".trim_matches(is_js_space).is_empty());
    assert!(!"\u{0085}".trim_matches(is_js_space).is_empty());
}

#[test]
fn drops_fresh_working_copy_when_session_forget_fails() {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!("airport-new-forget-{}-{n}", std::process::id()));
    let (repo, uhome, ahome, wt_dir) = (
        base.join("repo"),
        base.join("u"),
        base.join("a"),
        base.join("wt"),
    );
    for d in [&repo, &uhome, &ahome, &wt_dir] {
        std::fs::create_dir_all(d).unwrap();
    }
    let (repo, wt_dir) = (
        std::fs::canonicalize(&repo).unwrap(),
        std::fs::canonicalize(&wt_dir).unwrap(),
    );
    let runner = SystemRunner;
    for args in [
        &["init", "-b", "main"][..],
        &["config", "user.email", "t@t"],
        &["config", "user.name", "t"],
        &["commit", "--allow-empty", "-m", "init"],
    ] {
        assert_eq!(git_in(&runner, &repo, args).code, 0);
    }
    let tok = base.join("tok");
    std::fs::write(&tok, "admin").unwrap();
    let wt_s = wt_dir.display().to_string();
    let (url, bg) = spawn_http(3, move |m, p| match (m, p) {
        ("GET", p) if p.starts_with("/api/v1/tickets") => (200, r#"{"tickets":[]}"#.into()),
        ("GET", p) if p.starts_with("/api/v1/places/resolve") => (
            200,
            serde_json::json!({"settings": {"worktree_folder": wt_s}}).to_string(),
        ),
        ("DELETE", p) if p.starts_with("/api/v1/towers/sp1/sessions?prefix=") => (
            500,
            r#"{"error":"internal","message":"forget boom"}"#.into(),
        ),
        other => panic!("unexpected {other:?}"),
    });
    let env = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        ("AIRPORT_SPACE", "sp1"),
        (SERVER_URL_ENV, &url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg = ServerConfig::require_from_env(&env).unwrap();
    let (key, main_s) = (
        repo.join(".git").display().to_string(),
        repo.display().to_string(),
    );
    let tower: Tower = serde_json::from_value(serde_json::json!({
        "id": "sp1", "place_key": key, "place_path": main_s, "repo_label": "repo",
        "controller_terminal_key": null, "taken_from": null, "reports_enabled": false,
        "created_at": 0, "label": "repo", "folder": main_s, "space_folder": main_s,
        "repo": {"key": key, "label": "repo", "main": main_s}, "controller": null
    }))
    .unwrap();
    let ctx = TowerContext {
        space: "sp1".into(),
        tower,
        flights: Vec::new(),
        caller: cfg.admin_client(&env).unwrap(),
    };
    let input = NewFlightInput {
        id: Some("kestrel-10".into()),
        title: "T".into(),
        charter: "C".into(),
        repo: None,
        effort: None,
    };
    let err = create(
        &cfg,
        &ctx,
        input,
        &env,
        &runner,
        &FakeClock::new(1_000),
        None,
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(err.message, "forget boom");
    assert_eq!(bg.join().unwrap().len(), 3);
    assert_eq!(
        std::fs::read_dir(&wt_dir).unwrap().count(),
        0,
        "fresh worktree must be removed"
    );
    let _ = std::fs::remove_dir_all(&base);
}
