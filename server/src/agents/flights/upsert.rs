//! Flight creation and in-place state upsert.

use crate::agents::flights::contract::{
    FlightEffort, FlightEventData, FlightRecord, UpsertFlightRequest,
};
use crate::agents::flights::store::{
    ExpectedTerminal, parse_expected_terminal, resolve_flight_conn,
};
use crate::agents::identities::store::ensure_pilot_agent_tx;
use crate::agents::towers::store::require_active_tower;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::events::insert_event_tx;
use crate::identifiers::{format_flight_label, validate_tower_identifier};
use crate::store::{Store, StoreError, internal, now_ms};
use airport_protocol::{FlightId, FlightStatus};
use rusqlite::OptionalExtension;
use rusqlite::{TransactionBehavior, params};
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

fn validate_flight_body(
    tower_id: &str,
    req: &UpsertFlightRequest,
) -> Result<(String, String, Option<&'static str>), StoreError> {
    validate_tower_identifier("tower id", tower_id).map_err(StoreError::BadRequest)?;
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
    Ok((repo_json, copy_json, effort_str))
}

pub fn create_flight(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    req: UpsertFlightRequest,
    pre_minted_id: Option<FlightId>,
) -> Result<FlightRecord, StoreError> {
    if !is_valid_flight_id(req.callsign.as_str()) {
        return Err(StoreError::BadRequest(format!(
            "invalid flight callsign '{}'",
            req.callsign
        )));
    }
    let (repo_json, copy_json, effort_str) = validate_flight_body(tower_id, &req)?;
    let cfg = store.cfg();
    let at = now_ms();
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        require_active_tower(&tx, tower_id)?;
        let existing: Option<(String, String)> = tx
            .query_row(
                "SELECT f.id, ast.terminal
                 FROM flights f
                 JOIN flight_state fs ON fs.flight_id = f.id AND fs.status = 'open'
                 JOIN agents a ON a.flight_id = f.id AND a.kind = 'pilot'
                 JOIN agent_state ast ON ast.agent_id = a.id
                 WHERE f.tower_id = ?1 AND f.callsign = ?2",
                params![tower_id, req.callsign.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(internal)?;
        if let Some((id, cur)) = existing {
            return Err(StoreError::Conflict(format!(
                "flight {} already exists on terminal '{cur}'",
                format_flight_label(&req.callsign, &FlightId::new(id))
            )));
        }
        let minted_id = match pre_minted_id {
            Some(id) => id,
            None => crate::identifiers::mint_flight_id()?,
        };
        tx.execute(
            "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, effort, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                minted_id.as_str(),
                tower_id,
                req.callsign.as_str(),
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
        let saved = FlightRecord {
            id: minted_id,
            callsign: req.callsign,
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

pub fn upsert_flight(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    flight_id: &FlightId,
    req: UpsertFlightRequest,
    expected_terminal: Option<&str>,
) -> Result<FlightRecord, StoreError> {
    let expected = parse_expected_terminal(expected_terminal)?;
    let (_repo_json, copy_json, _effort_str) = validate_flight_body(tower_id, &req)?;
    let cfg = store.cfg();
    let at = now_ms();

    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        require_active_tower(&tx, tower_id)?;
        let Some(cur) = resolve_flight_conn(&tx, tower_id, flight_id)? else {
            return Err(StoreError::NotFound(format!(
                "flight '{flight_id}' not found in tower '{tower_id}'"
            )));
        };
        let flight_label = format_flight_label(&cur.callsign, &cur.id);
        if cur.status == FlightStatus::Closed {
            return Err(StoreError::Conflict(format!(
                "flight {flight_label} is closed"
            )));
        }
        match expected {
            ExpectedTerminal::None => {
                return Err(StoreError::Conflict(format!(
                    "flight {flight_label} already exists on terminal '{}'",
                    cur.terminal
                )));
            }
            ExpectedTerminal::Terminal(exp) if cur.terminal != exp => {
                return Err(StoreError::Conflict(format!(
                    "flight {flight_label} is on terminal '{}', expected '{exp}'",
                    cur.terminal
                )));
            }
            _ => {}
        }
        if cur.callsign != req.callsign
            || cur.title != req.title
            || cur.charter != req.charter
            || cur.repo != req.repo
            || cur.effort != req.effort
        {
            return Err(StoreError::Conflict(format!(
                "flight {flight_label} identity fields (callsign, title, charter, repo, effort) are immutable"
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
        let saved = FlightRecord {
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
