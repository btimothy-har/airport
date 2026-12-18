use rusqlite::Connection;
use std::fmt::Write;

// Both sides are queried rather than counting successful insert calls.
const METRICS: &[(&str, &str, &str)] = &[
    (
        "watch settings",
        "count(*) FROM controllers WHERE watch IS NOT NULL",
        "count(*) FROM controller_state WHERE watch_seconds IS NOT NULL",
    ),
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

struct Metric {
    name: &'static str,
    query: &'static str,
    old: Option<i64>,
}

pub(super) struct Expected {
    rows: Vec<Metric>,
    active_plans: i64,
    held_plans: i64,
}

fn measure(conn: &Connection, name: &str, query: &str) -> Result<Option<i64>, String> {
    conn.query_row(&format!("SELECT {query}"), [], |row| row.get(0))
        .map_err(|_| format!("cannot measure {name}: invalid database schema or record"))
}

pub(super) fn expected(
    legacy: &Connection,
    scratch: &Connection,
    towers: usize,
) -> Result<Expected, String> {
    let mut rows = vec![Metric {
        name: "towers",
        query: "count(*) FROM towers",
        old: Some(towers as i64),
    }];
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
        active_plans: plan_count("active")?,
        held_plans: plan_count("held")?,
    })
}

pub(super) fn verify(conn: &Connection, expected: &Expected) -> Result<String, String> {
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
        "Left behind: inbox threads; deliveries; wake files; locks; live flights and sessions; unread pilot messages; legacy conditions and cursors; assignment and withdrawal state; inbox pane and report markers; {} active and {} held flight plans.",
        expected.active_plans, expected.held_plans,
    ).unwrap();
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
            active_plans: 0,
            held_plans: 0,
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
                verify(tx, &expected)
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
}
