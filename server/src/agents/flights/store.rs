use crate::agents::flights::contract::{
    FlightEffort, FlightEventData, FlightRecord, PlaceRef, WorkingCopyRecord,
};
use crate::agents::towers::store::{require_active_tower, require_tower};
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::deliveries::{DeliveryCreatedData, DeliveryKind};
use crate::identifiers::validate_tower_identifier;
use crate::plans::store::end_plan_of_closed_flight_tx;
use crate::store::{Store, StoreConfig, StoreError, insert_event_tx, internal, now_ms};
use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};
use tokio::sync::broadcast;

const PRODUCT_WORDS: &[&str] = &["tower", "airport", "flight", "controller", "ticket"];
const MAX_TITLE_CHARS: usize = 80;
const MAX_CHARTER_CHARS: usize = 8000;

fn is_valid_flight_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 24 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    if !bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    {
        return false;
    }
    !PRODUCT_WORDS.contains(&id)
}

fn effort_to_str(e: FlightEffort) -> &'static str {
    match e {
        FlightEffort::Lo => "lo",
        FlightEffort::Med => "med",
        FlightEffort::Hi => "hi",
    }
}

fn str_to_effort(s: &str) -> rusqlite::Result<FlightEffort> {
    match s {
        "lo" => Ok(FlightEffort::Lo),
        "med" => Ok(FlightEffort::Med),
        "hi" => Ok(FlightEffort::Hi),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "effort".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn row_to_flight(r: &rusqlite::Row<'_>) -> rusqlite::Result<FlightRecord> {
    let repo_s: String = r.get(3)?;
    let repo: PlaceRef = serde_json::from_str(&repo_s).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(e))
    })?;
    let effort = r
        .get::<_, Option<String>>(4)?
        .map(|s| str_to_effort(&s))
        .transpose()?;
    let copy_s: String = r.get(7)?;
    let copy: WorkingCopyRecord = serde_json::from_str(&copy_s).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(7, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(FlightRecord {
        id: r.get(0)?,
        title: r.get(1)?,
        charter: r.get(2)?,
        repo,
        effort,
        terminal: r.get(5)?,
        launched: r.get(6)?,
        copy,
    })
}

pub(crate) fn list_flights_conn(
    conn: &rusqlite::Connection,
    tower_id: &str,
) -> Result<Vec<FlightRecord>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT id, title, charter, repo_json, effort, terminal, launched, copy_json
             FROM flights WHERE tower_id = ?1 ORDER BY launched ASC, id ASC",
        )
        .map_err(internal)?;
    stmt.query_map(params![tower_id], row_to_flight)
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)
}

pub fn list_flights(store: &Store, tower_id: &str) -> Result<Vec<FlightRecord>, StoreError> {
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        list_flights_conn(conn, tower_id)
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ExpectedTerminal<'a> {
    Any,
    None,
    Terminal(&'a str),
}

fn parse_expected_terminal(raw: Option<&str>) -> Result<ExpectedTerminal<'_>, StoreError> {
    match raw {
        None => Ok(ExpectedTerminal::Any),
        Some(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() {
                return Err(StoreError::BadRequest(
                    "expected_terminal must be non-empty or 'none'".into(),
                ));
            }
            if trimmed == "none" {
                Ok(ExpectedTerminal::None)
            } else {
                Ok(ExpectedTerminal::Terminal(trimmed))
            }
        }
    }
}

