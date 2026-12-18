use super::archive::ImportSummary;
use super::tickets::is_terminal_escape;
use rusqlite::Connection;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fmt::Write;

// Both sides are queried rather than counting successful insert calls.
const METRICS: &[(&str, &str, &str)] = &[
    ("tickets", "count(*) FROM tickets", "count(*) FROM tickets"),
    (
        "tickets new",
        "count(*) FROM tickets WHERE state = 'new'",
        "count(*) FROM tickets WHERE state = 'new'",
    ),
    (
        "tickets ready",
        "count(*) FROM tickets WHERE state = 'ready'",
        "count(*) FROM tickets WHERE state = 'ready'",
    ),
    (
        "tickets claimed",
        "count(*) FROM tickets WHERE state = 'claimed'",
        "count(*) FROM tickets WHERE state = 'claimed'",
    ),
    (
        "tickets blocked",
        "count(*) FROM tickets WHERE state = 'blocked'",
        "count(*) FROM tickets WHERE state = 'blocked'",
    ),
    (
        "tickets done",
        "count(*) FROM tickets WHERE state = 'done'",
        "count(*) FROM tickets WHERE state = 'done'",
    ),
    (
        "tickets closed",
        "count(*) FROM tickets WHERE state = 'closed'",
        "count(*) FROM tickets WHERE state = 'closed'",
    ),
    (
        "ticket updates",
        "(SELECT count(*) FROM notes) + (SELECT count(*) FROM log)",
        "count(*) FROM ticket_updates",
    ),
    ("labels", "count(*) FROM labels", "count(*) FROM labels"),
    (
        "ticket labels",
        "count(*) FROM tagged",
        "count(*) FROM ticket_labels",
    ),
    (
        "ticket waits",
        "count(*) FROM waits",
        "count(*) FROM ticket_waits",
    ),
    (
        "ticket parents",
        "count(*) FROM tickets WHERE parent IS NOT NULL",
        "count(*) FROM tickets WHERE parent IS NOT NULL",
    ),
    (
        "scratchpad",
        "count(*) FROM entries",
        "count(*) FROM scratchpad_entries",
    ),
    (
        "scratchpad unstruck",
        "count(*) FROM entries WHERE struck IS NULL",
        "count(*) FROM scratchpad_entries WHERE struck_at IS NULL",
    ),
    (
        "scratchpad struck",
        "count(*) FROM entries WHERE struck IS NOT NULL",
        "count(*) FROM scratchpad_entries WHERE struck_at IS NOT NULL",
    ),
    (
        "flight plans",
        "count(*) FROM flight_plans WHERE state IN ('complete', 'ended')",
        "count(*) FROM flight_plans",
    ),
    (
        "flight plans complete",
        "count(*) FROM flight_plans WHERE state = 'complete'",
        "count(*) FROM flight_plans WHERE state = 'complete'",
    ),
    (
        "flight plans ended",
        "count(*) FROM flight_plans WHERE state = 'ended'",
        "count(*) FROM flight_plans WHERE state = 'ended'",
    ),
    (
        "highest ticket id",
        "max(id) FROM tickets",
        "max(id) FROM tickets",
    ),
    (
        "highest scratchpad id",
        "max(id) FROM entries",
        "max(id) FROM scratchpad_entries",
    ),
];

#[derive(Clone, Copy)]
enum PairKind {
    IntInt,
    IntText,
}

const FINGERPRINTS: &[(&str, PairKind, &str, &str)] = &[
    (
        "ticket updates by ticket",
        PairKind::IntInt,
        "SELECT ticket, count(*) FROM (SELECT ticket FROM notes UNION ALL SELECT ticket FROM log) GROUP BY ticket ORDER BY ticket ASC",
        "SELECT ticket_id, count(*) FROM ticket_updates GROUP BY ticket_id ORDER BY ticket_id ASC",
    ),
    (
        "ticket label pairs",
        PairKind::IntText,
        "SELECT ticket, label FROM tagged ORDER BY ticket ASC, label COLLATE BINARY ASC",
        "SELECT ticket_id, label FROM ticket_labels ORDER BY ticket_id ASC, label COLLATE BINARY ASC",
    ),
    (
        "ticket wait pairs",
        PairKind::IntInt,
        "SELECT ticket, waitsFor FROM waits ORDER BY ticket ASC, waitsFor ASC",
        "SELECT ticket_id, waits_for FROM ticket_waits ORDER BY ticket_id ASC, waits_for ASC",
    ),
    (
        "ticket parent pairs",
        PairKind::IntInt,
        "SELECT id, parent FROM tickets WHERE parent IS NOT NULL ORDER BY id ASC, parent ASC",
        "SELECT id, parent FROM tickets WHERE parent IS NOT NULL ORDER BY id ASC, parent ASC",
    ),
];

