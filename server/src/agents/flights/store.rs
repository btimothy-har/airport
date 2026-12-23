use crate::agents::flights::contract::{
    FlightEffort, FlightEventData, FlightRecord, PlaceRef, UpsertFlightRequest, WorkingCopyRecord,
};
use crate::agents::identities::store::ensure_pilot_agent_tx;
use crate::agents::sessions::store::{end_sessions_for_agents_tx, insert_presence_event};
use crate::agents::towers::store::{require_active_tower, require_tower};
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::events::insert_event_tx;
use crate::identifiers::validate_tower_identifier;
use crate::plans::store::end_plan_of_closed_flight_tx;
use crate::store::{Store, StoreError, internal, now_ms};
use airport_protocol::{AgentId, Callsign, FlightId, FlightStatus, SessionEndedReason};
use rusqlite::{OptionalExtension, TransactionBehavior, params};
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
            "{FLIGHT_SELECT} WHERE f.tower_id = ?1 ORDER BY fs.launched ASC, f.callsign ASC, f.id ASC"
        )
    } else {
        format!(
            "{FLIGHT_SELECT} WHERE f.tower_id = ?1 AND fs.status = 'open' ORDER BY fs.launched ASC, f.callsign ASC, f.id ASC"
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
    req: UpsertFlightRequest,
    expected_terminal: Option<&str>,
) -> Result<FlightRecord, StoreError> {
    upsert_flight_with_id(
        store,
        events_tx,
        tower_id,
        flight_id,
        req,
        expected_terminal,
        None,
    )
}

pub fn upsert_flight_with_id(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    flight_id: &str,
    req: UpsertFlightRequest,
    expected_terminal: Option<&str>,
    pre_minted_id: Option<FlightId>,
) -> Result<FlightRecord, StoreError> {
    validate_tower_identifier("tower id", tower_id).map_err(StoreError::BadRequest)?;
    let expected = parse_expected_terminal(expected_terminal)?;
    let by_flight_id = crate::identifiers::is_flight_id_shape(flight_id);
    if !by_flight_id {
        if !req.callsign.as_str().is_empty() && req.callsign.as_str() != flight_id {
            return Err(StoreError::BadRequest(
                "flight callsign in body must match path".into(),
            ));
        }
        if !is_valid_flight_id(flight_id) {
            return Err(StoreError::BadRequest(format!(
                "invalid flight callsign '{flight_id}'"
            )));
        }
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
        let existing = resolve_flight_conn(&tx, tower_id, flight_id)?;
        if by_flight_id && existing.is_none() {
            return Err(StoreError::NotFound(format!(
                "flight '{flight_id}' not found in tower '{tower_id}'"
            )));
        }
        if let Some(cur) = &existing
            && cur.status == FlightStatus::Closed
        {
            return Err(StoreError::Conflict(format!(
                "flight '{}' is closed",
                cur.id
            )));
        }
        let current_terminal = existing.as_ref().map(|f| f.terminal.clone());
        match (expected, current_terminal.as_deref()) {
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
        let saved = if let Some(cur) = existing {
            if cur.callsign != req.callsign
                || cur.title != req.title
                || cur.charter != req.charter
                || cur.repo != req.repo
                || cur.effort != req.effort
            {
                return Err(StoreError::Conflict(format!(
                    "flight '{}' identity fields (callsign, title, charter, repo, effort) are immutable",
                    cur.id
                )));
            }
            tx.execute(
                "UPDATE flight_state
                 SET copy_json = ?2, launched = ?3
                 WHERE flight_id = ?1",
                params![cur.id.as_str(), copy_json, req.launched],
            )
            .map_err(internal)?;
            if req.terminal != cur.terminal {
                tx.execute(
                    "DELETE FROM controller_condition_acks WHERE flight_id = ?1",
                    params![cur.id.as_str()],
                )
                .map_err(internal)?;
            }
            let pilot_agent_id =
                ensure_pilot_agent_tx(&tx, tower_id, &cur.id, &req.terminal, req.launched)?;
            FlightRecord {
                id: cur.id,
                callsign: cur.callsign,
                pilot_agent_id,
                status: FlightStatus::Open,
                closed_at: None,
                title: cur.title,
                charter: cur.charter,
                repo: cur.repo,
                effort: cur.effort,
                terminal: req.terminal,
                launched: req.launched,
                copy: req.copy,
            }
        } else {
            let minted_id = match pre_minted_id {
                Some(id) => id,
                None => crate::identifiers::mint_flight_id()?,
            };
            let callsign = Callsign::new(flight_id);
            tx.execute(
                "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, effort, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    minted_id.as_str(),
                    tower_id,
                    callsign.as_str(),
                    req.title,
                    req.charter,
                    repo_json,
                    effort_str,
                    at,
                ],
            )
            .map_err(internal)?;
            tx.execute(
                "INSERT INTO flight_state (flight_id, status, copy_json, launched, closed_at)
                 VALUES (?1, 'open', ?2, ?3, NULL)",
                params![minted_id.as_str(), copy_json, req.launched],
            )
            .map_err(internal)?;
            let pilot_agent_id =
                ensure_pilot_agent_tx(&tx, tower_id, &minted_id, &req.terminal, req.launched)?;
            FlightRecord {
                id: minted_id,
                callsign,
                pilot_agent_id,
                status: FlightStatus::Open,
                closed_at: None,
                title: req.title,
                charter: req.charter,
                repo: req.repo,
                effort: req.effort,
                terminal: req.terminal,
                launched: req.launched,
                copy: req.copy,
            }
        };
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::FlightUpdated,
            Some(tower_id.to_string()),
            at,
            ServerEventData::FlightUpdated(FlightEventData {
                tower_id: tower_id.to_string(),
                flight_id: saved.id.clone(),
                callsign: saved.callsign.clone(),
                removed: false,
            }),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(saved)
    })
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