pub fn upsert_flight(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    flight_id: &str,
    req: FlightRecord,
    expected_terminal: Option<&str>,
) -> Result<FlightRecord, StoreError> {
    validate_tower_identifier("tower id", tower_id).map_err(StoreError::BadRequest)?;
    let expected = parse_expected_terminal(expected_terminal)?;
    if req.id != flight_id {
        return Err(StoreError::BadRequest(
            "flight id in body must match path".into(),
        ));
    }
    if !is_valid_flight_id(flight_id) {
        return Err(StoreError::BadRequest(format!(
            "invalid flight id '{flight_id}'"
        )));
    }
    let title_trimmed = req.title.trim();
    if title_trimmed.is_empty()
        || title_trimmed.contains('\n')
        || title_trimmed.contains('\r')
        || title_trimmed.chars().count() > MAX_TITLE_CHARS
    {
        return Err(StoreError::BadRequest(format!(
            "flight title must be one line of 1 to {MAX_TITLE_CHARS} characters"
        )));
    }
    let charter_trimmed = req.charter.trim();
    if charter_trimmed.is_empty() || charter_trimmed.chars().count() > MAX_CHARTER_CHARS {
        return Err(StoreError::BadRequest(format!(
            "flight charter must be 1 to {MAX_CHARTER_CHARS} characters"
        )));
    }
    if req.repo.folder == Some(true) {
        return Err(StoreError::BadRequest(
            "flight repo cannot be a folder place".into(),
        ));
    }
    if req.terminal.trim().is_empty()
        || req.repo.key.trim().is_empty()
        || req.repo.label.trim().is_empty()
        || req.repo.main.trim().is_empty()
        || req.copy.path.trim().is_empty()
        || req.copy.branch.trim().is_empty()
        || req.copy.base.trim().is_empty()
    {
        return Err(StoreError::BadRequest(
            "flight terminal, repo, and copy fields must be non-empty".into(),
        ));
    }
    if let Some(sub) = req.copy.subfolder.as_deref()
        && (sub.trim().is_empty()
            || sub.starts_with('/')
            || sub.contains('\\')
            || sub.chars().any(|c| c.is_control())
            || sub
                .split('/')
                .any(|s| s.is_empty() || s == "." || s == ".."))
    {
        return Err(StoreError::BadRequest(
            "flight copy.subfolder must be a normalized relative POSIX path".into(),
        ));
    }
    let repo_json = serde_json::to_string(&req.repo).map_err(internal)?;
    let copy_json = serde_json::to_string(&req.copy).map_err(internal)?;
    let effort_str = req.effort.map(effort_to_str);
    let cfg = store.cfg();
    let at = now_ms();

    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        require_active_tower(&tx, tower_id)?;
        let current: Option<String> = tx
            .query_row(
                "SELECT terminal FROM flights WHERE tower_id = ?1 AND id = ?2",
                params![tower_id, flight_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        match (expected, current.as_deref()) {
            (ExpectedTerminal::None, Some(cur)) => {
                return Err(StoreError::Conflict(format!(
                    "flight '{flight_id}' already exists on terminal '{cur}'"
                )));
            }
            (ExpectedTerminal::Terminal(exp), None) => {
                return Err(StoreError::Conflict(format!(
                    "flight '{flight_id}' does not exist, expected terminal '{exp}'"
                )));
            }
            (ExpectedTerminal::Terminal(exp), Some(cur)) if cur != exp => {
                return Err(StoreError::Conflict(format!(
                    "flight '{flight_id}' is on terminal '{cur}', expected '{exp}'"
                )));
            }
            _ => {}
        }
        tx.execute(
            "INSERT INTO flights (tower_id, id, title, charter, repo_json, effort, terminal, launched, copy_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT (tower_id, id) DO UPDATE SET
                 title = excluded.title,
                 charter = excluded.charter,
                 repo_json = excluded.repo_json,
                 effort = excluded.effort,
                 terminal = excluded.terminal,
                 launched = excluded.launched,
                 copy_json = excluded.copy_json",
            params![
                tower_id,
                req.id,
                req.title,
                req.charter,
                repo_json,
                effort_str,
                req.terminal,
                req.launched,
                copy_json,
            ],
        )
        .map_err(internal)?;
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::FlightUpdated,
            Some(tower_id.to_string()),
            at,
            ServerEventData::FlightUpdated(FlightEventData {
                tower_id: tower_id.to_string(),
                flight_id: flight_id.to_string(),
                removed: false,
            }),
        )?;
        let moved = match current.as_deref() {
            Some(old) if old != req.terminal => {
                move_plan_check_deliveries_tx(&tx, cfg, tower_id, old, &req.terminal, at)?
            }
            _ => Vec::new(),
        };
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        for event in moved {
            let _ = events_tx.send(event);
        }
        Ok(req)
    })
}