struct Metric {
    name: &'static str,
    query: &'static str,
    old: Option<i64>,
}

struct Fingerprint {
    name: &'static str,
    kind: PairKind,
    query: &'static str,
    old: [u8; 32],
}

pub(super) struct Expected {
    rows: Vec<Metric>,
    fingerprints: Vec<Fingerprint>,
    active_plans: i64,
    held_plans: i64,
    pending_handover_tickets: Vec<i64>,
}

#[derive(Serialize)]
struct ArchiveSummaryOutput<'a> {
    #[serde(flatten)]
    archive: &'a ImportSummary,
    pending_handover_tickets: &'a [i64],
}

fn measure(conn: &Connection, name: &str, query: &str) -> Result<Option<i64>, String> {
    conn.query_row(&format!("SELECT {query}"), [], |row| row.get(0))
        .map_err(|_| format!("cannot measure {name}: invalid database schema or record"))
}

fn fingerprint_pairs(
    conn: &Connection,
    name: &str,
    kind: PairKind,
    query: &str,
) -> Result<[u8; 32], String> {
    let err = |_| format!("cannot measure {name}: invalid database schema or record");
    let mut stmt = conn.prepare(query).map_err(err)?;
    let mut rows = stmt.query([]).map_err(err)?;
    let mut hasher = Sha256::new();
    while let Some(row) = rows.next().map_err(err)? {
        let first: i64 = row.get(0).map_err(err)?;
        hasher.update(first.to_be_bytes());
        match kind {
            PairKind::IntInt => {
                let second: i64 = row.get(1).map_err(err)?;
                hasher.update(second.to_be_bytes());
            }
            PairKind::IntText => {
                let second: String = row.get(1).map_err(err)?;
                hasher.update((second.len() as u64).to_be_bytes());
                hasher.update(second.as_bytes());
            }
        }
    }
    Ok(hasher.finalize().into())
}

fn count_imported_watches(legacy: &Connection, tower_ids: &HashSet<&str>) -> Result<i64, String> {
    let err = |_| "cannot measure watch settings: invalid database schema or record".to_owned();
    let mut stmt = legacy
        .prepare("SELECT space FROM controllers WHERE typeof(watch) = 'integer' AND watch >= 0 AND typeof(space) = 'text'")
        .map_err(err)?;
    let mut rows = stmt.query([]).map_err(err)?;
    let mut count = 0;
    while let Some(row) = rows.next().map_err(err)? {
        if row
            .get::<_, String>(0)
            .ok()
            .as_deref()
            .is_some_and(|space| tower_ids.contains(space))
        {
            count += 1;
        }
    }
    Ok(count)
}

// Matches legacy `Tickets.assigned` semantics: open non-claimed tickets whose
// newest log entry by write order (`id DESC`) is `given` or `sent back`.
fn pending_handover_tickets(legacy: &Connection) -> Result<Vec<i64>, String> {
    let err = |_| "cannot measure pending handovers: invalid database schema or record".to_owned();
    let mut stmt = legacy
        .prepare(
            "SELECT t.id
             FROM tickets t
             WHERE t.state NOT IN ('claimed', 'closed')
               AND (SELECT kind FROM log WHERE ticket = t.id ORDER BY id DESC LIMIT 1)
                   IN ('given', 'sent back')
             ORDER BY t.id ASC",
        )
        .map_err(err)?;
    let rows = stmt
        .query_map([], |row| row.get::<_, i64>(0))
        .map_err(err)?;
    rows.collect::<Result<Vec<_>, _>>().map_err(err)
}

fn escape_json_terminal(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for c in raw.chars() {
        if is_terminal_escape(c) {
            let _ = write!(out, "\\u{:04x}", c as u32);
        } else {
            out.push(c);
        }
    }
    out
}

