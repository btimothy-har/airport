use super::archive::ImportSummary;
use super::places::PlaceMap;
use super::tickets::is_terminal_escape;
use rusqlite::Connection;
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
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
    tickets_per_place: BTreeMap<String, i64>,
    ticket_place_pairs: [u8; 32],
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

fn legacy_ticket_places(
    legacy: &Connection,
    place_map: &PlaceMap,
) -> Result<(BTreeMap<String, i64>, [u8; 32]), String> {
    let err = |_| "cannot measure ticket places: invalid database schema or record".to_owned();
    let mut stmt = legacy
        .prepare("SELECT id, repo FROM tickets ORDER BY id ASC")
        .map_err(err)?;
    let mut rows = stmt.query([]).map_err(err)?;
    let mut per_place: BTreeMap<String, i64> = BTreeMap::new();
    let mut hasher = Sha256::new();
    while let Some(row) = rows.next().map_err(err)? {
        let id: i64 = row.get(0).map_err(err)?;
        let raw_place: String = row.get(1).map_err(err)?;
        let mapped = place_map.ticket_place(&raw_place)?;
        *per_place.entry(mapped.to_owned()).or_default() += 1;
        hasher.update(id.to_be_bytes());
        hasher.update((mapped.len() as u64).to_be_bytes());
        hasher.update(mapped.as_bytes());
    }
    Ok((per_place, hasher.finalize().into()))
}

fn actual_tickets_per_place(conn: &Connection) -> Result<BTreeMap<String, i64>, String> {
    let err = |_| "cannot measure tickets per place: invalid database schema or record".to_owned();
    let mut stmt = conn
        .prepare("SELECT place_key, count(*) FROM tickets GROUP BY place_key")
        .map_err(err)?;
    let mut rows = stmt.query([]).map_err(err)?;
    let mut per_place = BTreeMap::new();
    while let Some(row) = rows.next().map_err(err)? {
        let place: String = row.get(0).map_err(err)?;
        let count: i64 = row.get(1).map_err(err)?;
        per_place.insert(place, count);
    }
    Ok(per_place)
}

pub(super) fn expected(
    legacy: &Connection,
    scratch: &Connection,
    tower_ids: &[&str],
    place_map: &PlaceMap,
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
    let (tickets_per_place, ticket_place_pairs) = legacy_ticket_places(legacy, place_map)?;
    Ok(Expected {
        rows,
        fingerprints,
        tickets_per_place,
        ticket_place_pairs,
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
    let actual_per_place = actual_tickets_per_place(conn)?;
    if actual_per_place != expected.tickets_per_place {
        return Err("proof mismatch for tickets per place".into());
    }
    let actual_place_pairs = fingerprint_pairs(
        conn,
        "ticket place pairs",
        PairKind::IntText,
        "SELECT id, place_key FROM tickets ORDER BY id ASC",
    )?;
    if actual_place_pairs != expected.ticket_place_pairs {
        return Err("proof mismatch for ticket place pairs".into());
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
    writeln!(
        report,
        "tickets per place: ok ({} places)",
        actual_per_place.len()
    )
    .unwrap();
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
mod tests;
