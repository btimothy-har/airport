use super::*;
use crate::import::publish_verified;
use std::{env::temp_dir, fs, path::PathBuf};

fn temp_root() -> (PathBuf, PathBuf) {
    let mut nonce = [0; 8];
    getrandom::getrandom(&mut nonce).unwrap();
    let root = temp_dir().join(format!("airport-proof-{:016x}", u64::from_ne_bytes(nonce)));
    fs::create_dir(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let target = root.join("new.db");
    (root, target)
}

fn insert_ticket(tx: &Connection, id: i64) {
    tx.execute(
        "INSERT INTO tickets (id, place_key, place_label, title, body, state, filed_by, created_at, updated_at)
             VALUES (?1, 'repo-west', 'West', 'title', 'body', 'new', 'human', 1, 1)",
        [id],
    )
    .unwrap();
}

fn expected_rows(rows: Vec<Metric>) -> Expected {
    Expected {
        rows,
        fingerprints: Vec::new(),
        ticket_place_pairs: Sha256::new().finalize().into(),
        active_plans: 0,
        held_plans: 0,
        pending_handover_tickets: Vec::new(),
    }
}

#[test]
fn proof_failures_never_publish_or_leave_staging_behind() {
    type Seed = fn(&Connection);
    let cases: Vec<(&str, Vec<Metric>, Seed, &str)> = vec![
        (
            "ticket update count mismatch",
            vec![Metric {
                name: "ticket updates",
                query: "count(*) FROM ticket_updates",
                old: Some(7),
            }],
            |tx| {
                insert_ticket(tx, 1);
                for i in 1..=6 {
                    tx.execute(
                        "INSERT INTO ticket_updates (ticket_id, state, kind, author, text, at)
                             VALUES (1, 'new', 'note', 'human', ?1, ?2)",
                        (format!("note {i}"), i),
                    )
                    .unwrap();
                }
            },
            "proof mismatch for ticket updates: expected 7, actual 6",
        ),
        (
            "highest ticket id mismatch with equal counts",
            vec![
                Metric {
                    name: "tickets",
                    query: "count(*) FROM tickets",
                    old: Some(2),
                },
                Metric {
                    name: "highest ticket id",
                    query: "max(id) FROM tickets",
                    old: Some(9),
                },
            ],
            |tx| {
                insert_ticket(tx, 1);
                insert_ticket(tx, 8);
            },
            "proof mismatch for highest ticket id: expected 9, actual 8",
        ),
        (
            "integrity check failure",
            vec![],
            |tx| {
                tx.execute_batch("PRAGMA ignore_check_constraints = ON;")
                    .unwrap();
                tx.execute(
                    "INSERT INTO labels (name, colour) VALUES ('bad', 'not-a-colour')",
                    [],
                )
                .unwrap();
                tx.execute_batch("PRAGMA ignore_check_constraints = OFF;")
                    .unwrap();
            },
            "integrity_check failed",
        ),
        (
            "foreign key check failure",
            vec![],
            |tx| {
                tx.execute_batch("PRAGMA defer_foreign_keys = ON;").unwrap();
                tx.execute(
                    "INSERT INTO ticket_updates (ticket_id, state, kind, author, text, at)
                         VALUES (999, 'new', 'note', 'human', 'orphan', 1)",
                    [],
                )
                .unwrap();
            },
            "foreign_key_check failed",
        ),
    ];

    for (case, rows, seed, expected_err) in cases {
        let (root, target) = temp_root();
        let expected = expected_rows(rows);
        let err = publish_verified(&target, false, |tx| {
            seed(tx);
            verify(tx, &expected, &ImportSummary::default())
        })
        .unwrap_err();
        assert_eq!(err, expected_err, "{case}: diagnostic");
        assert!(!target.exists(), "{case}: target must not exist");
        assert_eq!(
            fs::read_dir(&root).unwrap().count(),
            0,
            "{case}: no staging files left behind"
        );
        fs::remove_dir(root).unwrap();
    }
}

#[test]
fn staging_enforces_foreign_keys_immediately_and_cleans_up_on_violation() {
    let (root, target) = temp_root();
    let err = publish_verified(&target, false, |tx| {
        tx.execute(
            "INSERT INTO ticket_updates (ticket_id, state, kind, author, text, at)
                 VALUES (999, 'new', 'note', 'human', 'orphan', 1)",
            [],
        )
        .map(|_| String::new())
        .map_err(|e| format!("insert failed: {e}"))
    })
    .unwrap_err();
    assert!(
        err.contains("FOREIGN KEY constraint failed"),
        "expected immediate FK error, got: {err}"
    );
    assert!(!target.exists(), "target must not exist");
    assert_eq!(
        fs::read_dir(&root).unwrap().count(),
        0,
        "no staging files left behind"
    );
    fs::remove_dir(root).unwrap();
}

#[test]
fn expected_watch_count_includes_clamped_and_excludes_non_imported_towers() {
    let legacy = Connection::open_in_memory().unwrap();
    legacy
        .execute_batch(
            "CREATE TABLE controllers (space TEXT PRIMARY KEY, watch INTEGER);
                 CREATE TABLE tickets (id INTEGER PRIMARY KEY, repo TEXT NOT NULL DEFAULT 'repo-west', state TEXT, parent INTEGER);
                 CREATE TABLE notes (id INTEGER PRIMARY KEY, ticket INTEGER);
                 CREATE TABLE log (id INTEGER PRIMARY KEY, ticket INTEGER, kind TEXT, at INTEGER);
                 CREATE TABLE labels (name TEXT PRIMARY KEY);
                 CREATE TABLE tagged (ticket INTEGER, label TEXT);
                 CREATE TABLE waits (ticket INTEGER, waitsFor INTEGER);
                 CREATE TABLE flight_plans (id INTEGER PRIMARY KEY, state TEXT);
                 INSERT INTO controllers (space, watch) VALUES
                   ('west', 30),
                   ('east', 100000),
                   ('ghost', 60),
                   ('nullwatch', NULL),
                   ('negative', -1),
                   ('noninteger', 'invalid'),
                   (NULL, 20),
                   (X'41', 20);",
        )
        .unwrap();
    let scratch = Connection::open_in_memory().unwrap();
    scratch
        .execute_batch("CREATE TABLE entries (id INTEGER PRIMARY KEY, struck INTEGER);")
        .unwrap();

    let place_map = PlaceMap::identity_for_legacy(&legacy);
    let got = expected(
        &legacy,
        &scratch,
        &["west", "east", "nullwatch", "negative", "noninteger"],
        &place_map,
    )
    .unwrap();
    let metric = |name: &str| got.rows.iter().find(|m| m.name == name).unwrap().old;
    assert_eq!(metric("towers"), Some(5));
    assert_eq!(metric("watch settings"), Some(2));
}

#[test]
fn verify_appends_compact_archive_summary_json_line() {
    use crate::import::archive::{AdjustedWatch, ImportedCounts, SkippedWatch};

    let (root, target) = temp_root();
    let summary = ImportSummary {
        imported: ImportedCounts {
            towers: 1,
            watches: 1,
            scratchpad_entries: 0,
            plans: 0,
        },
        adjusted_watches: vec![AdjustedWatch {
            tower_id: "east".into(),
            from_seconds: 100_000,
            to_seconds: 86_400,
        }],
        skipped_watches: vec![SkippedWatch {
            tower_id: "ghost".into(),
            watch_seconds: 60,
        }],
        ..ImportSummary::default()
    };
    let (report, warnings) = publish_verified(&target, false, |tx| {
        verify(tx, &expected_rows(vec![]), &summary)
    })
    .unwrap();
    assert!(warnings.is_empty());
    assert!(target.exists());
    let lines: Vec<&str> = report.lines().collect();
    assert_eq!(
        lines[lines.len() - 2],
        "Left behind: inbox threads; deliveries; wake files; locks; live flights and sessions; pilot messages (all); legacy conditions and cursors; assignment and withdrawal state; inbox pane; 0 active and 0 held flight plans."
    );
    assert_eq!(
        lines.last().copied(),
        Some(concat!(
            "archive summary: ",
            r#"{"imported":{"towers":1,"watches":1,"scratchpad_entries":0,"plans":0},"#,
            r#""skipped_plans":[],"towers_with_flights":[],"dropped_cursors":[],"#,
            r#""dropped_unknown_keys":[],"#,
            r#""adjusted_watches":[{"tower_id":"east","from_seconds":100000,"to_seconds":86400}],"#,
            r#""skipped_watches":[{"tower_id":"ghost","watch_seconds":60}],"#,
            r#""unowned_plans":[],"malformed_watches":[],"skipped_tower_directories":[],"#,
            r#""pending_handover_tickets":[]}"#
        ))
    );
    fs::remove_dir_all(root).unwrap();
}

fn legacy_db(sql: &str) -> (Connection, Connection) {
    let legacy = Connection::open_in_memory().unwrap();
    legacy
        .execute_batch(
            "CREATE TABLE controllers (space TEXT PRIMARY KEY, watch INTEGER);
                 CREATE TABLE tickets (id INTEGER PRIMARY KEY, repo TEXT NOT NULL DEFAULT 'repo-west', state TEXT, parent INTEGER);
                 CREATE TABLE notes (id INTEGER PRIMARY KEY, ticket INTEGER);
                 CREATE TABLE log (id INTEGER PRIMARY KEY, ticket INTEGER, kind TEXT, at INTEGER);
                 CREATE TABLE labels (name TEXT PRIMARY KEY);
                 CREATE TABLE tagged (ticket INTEGER, label TEXT);
                 CREATE TABLE waits (ticket INTEGER, waitsFor INTEGER);
                 CREATE TABLE flight_plans (id INTEGER PRIMARY KEY, state TEXT);",
        )
        .unwrap();
    legacy.execute_batch(sql).unwrap();
    let scratch = Connection::open_in_memory().unwrap();
    scratch
        .execute_batch("CREATE TABLE entries (id INTEGER PRIMARY KEY, struck INTEGER);")
        .unwrap();
    (legacy, scratch)
}

fn seed_staged_base(tx: &Connection, ids: &[i64]) {
    for &id in ids {
        insert_ticket(tx, id);
    }
}

#[test]
fn matching_totals_with_differing_per_ticket_details_fail_prepublication_without_raw_data_leakage()
{
    type Seed = fn(&Connection);
    let cases: Vec<(&str, &str, Seed, &str, &[&str])> = vec![
        (
            "ticket updates redistributed across tickets",
            "INSERT INTO tickets (id, state, parent) VALUES (1, 'new', NULL), (2, 'new', NULL);
                 INSERT INTO log (id, ticket) VALUES (1, 1), (2, 2);
                 INSERT INTO notes (id, ticket) VALUES (1, 1);",
            |tx| {
                seed_staged_base(tx, &[1, 2]);
                tx.execute_batch(
                    "INSERT INTO ticket_updates (ticket_id, state, kind, author, text, at) VALUES
                           (1, 'new', 'filed', 'human', 'secret-update-a', 1),
                           (2, 'new', 'filed', 'human', 'secret-update-b', 1),
                           (2, 'new', 'note', 'human', 'secret-update-c', 2);",
                )
                .unwrap();
            },
            "proof mismatch for ticket updates by ticket",
            &["secret-update-a", "secret-update-b", "secret-update-c"],
        ),
        (
            "ticket labels swapped with equal per-ticket counts",
            "INSERT INTO tickets (id, state, parent) VALUES (1, 'new', NULL), (2, 'new', NULL);
                 INSERT INTO labels (name) VALUES ('urgent-secret'), ('ops-secret');
                 INSERT INTO tagged (ticket, label) VALUES (1, 'urgent-secret'), (2, 'ops-secret');",
            |tx| {
                seed_staged_base(tx, &[1, 2]);
                tx.execute_batch(
                    "INSERT INTO labels (name, colour) VALUES ('urgent-secret', 'red'), ('ops-secret', 'blue');
                         INSERT INTO ticket_labels (ticket_id, label) VALUES (1, 'ops-secret'), (2, 'urgent-secret');",
                )
                .unwrap();
            },
            "proof mismatch for ticket label pairs",
            &["urgent-secret", "ops-secret"],
        ),
        (
            "ticket waits swapped with equal per-ticket counts",
            "INSERT INTO tickets (id, state, parent) VALUES
                   (1, 'new', NULL), (2, 'new', NULL), (3, 'new', NULL), (4, 'new', NULL);
                 INSERT INTO waits (ticket, waitsFor) VALUES (1, 3), (2, 4);",
            |tx| {
                seed_staged_base(tx, &[1, 2, 3, 4]);
                tx.execute_batch(
                    "INSERT INTO ticket_waits (ticket_id, waits_for) VALUES (1, 4), (2, 3);",
                )
                .unwrap();
            },
            "proof mismatch for ticket wait pairs",
            &[],
        ),
        (
            "ticket parents swapped across tickets",
            "INSERT INTO tickets (id, state, parent) VALUES
                   (1, 'new', NULL), (2, 'new', 1), (3, 'new', NULL), (4, 'new', 3);",
            |tx| {
                seed_staged_base(tx, &[1, 2, 3, 4]);
                tx.execute_batch(
                    "UPDATE tickets SET parent = 3 WHERE id = 2;
                         UPDATE tickets SET parent = 1 WHERE id = 4;",
                )
                .unwrap();
            },
            "proof mismatch for ticket parent pairs",
            &[],
        ),
        (
            "tickets per place counts differ with equal total",
            "INSERT INTO tickets (id, repo, state, parent) VALUES
               (1, '/sample/a', 'new', NULL),
               (2, '/sample/a', 'new', NULL),
               (3, '/sample/b', 'new', NULL);",
            |tx| {
                for (id, place) in [(1, "/sample/a"), (2, "/sample/b"), (3, "/sample/b")] {
                    tx.execute(
                        "INSERT INTO tickets (id, place_key, place_label, title, body, state, filed_by, created_at, updated_at)
                             VALUES (?1, ?2, 'Place', 'title', 'body', 'new', 'human', 1, 1)",
                        (id, place),
                    )
                    .unwrap();
                }
            },
            "proof mismatch for ticket place pairs",
            &["/sample/a", "/sample/b"],
        ),
        (
            "ticket places swapped with equal per-place counts",
            "INSERT INTO tickets (id, repo, state, parent) VALUES
               (1, '/sample/a', 'new', NULL),
               (2, '/sample/b', 'new', NULL);",
            |tx| {
                for (id, place) in [(1, "/sample/b"), (2, "/sample/a")] {
                    tx.execute(
                        "INSERT INTO tickets (id, place_key, place_label, title, body, state, filed_by, created_at, updated_at)
                             VALUES (?1, ?2, 'Place', 'title', 'body', 'new', 'human', 1, 1)",
                        (id, place),
                    )
                    .unwrap();
                }
            },
            "proof mismatch for ticket place pairs",
            &["/sample/a", "/sample/b"],
        ),
    ];

    for (case, legacy_sql, seed, expected_err, forbidden_substrings) in cases {
        let (legacy, scratch) = legacy_db(legacy_sql);
        let place_map = PlaceMap::identity_for_legacy(&legacy);
        let exp = expected(&legacy, &scratch, &[], &place_map).unwrap();
        let (root, target) = temp_root();
        let err = publish_verified(&target, false, |tx| {
            seed(tx);
            verify(tx, &exp, &ImportSummary::default())
        })
        .unwrap_err();
        assert_eq!(err, expected_err, "{case}: diagnostic");
        for forbidden in forbidden_substrings {
            assert!(
                !err.contains(forbidden),
                "{case}: diagnostic leaked raw data ({forbidden}): {err}"
            );
        }
        assert!(!target.exists(), "{case}: target must not exist");
        assert_eq!(
            fs::read_dir(&root).unwrap().count(),
            0,
            "{case}: no staging files left behind"
        );
        fs::remove_dir(root).unwrap();
    }
}

#[test]
fn matching_per_ticket_counts_and_pairs_publish_with_unchanged_report_output() {
    let (legacy, scratch) = legacy_db(
        "INSERT INTO tickets (id, state, parent) VALUES
               (1, 'new', NULL), (2, 'new', 1), (3, 'new', NULL), (4, 'new', 3);
             INSERT INTO log (id, ticket) VALUES (1, 1), (2, 2);
             INSERT INTO notes (id, ticket) VALUES (1, 1);
             INSERT INTO labels (name) VALUES ('beta'), ('alpha');
             INSERT INTO tagged (ticket, label) VALUES (2, 'beta'), (1, 'alpha'), (1, 'beta');
             INSERT INTO waits (ticket, waitsFor) VALUES (2, 4), (1, 3);",
    );
    let place_map = PlaceMap::identity_for_legacy(&legacy);
    let exp = expected(&legacy, &scratch, &[], &place_map).unwrap();
    let (root, target) = temp_root();
    let (report, warnings) = publish_verified(&target, false, |tx| {
        seed_staged_base(tx, &[1, 2, 3, 4]);
        tx.execute_batch(
            "UPDATE tickets SET parent = 3 WHERE id = 4;
                 UPDATE tickets SET parent = 1 WHERE id = 2;
                 INSERT INTO ticket_updates (ticket_id, state, kind, author, text, at) VALUES
                   (1, 'new', 'filed', 'human', 'u1', 1),
                   (1, 'new', 'note', 'human', 'u2', 2),
                   (2, 'new', 'filed', 'human', 'u3', 1);
                 INSERT INTO labels (name, colour) VALUES ('alpha', 'red'), ('beta', 'blue');
                 INSERT INTO ticket_labels (ticket_id, label) VALUES
                   (1, 'beta'), (2, 'beta'), (1, 'alpha');
                 INSERT INTO ticket_waits (ticket_id, waits_for) VALUES (1, 3), (2, 4);",
        )
        .unwrap();
        verify(tx, &exp, &ImportSummary::default())
    })
    .unwrap();
    assert!(warnings.is_empty());
    assert!(target.exists());
    let lines: Vec<&str> = report.lines().collect();
    // Header + 22 totals/max metrics + tickets per place + integrity + fk + Left behind + archive summary.
    assert_eq!(lines.len(), 28, "report lines changed: {lines:?}");
    assert_eq!(lines[0], "kind\told\tnew");
    assert_eq!(lines[23], "tickets per place: ok (1 places)");
    assert_eq!(lines[24], "integrity_check: ok");
    assert_eq!(lines[25], "foreign_key_check: ok");
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn verify_escapes_c1_and_bidi_controls_in_archive_summary_json_without_changing_decoded_values() {
    use crate::import::archive::{DroppedUnknownKeys, SkippedPlan};
    use crate::plans::contract::PlanState;

    let raw_session = "s\u{007f}\u{0085}\u{009b}\u{061c}\u{200e}\u{200f}";
    let raw_key = "k\u{2028}\u{2029}\u{202a}\u{202e}\u{2066}\u{2069}\\end";
    let summary = ImportSummary {
        skipped_plans: vec![SkippedPlan {
            id: 7,
            omp_session_id: raw_session.into(),
            state: PlanState::Active,
        }],
        dropped_unknown_keys: vec![DroppedUnknownKeys {
            source: "west".into(),
            keys: vec![raw_key.into()],
        }],
        ..ImportSummary::default()
    };
    let (root, target) = temp_root();
    let (report, warnings) = publish_verified(&target, false, |tx| {
        verify(tx, &expected_rows(vec![]), &summary)
    })
    .unwrap();
    assert!(warnings.is_empty());
    let line = report.lines().last().unwrap();
    assert_eq!(
        line,
        concat!(
            "archive summary: ",
            r#"{"imported":{"towers":0,"watches":0,"scratchpad_entries":0,"plans":0},"#,
            r#""skipped_plans":[{"id":7,"omp_session_id":"s\u007f\u0085\u009b\u061c\u200e\u200f","state":"active"}],"#,
            r#""towers_with_flights":[],"dropped_cursors":[],"#,
            r#""dropped_unknown_keys":[{"source":"west","keys":["k\u2028\u2029\u202a\u202e\u2066\u2069\\end"]}],"#,
            r#""adjusted_watches":[],"skipped_watches":[],"unowned_plans":[],"#,
            r#""malformed_watches":[],"skipped_tower_directories":[],"pending_handover_tickets":[]}"#
        )
    );
    let parsed: serde_json::Value =
        serde_json::from_str(line.strip_prefix("archive summary: ").unwrap()).unwrap();
    assert_eq!(parsed["skipped_plans"][0]["omp_session_id"], raw_session);
    assert_eq!(parsed["dropped_unknown_keys"][0]["keys"][0], raw_key);
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn expected_and_verify_list_open_tickets_with_pending_handover_by_legacy_write_order() {
    let (legacy, scratch) = legacy_db(
        "INSERT INTO tickets (id, state, parent) VALUES
               (1, 'ready', NULL),
               (2, 'done', NULL),
               (3, 'ready', NULL),
               (4, 'closed', NULL),
               (5, 'claimed', NULL),
               (6, 'new', NULL),
               (7, 'ready', NULL);
             INSERT INTO log (id, ticket, kind, at) VALUES
               (1, 1, 'filed', 10),
               (2, 1, 'given', 20),
               (3, 2, 'done', 30),
               (4, 2, 'sent back', 15),
               (5, 3, 'given', 100),
               (6, 3, 'released', 50),
               (7, 4, 'given', 40),
               (8, 5, 'given', 50),
               (9, 6, 'given', 60);
             INSERT INTO notes (id, ticket) VALUES (1, 6);",
    );
    let place_map = PlaceMap::identity_for_legacy(&legacy);
    let exp = expected(&legacy, &scratch, &[], &place_map).unwrap();
    let (root, target) = temp_root();
    let (report, warnings) = publish_verified(&target, false, |tx| {
        for (id, state) in [
            (1, "ready"),
            (2, "done"),
            (3, "ready"),
            (4, "closed"),
            (5, "claimed"),
            (6, "new"),
            (7, "ready"),
        ] {
            tx.execute(
                "INSERT INTO tickets (id, place_key, place_label, title, body, state, filed_by, created_at, updated_at)
                     VALUES (?1, 'repo-west', 'West', 'title', 'body', ?2, 'human', 1, 1)",
                (id, state),
            )
            .unwrap();
        }
        for (ticket_id, count) in [(1, 2), (2, 2), (3, 2), (4, 1), (5, 1), (6, 2)] {
            for i in 1..=count {
                tx.execute(
                    "INSERT INTO ticket_updates (ticket_id, state, kind, author, text, at)
                         VALUES (?1, 'new', 'note', 'human', 'u', ?2)",
                    (ticket_id, i),
                )
                .unwrap();
            }
        }
        verify(tx, &exp, &ImportSummary::default())
    })
    .unwrap();
    assert!(warnings.is_empty());
    let line = report.lines().last().unwrap();
    let parsed: serde_json::Value =
        serde_json::from_str(line.strip_prefix("archive summary: ").unwrap()).unwrap();
    assert_eq!(
        parsed["pending_handover_tickets"],
        serde_json::json!([1, 2, 6])
    );
    fs::remove_dir_all(root).unwrap();
}
