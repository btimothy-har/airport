use super::*;

#[test]
fn plan_document_decode_errors_name_path_field_or_position_without_echoing_values() {
    let valid = sample_plan_doc(4, "sess-4", "complete", 2);
    let mut missing_goal: Value = serde_json::from_str(&valid).unwrap();
    missing_goal["steps"][0]
        .as_object_mut()
        .unwrap()
        .remove("goal");
    for (name, doc, must, forbid) in [
        (
            "plan syntax",
            r#"{"id": 4, "bad": SECRET_PLAN_JSON}"#.into(),
            &["flight plan 4", "line 1", "column"][..],
            &["SECRET_PLAN_JSON"][..],
        ),
        (
            "plan bad enum",
            valid.replace(r#""kind":"build""#, r#""kind":"SECRET_KIND_VAL""#),
            &["flight plan 4", "steps[0].kind"][..],
            &["SECRET_KIND_VAL"][..],
        ),
        (
            "plan bad check n",
            valid.replace(r#""n":1"#, r#""n":"SECRET_CHECK_N""#),
            &["flight plan 4", "steps[0].checks[0].n"][..],
            &["SECRET_CHECK_N"][..],
        ),
        (
            "plan missing goal",
            missing_goal.to_string(),
            &["flight plan 4", "steps[0].goal"][..],
            &[][..],
        ),
    ] {
        let legacy = legacy_db();
        insert_plan(&legacy, 4, "sess-4", "complete", 2, &doc);
        verify_decode_error(
            name,
            copy_scan(&target_db(), &legacy, &scratch_db(), TowerScan::default()).expect_err(name),
            must,
            forbid,
        );
    }
}

#[test]
fn copies_terminal_plans_transforms_json_and_preserves_sequence_past_open_plans() {
    let legacy = legacy_db();
    let doc8 = sample_plan_doc(8, "sess-8", "active", 0);
    for (id, sess, state, holds) in [
        (4, "sess-4", "complete", 1),
        (6, "old-omp", "ended", 2),
        (7, "sess-7", "held", 1),
        (8, "sess-8", "active", 0),
    ] {
        insert_sample_plan(&legacy, id, sess, state, holds);
    }
    let scratch = scratch_db();
    let target = target_db();
    copy_scan(&target, &legacy, &scratch, TowerScan::default()).unwrap();

    let rows = query_json_rows(
        &target,
        "SELECT json_array(id, omp_session_id, tower_id, flight_id, terminal_key, state, holds) \
         FROM flight_plans ORDER BY id",
    );
    assert_eq!(
        rows,
        vec![
            json!([4, "sess-4", null, null, null, "complete", 1]),
            json!([6, "old-omp", null, null, null, "ended", 2]),
        ]
    );
    let doc4: String = target
        .query_row("SELECT doc FROM flight_plans WHERE id = 4", [], |r| {
            r.get(0)
        })
        .unwrap();
    let doc6: String = target
        .query_row("SELECT doc FROM flight_plans WHERE id = 6", [], |r| {
            r.get(0)
        })
        .unwrap();

    let raw4: Value = serde_json::from_str(&doc4).unwrap();
    assert_eq!(raw4["omp_session_id"], "sess-4");
    assert!(raw4.get("session").is_none());
    assert_eq!(raw4["archivalNote"], "keep-top");
    assert_eq!(raw4["steps"][0]["holds_at"], 2);
    assert!(raw4["steps"][0].get("holdsAt").is_none());
    assert!(raw4["steps"][0].get("base_commit_at_start").is_none());
    assert_eq!(raw4["steps"][0]["archivalStep"], 42);
    assert_eq!(raw4["steps"][0]["checks"][0]["commands"], json!([]));
    assert_eq!(raw4["steps"][0]["checks"][0]["archivalCheck"], true);

    let typed4: Plan = serde_json::from_str(&doc4).unwrap();
    assert_eq!(
        (typed4.id, typed4.omp_session_id.as_str(), typed4.state),
        (4, "sess-4", PlanState::Complete)
    );
    assert_eq!((typed4.holds, typed4.steps[0].holds_at), (1, 2));
    assert!(typed4.steps[0].base_commit_at_start.is_none());
    assert!(typed4.steps[0].checks[0].commands.is_empty());

    let typed6: Plan = serde_json::from_str(&doc6).unwrap();
    assert_eq!(typed6.ended.as_ref().unwrap().reason, "stopped");
    let next_sql = "INSERT INTO flight_plans (omp_session_id, state, holds, doc) VALUES ('new-sess', 'active', 0, '{}') RETURNING id";
    assert_eq!(scalar_i64(&target, next_sql), 9);

    let open_only = legacy_db();
    insert_plan(&open_only, 8, "sess-8", "active", 0, &doc8);
    let target2 = target_db();
    copy_scan(&target2, &open_only, &scratch, TowerScan::default()).unwrap();
    assert_eq!(scalar_i64(&target2, "SELECT COUNT(*) FROM flight_plans"), 0);
    assert_eq!(scalar_i64(&target2, next_sql), 9);
}

#[test]
fn recovers_plan_tower_owner_only_when_authoritative_sessions_agree() {
    let tmp = TempDir::new("plan-owners");
    write_tower(tmp.path(), "west", tower_doc("west", "West"));
    write_tower(tmp.path(), "east", tower_doc("east", "East"));
    let parsed = towers(tmp.path()).unwrap();

    let legacy = legacy_db();
    legacy
        .execute_batch(
            "INSERT INTO sessions (key, terminal, worktree, omp) VALUES
             ('west/kestrel-10@t1', 't1', '/wt/1', 'omp-single'),
             ('west/kestrel-10@t2', 't2', '/wt/2', 'omp-same-tower'),
             ('west/heron-11@t3', 't3', '/wt/3', 'omp-same-tower'),
             ('west/kestrel-10@t4', 't4', '/wt/4', 'omp-conflict-two-towers'),
             ('east/kestrel-10@t5', 't5', '/wt/5', 'omp-conflict-two-towers'),
             ('west/kestrel-10@t6', 't6', '/wt/6', 'omp-conflict-with-gone'),
             ('gone/kestrel-10@t7', 't7', '/wt/7', 'omp-conflict-with-gone'),
             ('gone/kestrel-10@t8', 't8', '/wt/8', 'omp-gone-first'),
             ('west/kestrel-10@t9', 't9', '/wt/9', 'omp-gone-first'),
             ('gone/kestrel-10@t10', 't10', '/wt/10', 'omp-gone-only'),
             ('malformed-no-slash', 't11', '/wt/11', 'omp-malformed');",
        )
        .unwrap();
    let plans = [
        (1, "omp-single", Some("west")),
        (2, "omp-same-tower", Some("west")),
        (3, "omp-conflict-two-towers", None),
        (4, "omp-conflict-with-gone", None),
        (5, "omp-gone-first", None),
        (6, "omp-gone-only", None),
        (7, "omp-malformed", None),
        (8, "omp-missing-west-in-text", None),
    ];
    for (id, sess, _) in plans {
        insert_sample_plan(&legacy, id, sess, "complete", 0);
    }

    let target = target_db();
    let summary = copy_scan(&target, &legacy, &scratch_db(), parsed).unwrap();
    let rows = query_json_rows(
        &target,
        "SELECT json_array(id, omp_session_id, tower_id, flight_id, terminal_key) \
         FROM flight_plans ORDER BY id",
    );
    let expected_rows: Vec<Value> = plans
        .iter()
        .map(|(id, sess, owner)| json!([id, sess, owner, null, null]))
        .collect();
    assert_eq!(rows, expected_rows);
    let expected_unowned: Vec<UnownedPlan> = plans
        .iter()
        .filter(|(_, _, owner)| owner.is_none())
        .map(|(id, sess, _)| UnownedPlan {
            id: *id,
            omp_session_id: (*sess).into(),
        })
        .collect();
    assert_eq!(summary.unowned_plans, expected_unowned);
}

#[test]
fn returns_complete_typed_import_and_loss_summary_without_leaking_values() {
    let tmp = TempDir::new("full-summary");
    let mut west = west_repo_doc("West", true);
    west["legacyExtra"] = json!("SECRET_ROOT_VALUE");
    west["repo"]["repoExtra"] = json!("SECRET_REPO_VALUE");
    west["controller"]["inboxPane"] = json!("SECRET_PANE_VALUE");
    west["flights"] = json!([{"id": "kestrel-10"}, {"id": "heron-11"}]);
    write_tower(tmp.path(), "west", west);
    write_tower(tmp.path(), "east", tower_doc("east", "East"));
    let parsed = towers(tmp.path()).unwrap();

    let legacy = legacy_db();
    legacy
        .execute_batch(
            "INSERT INTO controllers (space, watch, logCursor, messageCursor) VALUES
             ('east', 30, NULL, NULL),
             ('west', 100000, 12, 3),
             ('gone-watch', 45, 7, NULL),
             ('gone-cursor', NULL, NULL, 9);
             INSERT INTO sessions (key, terminal, worktree, omp) VALUES
             ('west/kestrel-10@t1', 't1', '/wt/1', 'sess-owned');",
        )
        .unwrap();
    for (id, sess, state, holds) in [
        (1, "sess-owned", "complete", 0),
        (2, "sess-unowned", "ended", 1),
        (3, "sess-held", "held", 2),
        (4, "sess-active", "active", 0),
    ] {
        insert_sample_plan(&legacy, id, sess, state, holds);
    }
    let scratch = scratch_db();
    scratch
        .execute_batch(
            "INSERT INTO entries (id, space, text, at, standingRule) VALUES (1, 'west', 'note', 100, 0);",
        )
        .unwrap();

    let summary = copy_scan(&target_db(), &legacy, &scratch, parsed).unwrap();
    assert_eq!(
        summary,
        ImportSummary {
            imported: ImportedCounts {
                towers: 2,
                watches: 2,
                scratchpad_entries: 1,
                plans: 2
            },
            skipped_plans: vec![
                SkippedPlan {
                    id: 3,
                    omp_session_id: "sess-held".into(),
                    state: PlanState::Held
                },
                SkippedPlan {
                    id: 4,
                    omp_session_id: "sess-active".into(),
                    state: PlanState::Active
                },
            ],
            towers_with_flights: vec![DroppedTowerFlights {
                tower_id: "west".into(),
                count: 2
            }],
            dropped_cursors: vec![
                DroppedCursor {
                    tower_id: "gone-cursor".into(),
                    log_cursor: None,
                    message_cursor: Some(9)
                },
                DroppedCursor {
                    tower_id: "gone-watch".into(),
                    log_cursor: Some(7),
                    message_cursor: None
                },
                DroppedCursor {
                    tower_id: "west".into(),
                    log_cursor: Some(12),
                    message_cursor: Some(3)
                },
            ],
            dropped_unknown_keys: vec![DroppedUnknownKeys {
                source: "spaces/west/store.json".into(),
                keys: vec![
                    "controller.inboxPane".into(),
                    "legacyExtra".into(),
                    "repo.repoExtra".into()
                ],
            }],
            adjusted_watches: vec![AdjustedWatch {
                tower_id: "west".into(),
                from_seconds: 100_000,
                to_seconds: 86_400
            }],
            skipped_watches: vec![SkippedWatch {
                tower_id: "gone-watch".into(),
                watch_seconds: 45
            }],
            unowned_plans: vec![UnownedPlan {
                id: 2,
                omp_session_id: "sess-unowned".into()
            }],
            malformed_watches: vec![],
            skipped_tower_directories: vec![],
        }
    );
    let rendered = serde_json::to_string(&summary).unwrap();
    for secret in [
        "SECRET_ROOT_VALUE",
        "SECRET_REPO_VALUE",
        "SECRET_PANE_VALUE",
    ] {
        assert!(!rendered.contains(secret), "summary leaked {secret}");
    }
}

#[test]
fn refuses_invalid_plans_unknown_states_mismatches_and_unsafe_ids() {
    let scratch = scratch_db();
    let check = |name: &str, id: i64, state: &str, holds: i64, doc: &str, expected: &str| {
        let legacy = legacy_db();
        insert_plan(&legacy, id, &format!("sess-{id}"), state, holds, doc);
        let err = copy_scan(&target_db(), &legacy, &scratch, TowerScan::default()).expect_err(name);
        assert!(err.contains(expected), "case '{name}': got '{err}'");
        assert!(
            !err.contains(&MAX_IMPORT_ID.to_string()),
            "case '{name}': got '{err}'"
        );
    };
    let doc_err = |name: &str, doc: &str, exp: &str| check(name, 4, "complete", 2, doc, exp);
    let row_err = |name: &str, id: i64, state: &str, holds: i64, exp: &str| {
        let doc = sample_plan_doc(id, &format!("sess-{id}"), state, holds);
        check(name, id, state, holds, &doc, exp);
    };

    let d = sample_plan_doc;
    let valid = d(4, "sess-4", "complete", 2);
    let bad_kind = valid.replace(r#""kind":"build""#, r#""kind":"deploy""#);
    let dup_sess = valid.replace(
        r#""session":"sess-4""#,
        r#""session":"sess-4","omp_session_id":"sess-4""#,
    );
    let dup_holds = valid.replace(r#""holdsAt":2"#, r#""holdsAt":2,"holds_at":2"#);

    check("unknown state", 4, "cancelled", 2, &valid, "unknown state");
    doc_err(
        "holds mismatch",
        &d(4, "sess-4", "complete", 3),
        "holds mismatch",
    );
    doc_err("id mismatch", &d(5, "sess-4", "complete", 2), "id mismatch");
    doc_err(
        "session mismatch",
        &d(4, "other", "complete", 2),
        "session mismatch",
    );
    doc_err(
        "state mismatch",
        &d(4, "sess-4", "ended", 2),
        "state mismatch",
    );
    doc_err("invalid json", "{bad", "valid JSON");
    doc_err("invalid step kind", &bad_kind, "schema validation");
    doc_err("both session keys", &dup_sess, "omp_session_id");
    doc_err("both holdsAt keys", &dup_holds, "holds_at");
    row_err("negative holds", 4, "complete", -1, "negative holds");
    row_err("id 0", 0, "complete", 0, "headroom");
    row_err("terminal id max", MAX_IMPORT_ID, "complete", 0, "headroom");
    row_err("active id max", MAX_IMPORT_ID, "active", 0, "headroom");
    let legacy = legacy_db();
    let seq_sql = "INSERT INTO sqlite_sequence (name, seq) VALUES ('flight_plans', ?1)";
    legacy.execute(seq_sql, params![MAX_IMPORT_ID]).unwrap();
    let err =
        copy_scan(&target_db(), &legacy, &scratch, TowerScan::default()).expect_err("sequence max");
    verify_decode_error(
        "sequence max",
        err,
        &["sqlite_sequence for flight_plans", "headroom"],
        &[&MAX_IMPORT_ID.to_string()],
    );
}

#[test]
fn row_decode_errors_name_the_position_or_valid_id_without_echoing_the_value() {
    for (case, sql, expected) in [
        (
            "session",
            "INSERT INTO sessions (key, terminal, omp) VALUES
          ('west/x', 'ok', CAST('PRIVATE_OMP' AS BLOB)), ('east/x', 'ok', 'omp'), ('a/x', 'ok', NULL);",
            "invalid legacy record: session row 2 (omp IS NOT NULL) has invalid omp",
        ),
        (
            "plan id",
            "ALTER TABLE flight_plans RENAME TO old_plans;
          CREATE TABLE flight_plans AS SELECT 'PRIVATE_ID' AS id, 'sess' AS session,
          'complete' AS state, 0 AS holds, '{}' AS doc;",
            "invalid legacy record: flight plan row 1 has invalid id",
        ),
        (
            "plan field",
            "INSERT INTO flight_plans (id, session, state, holds, doc)
          VALUES (7, 'omp', 'complete', 'PRIVATE_HOLDS', '{}');",
            "invalid legacy record: flight plan 7 has invalid holds",
        ),
    ] {
        let legacy = legacy_db();
        legacy.execute_batch(sql).unwrap();

        let err = copy_scan(&target_db(), &legacy, &scratch_db(), TowerScan::default()).unwrap_err();

        assert_eq!(err, expected, "{case}");
    }
}