pub(super) fn expected(
    legacy: &Connection,
    scratch: &Connection,
    tower_ids: &[&str],
) -> Result<Expected, String> {
    let imported: HashSet<&str> = tower_ids.iter().copied().collect();
    let mut rows = vec![
        Metric {
            name: "towers",
            query: "count(*) FROM towers",
            old: Some(tower_ids.len() as i64),
        },
        Metric {
            name: "watch settings",
            query: "count(*) FROM controller_state WHERE watch_seconds IS NOT NULL",
            old: Some(count_imported_watches(legacy, &imported)?),
        },
    ];
    for &(name, source, query) in METRICS {
        let conn = if name.starts_with("scratchpad") || name == "highest scratchpad id" {
            scratch
        } else {
            legacy
        };
        rows.push(Metric {
            name,
            query,
            old: measure(conn, name, source)?,
        });
    }
    let mut fingerprints = Vec::with_capacity(FINGERPRINTS.len());
    for &(name, kind, source, query) in FINGERPRINTS {
        fingerprints.push(Fingerprint {
            name,
            kind,
            query,
            old: fingerprint_pairs(legacy, name, kind, source)?,
        });
    }
    let plan_count = |state| {
        legacy
            .query_row(
                "SELECT count(*) FROM flight_plans WHERE state = ?1",
                [state],
                |r| r.get(0),
            )
            .map_err(|_| "cannot measure excluded plans".to_owned())
    };
    Ok(Expected {
        rows,
        fingerprints,
        active_plans: plan_count("active")?,
        held_plans: plan_count("held")?,
        pending_handover_tickets: pending_handover_tickets(legacy)?,
    })
}

pub(super) fn verify(
    conn: &Connection,
    expected: &Expected,
    summary: &ImportSummary,
) -> Result<String, String> {
    let mut report = String::from("kind\told\tnew\n");
    let format_value = |value: Option<i64>| value.map_or_else(|| "none".into(), |n| n.to_string());
    for row in &expected.rows {
        let actual = measure(conn, row.name, row.query)?;
        let old = format_value(row.old);
        let new = format_value(actual);
        if actual != row.old {
            return Err(format!(
                "proof mismatch for {}: expected {old}, actual {new}",
                row.name
            ));
        }
        writeln!(report, "{}\t{old}\t{new}", row.name).unwrap();
    }
    for check in &expected.fingerprints {
        let actual = fingerprint_pairs(conn, check.name, check.kind, check.query)?;
        if actual != check.old {
            return Err(format!("proof mismatch for {}", check.name));
        }
    }
    let mut integrity = conn
        .prepare("PRAGMA integrity_check")
        .map_err(|e| format!("integrity_check: {e}"))?;
    let mut rows = integrity
        .query([])
        .map_err(|e| format!("integrity_check: {e}"))?;
    if !matches!(rows.next(), Ok(Some(row)) if matches!(row.get::<_, String>(0).as_deref(), Ok("ok")))
        || !matches!(rows.next(), Ok(None))
    {
        return Err("integrity_check failed".into());
    }
    let mut fk = conn
        .prepare("PRAGMA foreign_key_check")
        .map_err(|e| format!("foreign_key_check: {e}"))?;
    if !matches!(
        fk.query([])
            .and_then(|mut rows| rows.next().map(|r| r.is_none())),
        Ok(true)
    ) {
        return Err("foreign_key_check failed".into());
    }
    report.push_str("integrity_check: ok\nforeign_key_check: ok\n");
    writeln!(report,
        "Left behind: inbox threads; deliveries; wake files; locks; live flights and sessions; pilot messages (all); legacy conditions and cursors; assignment and withdrawal state; inbox pane; {} active and {} held flight plans.",
        expected.active_plans, expected.held_plans,
    ).unwrap();
    let summary_json = serde_json::to_string(&ArchiveSummaryOutput {
        archive: summary,
        pending_handover_tickets: &expected.pending_handover_tickets,
    })
    .map_err(|e| format!("serialize archive summary: {e}"))?;
    writeln!(
        report,
        "archive summary: {}",
        escape_json_terminal(&summary_json)
    )
    .unwrap();
    Ok(report)
}

