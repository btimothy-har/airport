use crate::agents::flights::contract::{
    FlightEffort, FlightEventData, FlightRecord, PlaceRef, WorkingCopyRecord,
};
use crate::agents::sessions::log_store::end_sessions_for_agents_tx;
use crate::agents::sessions::store::insert_presence_event;
use crate::agents::towers::store::require_tower;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::events::insert_event_tx;
use crate::plans::store::end_plan_of_closed_flight_tx;
use crate::store::{Store, StoreError, internal, now_ms};
use airport_protocol::{AgentId, Callsign, FlightId, FlightStatus, SessionEndedReason};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
use tokio::sync::broadcast;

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

fn str_to_status(s: &str) -> rusqlite::Result<FlightStatus> {
    match s {
        "open" => Ok(FlightStatus::Open),
        "closed" => Ok(FlightStatus::Closed),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "status".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

const FLIGHT_SELECT: &str = "SELECT f.id, f.callsign, pa.id, fs.status, fs.closed_at, f.title, f.charter, f.repo_json, f.effort, COALESCE(past.terminal, ''), fs.launched, fs.copy_json FROM flights f JOIN flight_state fs ON fs.flight_id = f.id JOIN agents pa ON pa.flight_id = f.id AND pa.kind = 'pilot' JOIN agent_state past ON past.agent_id = pa.id";

fn row_to_flight(r: &rusqlite::Row<'_>) -> rusqlite::Result<FlightRecord> {
    let status_s: String = r.get(3)?;
    let status = str_to_status(&status_s)?;
    let repo_s: String = r.get(7)?;
    let repo: PlaceRef = serde_json::from_str(&repo_s).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(7, rusqlite::types::Type::Text, Box::new(e))
    })?;
    let effort = r
        .get::<_, Option<String>>(8)?
        .map(|s| str_to_effort(&s))
        .transpose()?;
    let copy_s: String = r.get(11)?;
    let copy: WorkingCopyRecord = serde_json::from_str(&copy_s).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(11, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(FlightRecord {
        id: FlightId::new(r.get::<_, String>(0)?),
        callsign: Callsign::new(r.get::<_, String>(1)?),
        pilot_agent_id: AgentId::new(r.get::<_, String>(2)?),
        status,
        closed_at: r.get(4)?,
        title: r.get(5)?,
        charter: r.get(6)?,
        repo,
        effort,
        terminal: r.get(9)?,
        launched: r.get(10)?,
        copy,
    })
}

pub(crate) fn list_flights_conn(
    conn: &rusqlite::Connection,
    tower_id: &str,
) -> Result<Vec<FlightRecord>, StoreError> {
    list_flights_conn_filtered(conn, tower_id, false)
}

pub(crate) fn list_flights_conn_filtered(
    conn: &rusqlite::Connection,
    tower_id: &str,
    include_closed: bool,
) -> Result<Vec<FlightRecord>, StoreError> {
    let sql = if include_closed {
        format!(
            "{FLIGHT_SELECT} WHERE f.tower_id = ?1 ORDER BY fs.launched ASC, f.callsign ASC, f.rowid ASC"
        )
    } else {
        format!(
            "{FLIGHT_SELECT} WHERE f.tower_id = ?1 AND fs.status = 'open' ORDER BY fs.launched ASC, f.callsign ASC, f.rowid ASC"
        )
    };
    let mut stmt = conn.prepare(&sql).map_err(internal)?;
    stmt.query_map(params![tower_id], row_to_flight)
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)
}

pub fn list_flights(store: &Store, tower_id: &str) -> Result<Vec<FlightRecord>, StoreError> {
    list_flights_with_closed(store, tower_id, false)
}

pub fn list_flights_with_closed(
    store: &Store,
    tower_id: &str,
    include_closed: bool,
) -> Result<Vec<FlightRecord>, StoreError> {
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        list_flights_conn_filtered(conn, tower_id, include_closed)
    })
}

