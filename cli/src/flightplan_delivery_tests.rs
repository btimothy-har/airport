use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::test_env::env_of;
use crate::test_support::{FakeClock, spawn_http_with_body};
use airport_protocol::{FlightRecord, Plan, Tower};
use std::fs;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

fn sample_plan(val: serde_json::Value) -> Plan {
    serde_json::from_value(val).unwrap()
}

fn base_plan_json(
    hold: serde_json::Value,
    log: serde_json::Value,
    criteria: serde_json::Value,
) -> serde_json::Value {
    let check = serde_json::json!({
        "n": 1, "started": 900, "commits": ["abc1234"],
        "verdict": "fail", "explanation": "missing edge",
        "at": 1000, "corrections": [], "commands": [],
        "findings": [{
            "priority": "P1", "title": "empty input", "evidence": "panics",
            "answer": {"disposition": "fixed", "reason": null}
        }]
    });
    serde_json::json!({
        "id": 1,
        "omp_session_id": "omp-cur",
        "base": "main",
        "filed": 1000,
        "closed": null,
        "objectives": ["Ship \u{202E}parser\u{2066}"],
        "tickets": [99999],
        "state": "held",
        "holds": 2,
        "hold": hold,
        "ended": null,
        "steps": [
            {
                "id": "research", "kind": "research", "goal": "Map code",
                "state": "dropped", "criteria": [], "checks": [], "fails": 0, "holds_at": 2,
                "result": null, "dropped": "already mapped"
            },
            {
                "id": "build", "kind": "build", "goal": "Write parser",
                "state": "open", "criteria": criteria, "fails": 2, "holds_at": 2,
                "result": "tried", "dropped": null, "checks": [check]
            },
            {
                "id": "review", "kind": "review", "goal": "Review diff",
                "state": "planned", "criteria": [], "checks": [], "fails": 0, "holds_at": 2,
                "result": null, "dropped": null
            }
        ],
        "log": log
    })
}

#[test]
fn plan_show_omits_empty_criteria_header_scrubs_bidi_and_renders_failed_holds_and_fixed_tags() {
    // 1. Open step with no criteria omits "criteria of ...:" header; bidi chars in objective are scrubbed;
    //    dropped reason and [fixed] finding tag appear; failed-check hold before any continue shows first guidance.
    let p_first = sample_plan(base_plan_json(
        serde_json::json!({"reason": "failed", "step": "build", "text": "", "value": null, "since": 1000}),
        serde_json::json!([]),
        serde_json::json!([]),
    ));
    let out1 = plan_show_text(&p_first, 5000);
    assert!(!out1.contains("criteria of build:"), "got:\n{out1}");
    assert!(
        out1.contains("- \"Ship \u{FFFD}parser\u{FFFD}\""),
        "bidi not scrubbed:\n{out1}"
    );
    assert!(!out1.contains('\u{202E}') && !out1.contains('\u{2066}'));
    assert!(
        out1.contains("- research dropped: \"Map code\" (reason: \"already mapped\")"),
        "got:\n{out1}"
    );
    assert!(
        out1.contains("  - P1 \"empty input\": \"panics\" [fixed]"),
        "got:\n{out1}"
    );
    assert!(
        out1.contains("hold 2: step build failed 2 checks; continued 0 times"),
        "got:\n{out1}"
    );
    assert!(
        out1.contains("Continue only with words that change what the pilot does"),
        "got:\n{out1}"
    );

    // 2. Failed-check hold after 1 prior continue shows stop guidance; continued_text at 2 times says stop.
    let p_second = sample_plan(base_plan_json(
        serde_json::json!({"reason": "failed", "step": "build", "text": "", "value": null, "since": 1000}),
        serde_json::json!([
            {"seq": 1, "what": "continued", "who": "controller", "step": "build", "text": "try table", "at": 1500}
        ]),
        serde_json::json!(["tests pass"]),
    ));
    let out2 = plan_show_text(&p_second, 5000);
    assert!(
        out2.contains("criteria of build:\n- \"tests pass\""),
        "got:\n{out2}"
    );
    assert!(
        out2.contains("This step was continued 1 time and failed again: do not continue it again."),
        "got:\n{out2}"
    );

    let p_twice = sample_plan(base_plan_json(
        serde_json::Value::Null,
        serde_json::json!([
            {"seq": 1, "what": "continued", "who": "controller", "step": "build", "text": "first", "at": 1500},
            {"seq": 2, "what": "continued", "who": "controller", "step": "build", "text": "second", "at": 1800}
        ]),
        serde_json::json!(["tests pass"]),
    ));
    assert_eq!(
        continued_text(&p_twice, "build"),
        "Step build has now been continued 2 times and keeps failing: stop. Bring it to the user now with what failed on each try and what you would do; do not continue it again."
    );
}

