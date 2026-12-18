use super::*;

#[test]
fn copies_towers_and_watch_settings_without_synthetic_identity() {
    let tmp = TempDir::new("copy-towers");
    write_tower(tmp.path(), "west", west_repo_doc("West", false));
    write_tower(tmp.path(), "east", tower_doc("east", "East"));
    let parsed = towers(tmp.path()).unwrap();

    let legacy = legacy_db();
    legacy
        .execute_batch(
            "INSERT INTO controllers (space, watch, logCursor, messageCursor) VALUES
             ('east', 0, 12, 3), ('west', NULL, 99, 4), ('gone-cursor-only', NULL, 55, 8);",
        )
        .unwrap();
    let target = target_db();
    copy_scan(&target, &legacy, &scratch_db(), parsed).unwrap();

    let load = |id: &str| {
        let sql = format!("SELECT {TOWER_COLS} FROM towers WHERE id = ?1");
        target.query_row(&sql, [id], row_to_tower).unwrap()
    };
    let west = load("west");
    assert_eq!(west.place_key, "/sample/main");
    assert_eq!(west.place_path, "/sample/main");
    assert_eq!(west.repo_label.as_deref(), Some("West"));
    assert_eq!(west.controller_terminal_key.as_deref(), Some("seat1"));
    assert_eq!(west.created_at, 70);
    assert_eq!(west.label.as_deref(), Some("West"));
    assert_eq!(west.folder.as_deref(), Some("/sample/west"));
    assert_eq!(west.space_folder.as_deref(), Some("/sample/space-west"));
    assert_eq!(west.repo.as_ref().unwrap().key, "repo-west");
    assert_eq!(west.controller.as_ref().unwrap().tab, "tab1");

    let east = load("east");
    assert_eq!(east.place_key, "/sample/east");
    assert_eq!(east.place_path, "/sample/east");
    assert_eq!(east.repo_label.as_deref(), Some("East"));
    assert_eq!(east.created_at, 0);
    assert!(east.controller.is_none());

    let east_watch = "SELECT watch_seconds FROM controller_state WHERE tower_id = 'east'";
    let west_watch = "SELECT COUNT(*) FROM controller_state WHERE tower_id = 'west'";
    assert_eq!(scalar_i64(&target, east_watch), 0);
    assert_eq!(scalar_i64(&target, west_watch), 0);
    for table in [
        "tokens",
        "events",
        "flights",
        "sessions",
        "flight_conditions",
    ] {
        let sql = format!("SELECT COUNT(*) FROM {table}");
        assert_eq!(
            scalar_i64(&target, &sql),
            0,
            "table {table} must stay empty"
        );
    }
}

#[test]
fn clamps_watches_above_max_and_reports_orphan_watches() {
    let tmp = TempDir::new("watch-rules");
    write_tower(tmp.path(), "east", tower_doc("east", "East"));
    write_tower(tmp.path(), "west", tower_doc("west", "West"));
    let parsed = towers(tmp.path()).unwrap();

    let legacy = legacy_db();
    legacy
        .execute_batch(
            "INSERT INTO controllers (space, watch, logCursor, messageCursor) VALUES
             ('east', 86400, NULL, NULL),
             ('west', 90000, NULL, NULL),
             ('missing', 30, 5, NULL),
             ('missing-big', 999999, NULL, NULL);",
        )
        .unwrap();
    let target = target_db();
    let summary = copy_scan(&target, &legacy, &scratch_db(), parsed).unwrap();
    let watches = query_json_rows(
        &target,
        "SELECT json_array(tower_id, watch_seconds) FROM controller_state ORDER BY tower_id",
    );
    assert_eq!(
        watches,
        vec![json!(["east", 86_400]), json!(["west", 86_400])]
    );
    assert_eq!(summary.imported.watches, 2);
    assert_eq!(
        summary.adjusted_watches,
        vec![AdjustedWatch {
            tower_id: "west".into(),
            from_seconds: 90_000,
            to_seconds: 86_400,
        }]
    );
    assert_eq!(
        summary.skipped_watches,
        vec![
            SkippedWatch {
                tower_id: "missing".into(),
                watch_seconds: 30,
            },
            SkippedWatch {
                tower_id: "missing-big".into(),
                watch_seconds: 999_999,
            },
        ]
    );
}