/// Resolves `{flight}` in `tower_id`: matches `flights.id` when `flight_ref` has `fl_`
/// shape (returning open or closed); otherwise matches the unique `open` flight by `callsign`.
pub(crate) fn resolve_flight_conn(
    conn: &rusqlite::Connection,
    tower_id: &str,
    flight_ref: &str,
) -> Result<Option<FlightRecord>, StoreError> {
    let sql = if crate::identifiers::is_flight_id_shape(flight_ref) {
        format!("{FLIGHT_SELECT} WHERE f.tower_id = ?1 AND f.id = ?2")
    } else {
        format!("{FLIGHT_SELECT} WHERE f.tower_id = ?1 AND f.callsign = ?2 AND fs.status = 'open'")
    };
    conn.query_row(&sql, params![tower_id, flight_ref], row_to_flight)
        .optional()
        .map_err(internal)
}

pub fn resolve_flight(
    store: &Store,
    tower_id: &str,
    flight_ref: &str,
) -> Result<Option<FlightRecord>, StoreError> {
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        resolve_flight_conn(conn, tower_id, flight_ref)
    })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum ExpectedTerminal<'a> {
    Any,
    None,
    Terminal(&'a str),
}

pub(super) fn parse_expected_terminal(
    raw: Option<&str>,
) -> Result<ExpectedTerminal<'_>, StoreError> {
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

/// Deletes the flight, revokes its pilot tokens, and ends its open plan.
pub fn delete_flight(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    flight_id: &str,
    expected_terminal: Option<&str>,
) -> Result<(Option<i64>, crate::auth::store::RevokedTokens), StoreError> {
    let expected = parse_expected_terminal(expected_terminal)?;
    let cfg = store.cfg();
    let at = now_ms();
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let Some(existing) = resolve_flight_conn(&tx, tower_id, flight_id)? else {
            return Err(StoreError::NotFound(format!(
                "flight '{flight_id}' not found in tower '{tower_id}'"
            )));
        };
        if existing.status == FlightStatus::Closed {
            return Err(StoreError::Conflict(format!(
                "flight '{}' is already closed",
                existing.id
            )));
        }
        let cur = existing.terminal.as_str();
        match expected {
            ExpectedTerminal::None => {
                return Err(StoreError::Conflict(format!(
                    "flight '{}' exists on terminal '{cur}'",
                    existing.id
                )));
            }
            ExpectedTerminal::Terminal(exp) if cur != exp => {
                return Err(StoreError::Conflict(format!(
                    "flight '{}' is on terminal '{cur}', expected '{exp}'",
                    existing.id
                )));
            }
            _ => {}
        }
        let mut agent_stmt = tx
            .prepare("SELECT id FROM agents WHERE flight_id = ?1")
            .map_err(internal)?;
        let agent_ids: Vec<AgentId> = agent_stmt
            .query_map(params![existing.id.as_str()], |r| {
                Ok(AgentId::new(r.get::<_, String>(0)?))
            })
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        drop(agent_stmt);
        let ended_sessions =
            end_sessions_for_agents_tx(&tx, &agent_ids, SessionEndedReason::Closed, at)?;
        let mut presence_events = Vec::with_capacity(ended_sessions.len());
        for row in &ended_sessions {
            presence_events.push(insert_presence_event(&tx, cfg, tower_id, row, at)?);
        }
        let revoked_tokens = crate::auth::store::revoke_flight_tokens_tx(&tx, &existing.id, at)?;
        let ended_plan = end_plan_of_closed_flight_tx(&tx, cfg, tower_id, &existing.id, at)?;
        tx.execute(
            "UPDATE flight_state SET status = 'closed', closed_at = ?2 WHERE flight_id = ?1",
            params![existing.id.as_str(), at],
        )
        .map_err(internal)?;
        tx.execute(
            "DELETE FROM controller_condition_acks WHERE flight_id = ?1",
            params![existing.id.as_str()],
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
                flight_id: existing.id,
                callsign: existing.callsign,
                removed: true,
            }),
        )?;
        tx.commit().map_err(internal)?;
        for ev in presence_events {
            let _ = events_tx.send(ev);
        }
        let ended_plan_id = ended_plan.map(|(plan_id, plan_event)| {
            let _ = events_tx.send(plan_event);
            plan_id
        });
        let _ = events_tx.send(event);
        Ok((ended_plan_id, revoked_tokens))
    })
}