#[cfg(test)]
mod tests {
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
                            "INSERT INTO ticket_updates (ticket_id, state, author, text, at)
                             VALUES (1, 'new', 'human', ?1, ?2)",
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
                        "INSERT INTO ticket_updates (ticket_id, state, author, text, at)
                         VALUES (999, 'new', 'human', 'orphan', 1)",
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
            let err = publish_verified(&target, |tx| {
                seed(tx);
                verify(tx, &expected, &ImportSummary::default())
            })
            .unwrap_err();
            assert_eq!(err.message, expected_err, "{case}: diagnostic");
            assert!(err.warnings.is_empty(), "{case}: unexpected warnings");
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
        let err = publish_verified(&target, |tx| {
            tx.execute(
                "INSERT INTO ticket_updates (ticket_id, state, author, text, at)
                 VALUES (999, 'new', 'human', 'orphan', 1)",
                [],
            )
            .map(|_| String::new())
            .map_err(|e| format!("insert failed: {e}"))
        })
        .unwrap_err();
        assert!(
            err.message.contains("FOREIGN KEY constraint failed"),
            "expected immediate FK error, got: {}",
            err.message
        );
        assert!(err.warnings.is_empty(), "unexpected warnings");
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
                 CREATE TABLE tickets (id INTEGER PRIMARY KEY, state TEXT, parent INTEGER);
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

        let got = expected(
            &legacy,
            &scratch,
            &["west", "east", "nullwatch", "negative", "noninteger"],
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
        let (report, warnings) =
            publish_verified(&target, |tx| verify(tx, &expected_rows(vec![]), &summary)).unwrap();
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
                 CREATE TABLE tickets (id INTEGER PRIMARY KEY, state TEXT, parent INTEGER);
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
                        "INSERT INTO ticket_updates (ticket_id, state, author, text, at) VALUES
                           (1, 'new', 'human', 'secret-update-a', 1),
                           (2, 'new', 'human', 'secret-update-b', 1),
                           (2, 'new', 'human', 'secret-update-c', 2);",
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
        ];

        for (case, legacy_sql, seed, expected_err, forbidden_substrings) in cases {
            let (legacy, scratch) = legacy_db(legacy_sql);
            let exp = expected(&legacy, &scratch, &[]).unwrap();
            let (root, target) = temp_root();
            let err = publish_verified(&target, |tx| {
                seed(tx);
                verify(tx, &exp, &ImportSummary::default())
            })
            .unwrap_err();
            assert_eq!(err.message, expected_err, "{case}: diagnostic");
            assert!(err.warnings.is_empty(), "{case}: unexpected warnings");
            for forbidden in forbidden_substrings {
                assert!(
                    !err.message.contains(forbidden),
                    "{case}: diagnostic leaked raw data ({forbidden}): {}",
                    err.message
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
        let exp = expected(&legacy, &scratch, &[]).unwrap();
        let (root, target) = temp_root();
        let (report, warnings) = publish_verified(&target, |tx| {
            seed_staged_base(tx, &[1, 2, 3, 4]);
            tx.execute_batch(
                "UPDATE tickets SET parent = 3 WHERE id = 4;
                 UPDATE tickets SET parent = 1 WHERE id = 2;
                 INSERT INTO ticket_updates (ticket_id, state, author, text, at) VALUES
                   (1, 'new', 'human', 'u1', 1),
                   (1, 'new', 'human', 'u2', 2),
                   (2, 'new', 'human', 'u3', 1);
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
        // Header + 22 totals/max metrics + integrity + fk + Left behind + archive summary.
        assert_eq!(lines.len(), 27, "report lines changed: {lines:?}");
        assert_eq!(lines[0], "kind\told\tnew");
        assert_eq!(lines[23], "integrity_check: ok");
        assert_eq!(lines[24], "foreign_key_check: ok");
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn verify_escapes_c1_and_bidi_controls_in_archive_summary_json_without_changing_decoded_values()
    {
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
        let (report, warnings) =
            publish_verified(&target, |tx| verify(tx, &expected_rows(vec![]), &summary)).unwrap();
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
        let exp = expected(&legacy, &scratch, &[]).unwrap();
        let (root, target) = temp_root();
        let (report, warnings) = publish_verified(&target, |tx| {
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
                        "INSERT INTO ticket_updates (ticket_id, state, author, text, at)
                         VALUES (?1, 'new', 'human', 'u', ?2)",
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
}