/// Hands a flight's undelivered `plan_check` rows to its new terminal. A row the old terminal
/// claimed and never acknowledged goes back to `pending`.
fn move_plan_check_deliveries_tx(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    tower_id: &str,
    old_terminal: &str,
    new_terminal: &str,
    at: i64,
) -> Result<Vec<ServerEvent>, StoreError> {
    let mut ids = tx
        .prepare(
            "UPDATE deliveries SET terminal_key = ?3, state = 'pending', claimed_at = NULL
             WHERE tower_id = ?1 AND terminal_key = ?2 AND kind = 'plan_check'
               AND state IN ('pending', 'claimed') AND expires_at > ?4
             RETURNING id",
        )
        .map_err(internal)?
        .query_map(params![tower_id, old_terminal, new_terminal, at], |r| {
            r.get(0)
        })
        .map_err(internal)?
        .collect::<Result<Vec<i64>, _>>()
        .map_err(internal)?;
    ids.sort_unstable();
    ids.into_iter()
        .map(|delivery_id| {
            insert_event_tx(
                tx,
                cfg,
                EventType::DeliveryCreated,
                Some(tower_id.to_string()),
                at,
                ServerEventData::DeliveryCreated(DeliveryCreatedData {
                    delivery_id,
                    terminal_key: new_terminal.to_string(),
                    kind: DeliveryKind::PlanCheck,
                }),
            )
        })
        .collect()
}

/// Deletes the flight and ends its open plan; returns the id of the plan it ended.
pub fn delete_flight(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    flight_id: &str,
    expected_terminal: Option<&str>,
) -> Result<Option<i64>, StoreError> {
    let expected = parse_expected_terminal(expected_terminal)?;
    let cfg = store.cfg();
    let at = now_ms();
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let current: Option<String> = tx
            .query_row(
                "SELECT terminal FROM flights WHERE tower_id = ?1 AND id = ?2",
                params![tower_id, flight_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        let Some(cur) = current else {
            return Err(StoreError::NotFound(format!(
                "flight '{flight_id}' not found in tower '{tower_id}'"
            )));
        };
        match expected {
            ExpectedTerminal::None => {
                return Err(StoreError::Conflict(format!(
                    "flight '{flight_id}' exists on terminal '{cur}'"
                )));
            }
            ExpectedTerminal::Terminal(exp) if cur != exp => {
                return Err(StoreError::Conflict(format!(
                    "flight '{flight_id}' is on terminal '{cur}', expected '{exp}'"
                )));
            }
            _ => {}
        }
        let ended_plan = end_plan_of_closed_flight_tx(&tx, cfg, tower_id, flight_id, at)?;
        tx.execute(
            "DELETE FROM flights WHERE tower_id = ?1 AND id = ?2",
            params![tower_id, flight_id],
        )
        .map_err(internal)?;
        let ft = format!("{flight_id}@{cur}");
        tx.execute(
            "DELETE FROM flight_conditions
             WHERE tower_id = ?1 AND flight_terminal = ?2 AND condition NOT IN ('unplaced', 'shared')",
            params![tower_id, ft],
        )
        .map_err(internal)?;
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::FlightUpdated,
            Some(tower_id.to_string()),
            at,
            ServerEventData::FlightUpdated(FlightEventData {
                tower_id: tower_id.to_string(),
                flight_id: flight_id.to_string(),
                removed: true,
            }),
        )?;
        tx.commit().map_err(internal)?;
        let ended_plan_id = ended_plan.map(|(plan_id, plan_event)| {
            let _ = events_tx.send(plan_event);
            plan_id
        });
        let _ = events_tx.send(event);
        Ok(ended_plan_id)
    })
}