#[test]
fn skips_malformed_watches_by_sorted_row_without_decoding_their_cursors() {
    let tmp = TempDir::new("malformed-watch");
    write_tower(tmp.path(), "east", tower_doc("east", "East"));
    write_tower(tmp.path(), "ok-null", tower_doc("ok-null", "Unset"));
    write_tower(tmp.path(), "west", tower_doc("west", "West"));
    let legacy = legacy_db();
    legacy
        .execute_batch(
            "INSERT INTO controllers (space, watch, logCursor) VALUES
         ('west', 42, NULL), ('east', -1234, NULL),
         ('ok-null', NULL, 12), ('bad-text', 'PRIVATE_WATCH', NULL),
         ('bad-real', 3.5, NULL), (NULL, NULL, 'PRIVATE_CURSOR'),
         (CAST(X'FF' AS TEXT), 60, 'PRIVATE_CURSOR'),
         (CAST('PRIVATE_SPACE' AS BLOB), 50, 'PRIVATE_CURSOR');",
        )
        .unwrap();
    let target = target_db();

    let summary = copy_scan(&target, &legacy, &scratch_db(), towers(tmp.path()).unwrap()).unwrap();

    assert_eq!(
        serde_json::to_value(&summary.malformed_watches).unwrap(),
        json!([
            {"row_position": 1, "reason": "invalid_space"},
            {"row_position": 2, "reason": "invalid_watch"},
            {"row_position": 3, "reason": "invalid_watch"},
            {"row_position": 4, "reason": "negative_watch"},
            {"row_position": 7, "reason": "invalid_space"},
            {"row_position": 8, "reason": "invalid_space"}
        ]),
    );
    assert_eq!(summary.imported.watches, 1);
    assert!(summary.skipped_watches.is_empty());
    assert_eq!(
        summary.dropped_cursors,
        vec![DroppedCursor {
            tower_id: "ok-null".into(),
            log_cursor: Some(12),
            message_cursor: None,
        }]
    );
    assert_eq!(
        query_json_rows(
            &target,
            "SELECT json_array(tower_id, watch_seconds) FROM controller_state"
        ),
        vec![json!(["west", 42])]
    );
}

#[test]
fn controller_cursor_decode_error_names_the_row_without_echoing_the_value() {
    let legacy = legacy_db();
    legacy
        .execute_batch(
            "INSERT INTO controllers (space, watch, messageCursor) VALUES
         ('west', 42, 'PRIVATE_CURSOR'), ('east', NULL, NULL);",
        )
        .unwrap();

    let err = copy_scan(&target_db(), &legacy, &scratch_db(), TowerScan::default()).unwrap_err();

    assert_eq!(
        err,
        "invalid legacy record: controllers row 2 has invalid messageCursor"
    );
}

#[test]
fn source_sql_failures_report_codes_without_raw_sqlite_text() {
    let legacy = legacy_db();
    legacy
        .execute_batch(
            "DROP TABLE controllers;
             CREATE VIEW controllers AS SELECT * FROM PRIVATE_MISSING_TABLE;",
        )
        .unwrap();

    let err = copy_scan(&target_db(), &legacy, &scratch_db(), TowerScan::default()).unwrap_err();

    verify_decode_error(
        "unreadable controllers",
        err,
        &["SQL failure reading controllers: Some("],
        &["PRIVATE_MISSING_TABLE", "no such table"],
    );
}