fn make_fp_ctx(url: &str) -> TowerContext {
    let tower: Tower = serde_json::from_value(serde_json::json!({
        "id": "sp1", "place_key": "/repo", "place_path": "/repo", "repo_label": "alpha",
        "controller_terminal_key": null, "taken_from": null, "reports_enabled": false,
        "created_at": 0, "label": "alpha"
    }))
    .unwrap();
    let fl: FlightRecord = serde_json::from_value(serde_json::json!({
        "id": "owl-1", "title": "Fix", "charter": "Work",
        "repo": {"key": "/repo", "label": "alpha", "main": "/repo"},
        "effort": null, "terminal": "t9", "launched": 1000,
        "copy": {"kind": "full", "path": "/wt", "branch": "wt/1", "base": "main"}
    }))
    .unwrap();
    TowerContext {
        space: "sp1".into(),
        tower,
        flights: vec![fl],
        caller: HttpClient::new(crate::http::BaseUrl::Static(url.into()), None),
    }
}

#[test]
fn run_flightplan_isolates_current_session_rejects_blank_words_and_passes_server_refusal() {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!("airport-fp-deliv-{}-{n}", std::process::id()));
    fs::create_dir_all(&base).unwrap();
    let tok = base.join("tok");
    fs::write(&tok, "fixture-token").unwrap();
    let tok_s = tok.display().to_string();
    let home_s = base.display().to_string();
    let air_home = base.join("air-home").display().to_string();
    let clock = FakeClock::new(5000);

    // 0. Blank words on continue / refuse are rejected by run_flightplan before posting /act.
    for action in [PlanAnswerAction::Continue, PlanAnswerAction::Refuse] {
        let sess = serde_json::json!({
            "sessions": [{"key": "sp1/owl-1@t9", "terminal": "t9", "worktree": "/wt", "omp_session_id": "omp-cur"}]
        })
        .to_string();
        let plan_json = base_plan_json(
            serde_json::json!({"reason": "failed", "step": "build", "text": "", "value": null, "since": 1000}),
            serde_json::json!([]),
            serde_json::json!(["tests pass"]),
        )
        .to_string();
        let routes = Arc::new(Mutex::new(vec![(200, sess), (200, plan_json)]));
        let (url, handle) =
            spawn_http_with_body(2, move |_, _, _| routes.lock().unwrap().remove(0));
        let env = env_of(&[
            (SERVER_URL_ENV, &url),
            (TOKEN_FILE_ENV, &tok_s),
            (ADMIN_TOKEN_FILE_ENV, &tok_s),
            ("HOME", &home_s),
            ("AIRPORT_HOME", &air_home),
            ("AIRPORT_SPACE", "sp1"),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        let ctx = make_fp_ctx(&url);
        let ask = PlanAsk::Answer {
            action,
            holds: 2,
            words: "   \t  ".into(),
        };
        let err = run_flightplan(&cfg, &ctx, "owl-1", ask, &env, &clock).unwrap_err();
        assert!(
            err.message.contains("not all blank"),
            "got: {}",
            err.message
        );
        let seen = handle.join().unwrap();
        assert!(
            seen.iter().all(|(m, p)| m == "GET" && !p.contains("/act")),
            "unexpected write on blank words: {seen:?}"
        );
    }

    // 1. Current session has NO omp_session_id while an earlier session of the SAME flight has one:
    //    must refuse with "flight owl-1 has no flight plan" and NEVER look up the earlier session's plan.
    {
        let sess = serde_json::json!({
            "sessions": [
                {"key": "sp1/owl-1@t9", "terminal": "t9", "worktree": "/wt", "omp_session_id": null},
                {"key": "sp1/owl-1@t1", "terminal": "t1", "worktree": "/wt", "omp_session_id": "omp-old"}
            ]
        })
        .to_string();
        let (url, handle) = spawn_http_with_body(1, move |_, _, _| (200, sess.clone()));
        let env = env_of(&[
            (SERVER_URL_ENV, &url),
            (TOKEN_FILE_ENV, &tok_s),
            (ADMIN_TOKEN_FILE_ENV, &tok_s),
            ("HOME", &home_s),
            ("AIRPORT_HOME", &air_home),
            ("AIRPORT_SPACE", "sp1"),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        let ctx = make_fp_ctx(&url);
        let err = run_flightplan(&cfg, &ctx, "owl-1", PlanAsk::Show, &env, &clock).unwrap_err();
        assert_eq!(err.message, "flight owl-1 has no flight plan");
        let seen = handle.join().unwrap();
        assert_eq!(seen.len(), 1);
        assert!(seen[0].1.starts_with("/api/v1/towers/sp1/sessions"));
    }

    // 2. Current session has an omp_session_id, but server returns 404 not_found -> "flight owl-1 has no flight plan".
    {
        let sess = serde_json::json!({
            "sessions": [{"key": "sp1/owl-1@t9", "terminal": "t9", "worktree": "/wt", "omp_session_id": "omp-cur"}]
        })
        .to_string();
        let routes = Arc::new(Mutex::new(vec![
            (200, sess),
            (404, r#"{"error":"not_found","message":"no plan"}"#.into()),
        ]));
        let (url, handle) =
            spawn_http_with_body(2, move |_, _, _| routes.lock().unwrap().remove(0));
        let env = env_of(&[
            (SERVER_URL_ENV, &url),
            (TOKEN_FILE_ENV, &tok_s),
            (ADMIN_TOKEN_FILE_ENV, &tok_s),
            ("HOME", &home_s),
            ("AIRPORT_HOME", &air_home),
            ("AIRPORT_SPACE", "sp1"),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        let ctx = make_fp_ctx(&url);
        let err = run_flightplan(&cfg, &ctx, "owl-1", PlanAsk::Show, &env, &clock).unwrap_err();
        assert_eq!(err.message, "flight owl-1 has no flight plan");
        handle.join().unwrap();
    }

    // 3. Server 409 refusal on /act passes scrubbed refusal message through with no delivery POST.
    {
        let sess = serde_json::json!({
            "sessions": [{"key": "sp1/owl-1@t9", "terminal": "t9", "worktree": "/wt", "omp_session_id": "omp-cur"}]
        })
        .to_string();
        let plan_json = base_plan_json(
            serde_json::json!({"reason": "failed", "step": "build", "text": "", "value": null, "since": 1000}),
            serde_json::json!([]),
            serde_json::json!(["tests pass"]),
        )
        .to_string();
        let routes = Arc::new(Mutex::new(vec![
            (200, sess),
            (200, plan_json.clone()),
            (200, plan_json),
            (
                409,
                r#"{"error":"conflict","message":"hold count mismatch\u0007"}"#.into(),
            ),
        ]));
        let (url, handle) =
            spawn_http_with_body(4, move |_, _, _| routes.lock().unwrap().remove(0));
        let env = env_of(&[
            (SERVER_URL_ENV, &url),
            (TOKEN_FILE_ENV, &tok_s),
            (ADMIN_TOKEN_FILE_ENV, &tok_s),
            ("HOME", &home_s),
            ("AIRPORT_HOME", &air_home),
            ("AIRPORT_SPACE", "sp1"),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        let ctx = make_fp_ctx(&url);
        let ask = PlanAsk::Answer {
            action: PlanAnswerAction::Continue,
            holds: 1,
            words: "change approach".into(),
        };
        let err = run_flightplan(&cfg, &ctx, "owl-1", ask, &env, &clock).unwrap_err();
        assert_eq!(err.message, "hold count mismatch\u{FFFD}");
        // Zero-delivery after 409 is proven against the real server in cli/tests/flightplan-delivery.test.ts.
        let seen = handle.join().unwrap();
        assert_eq!(seen[3].0, "POST");
        assert!(seen[3].1.ends_with("/act"), "expected /act POST: {seen:?}");
    }

    let _ = fs::remove_dir_all(&base);
}