#[test]
fn copies_scratchpad_rows_orphaned_owner_and_sequence_high_water() {
    let legacy = legacy_db();
    let scratch = scratch_db();
    scratch
        .execute_batch(
            "INSERT INTO entries (id, space, text, at, standingRule, struck, reason, evidence) VALUES
             (2, 'west', 'standing note', 100, 1, NULL, NULL, 'source'),
             (7, 'gone-tower', 'old note', 200, 0, 300, 'obsolete', NULL);
             UPDATE sqlite_sequence SET seq = 9 WHERE name = 'entries';",
        )
        .unwrap();
    let target = target_db();
    copy_scan(&target, &legacy, &scratch, TowerScan::default()).unwrap();

    let rows = query_json_rows(
        &target,
        "SELECT json_array(id, tower_id, text, at, standing_rule, struck_at, reason, evidence) \
         FROM scratchpad_entries ORDER BY id",
    );
    assert_eq!(
        rows,
        vec![
            json!([2, "west", "standing note", 100, 1, null, null, "source"]),
            json!([7, "gone-tower", "old note", 200, 0, 300, "obsolete", null]),
        ]
    );
    assert_eq!(scalar_i64(&target, "SELECT COUNT(*) FROM towers"), 0);
    let next_sql = "INSERT INTO scratchpad_entries (tower_id, text, at, standing_rule) VALUES ('west', 'native', 400, 0) RETURNING id";
    assert_eq!(scalar_i64(&target, next_sql), 10);

    let empty = scratch_db();
    empty
        .execute_batch("INSERT INTO sqlite_sequence (name, seq) VALUES ('entries', 5);")
        .unwrap();
    let target2 = target_db();
    copy_scan(&target2, &legacy, &empty, TowerScan::default()).unwrap();
    assert_eq!(scalar_i64(&target2, next_sql), 6);
}

#[test]
fn refuses_invalid_scratchpad_flags_ids_and_sequences() {
    let legacy = legacy_db();
    let check = |name: &str, sql: &str, expected: &[&str], forbid: &[&str]| {
        let scratch = scratch_db();
        scratch.execute_batch(sql).unwrap();
        let err = copy_scan(&target_db(), &legacy, &scratch, TowerScan::default()).expect_err(name);
        verify_decode_error(name, err, expected, forbid);
    };
    let ins = |id: i64, flag: i64| {
        format!(
            "INSERT INTO entries (id, space, text, at, standingRule) VALUES ({id}, 'west', 'x', 10, {flag});"
        )
    };
    let seq = |n: i64| format!("INSERT INTO sqlite_sequence (name, seq) VALUES ('entries', {n});");

    check("standingRule 2", &ins(1, 2), &["standingRule"], &[]);
    check("standingRule -1", &ins(1, -1), &["standingRule"], &[]);
    check("id 0", &ins(0, 0), &["headroom"], &[]);
    let max = MAX_IMPORT_ID.to_string();
    check(
        "id at max",
        &ins(MAX_IMPORT_ID, 0),
        &["scratchpad entry row 1", "headroom"],
        &[&max],
    );
    check(
        "seq at max",
        &seq(MAX_IMPORT_ID),
        &["sqlite_sequence for entries", "headroom"],
        &[&max],
    );
    check("seq 0", &seq(0), &["headroom"], &[]);
    check(
        "noninteger sequence",
        "INSERT INTO sqlite_sequence (name, seq) VALUES ('entries', 'PRIVATE_SEQ');",
        &["sqlite_sequence for entries", "invalid seq"],
        &["PRIVATE_SEQ"],
    );
}

#[test]
fn scratchpad_decode_error_names_the_valid_id_without_echoing_the_value() {
    let scratch = scratch_db();
    scratch
        .execute_batch(
            "INSERT INTO entries (id, space, text, at) VALUES (7, 'west', 'note', 'PRIVATE_AT');",
        )
        .unwrap();

    let err = copy_scan(&target_db(), &legacy_db(), &scratch, TowerScan::default()).unwrap_err();

    assert_eq!(
        err,
        "invalid legacy record: scratchpad entry 7 has invalid at"
    );
}

#[test]
fn rejects_invalid_scratchpad_owners_without_echoing_them() {
    let legacy = legacy_db();
    for (case, owner) in [
        ("reserved human", "human"),
        ("slash delimiter", "private/owner"),
        ("at delimiter", "private@owner"),
        ("control character", "private\u{85}owner"),
    ] {
        let scratch = scratch_db();
        scratch
            .execute(
                "INSERT INTO entries (id, space, text, at) VALUES (7, ?1, 'note', 10)",
                [owner],
            )
            .unwrap();

        let err = copy_scan(&target_db(), &legacy, &scratch, TowerScan::default()).expect_err(case);
        assert!(
            err.contains("scratchpad entry 7 has invalid space owner"),
            "{case}: {err}"
        );
        assert!(
            !err.contains("private") && !err.contains(owner),
            "{case}: {err}"
        );
    }
}
