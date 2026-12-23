//! Thin compatibility facade and presence helpers delegating to `log_store`.

use crate::agents::flights::{FlightRecord, FlightView};
use crate::agents::sessions::contract::{
    AgentId, RegisterSessionRequest, SessionEndedReason, SessionId, SessionPresence,
    SessionPresenceEventData, SessionView,
};
use crate::agents::sessions::{log_store, register, resolve};
use crate::agents::towers::TowerView;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::events::insert_event_tx;
use crate::store::{Store, StoreConfig, StoreError, internal};
use airport_protocol::{AgentKind, Tower};
use rusqlite::{OptionalExtension, Transaction, params};
use std::collections::HashMap;
use tokio::sync::broadcast;

pub use crate::agents::sessions::log_store::update_session;
pub(crate) use crate::agents::sessions::log_store::{
    end_sessions_for_agents_tx, mark_terminal_sessions_ended,
};

pub(crate) fn project_session_key(
    tower_id: &str,
    kind: AgentKind,
    callsign: Option<&str>,
    agent_id: &AgentId,
    terminal: Option<&str>,
) -> String {
    match kind {
        AgentKind::Controller => format!("controller:{tower_id}"),
        AgentKind::Pilot => format!(
            "{tower_id}/{}@{}",
            callsign.unwrap_or(""),
            terminal.unwrap_or("")
        ),
        AgentKind::Checker => format!("{tower_id}/checker/{agent_id}"),
    }
}

pub(crate) fn reason_to_str(reason: SessionEndedReason) -> &'static str {
    match reason {
        SessionEndedReason::ProcessGone => "process_gone",
        SessionEndedReason::Replaced => "replaced",
        SessionEndedReason::Closed => "closed",
        SessionEndedReason::TowerEnded => "tower_ended",
    }
}

pub(crate) fn str_to_reason(s: &str) -> rusqlite::Result<SessionEndedReason> {
    match s {
        "process_gone" => Ok(SessionEndedReason::ProcessGone),
        "replaced" => Ok(SessionEndedReason::Replaced),
        "closed" => Ok(SessionEndedReason::Closed),
        "tower_ended" => Ok(SessionEndedReason::TowerEnded),
        _ => Err(rusqlite::Error::InvalidColumnType(
            12,
            "ended_reason".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

pub(crate) fn find_live_session_by_key_tx(
    tx: &Transaction<'_>,
    tower_id: &str,
    session_key: &str,
) -> Result<Option<(Option<String>, i64)>, StoreError> {
    let Some(agent) = resolve::resolve_agent_by_key_conn(tx, tower_id, session_key)? else {
        return Ok(None);
    };
    let row: Option<(String, Option<String>, i64)> = tx
        .query_row(
            "SELECT id, terminal, started_at FROM sessions WHERE agent_id = ?1 AND ended_at IS NULL",
            params![agent.id.as_str()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(internal)?;
    let Some((sid, terminal, started_at)) = row else {
        return Ok(None);
    };
    let view = log_store::load_session_view_conn(tx, &SessionId::new(sid))?;
    Ok((view.key == session_key).then_some((terminal, started_at)))
}
pub fn validate_run_id(raw: Option<String>) -> Result<Option<String>, StoreError> {
    match raw {
        None => Ok(None),
        Some(s) => {
            let trimmed = s.trim();
            if trimmed.is_empty() || trimmed.len() > 128 || trimmed.chars().any(char::is_whitespace)
            {
                return Err(StoreError::BadRequest(
                    "run_id must be 1 to 128 non-whitespace characters".into(),
                ));
            }
            Ok(Some(trimmed.to_string()))
        }
    }
}

pub(crate) fn insert_presence_event(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    tower_id: &str,
    view: &SessionView,
    at: i64,
) -> Result<ServerEvent, StoreError> {
    let (flight_id, callsign): (
        Option<airport_protocol::FlightId>,
        Option<airport_protocol::Callsign>,
    ) = tx
        .query_row(
            "SELECT a.flight_id, f.callsign
             FROM agents a
             LEFT JOIN flights f ON f.id = a.flight_id
             WHERE a.id = ?1",
            params![view.agent_id.as_str()],
            |r| {
                Ok((
                    r.get::<_, Option<String>>(0)?
                        .map(airport_protocol::FlightId::new),
                    r.get::<_, Option<String>>(1)?
                        .map(airport_protocol::Callsign::new),
                ))
            },
        )
        .optional()
        .map_err(internal)?
        .unwrap_or((None, None));
    insert_event_tx(
        tx,
        cfg,
        EventType::SessionPresenceUpdated,
        Some(tower_id.to_string()),
        at,
        ServerEventData::SessionPresenceUpdated(SessionPresenceEventData {
            tower_id: tower_id.to_string(),
            agent_id: view.agent_id.clone(),
            session_id: view.id.clone(),
            flight_id,
            callsign,
            session_key: view.key.clone(),
            terminal: view.terminal.clone().unwrap_or_default(),
            run_id: view.run_id.clone(),
            presence: view.presence,
            ended_reason: view.ended_reason,
        }),
    )
}

pub fn list_sessions(
    store: &Store,
    tower_id: &str,
    prefix: Option<&str>,
) -> Result<Vec<SessionView>, StoreError> {
    let mut rows = log_store::list_sessions(store, tower_id, None, prefix, true)?;
    rows.reverse();
    Ok(rows)
}

pub fn register_session(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    req: RegisterSessionRequest,
) -> Result<(SessionView, Option<String>, bool), StoreError> {
    register::register_session(store, events_tx, tower_id, req)
}

pub fn check_sse_session_run(
    store: &Store,
    tower_id: &str,
    session_key: &str,
    req_run_id: Option<&str>,
) -> Result<Option<String>, StoreError> {
    store.with_conn(|conn| {
        let Some(agent) = resolve::resolve_agent_by_key_conn(conn, tower_id, session_key)? else {
            return Ok(None);
        };
        let live_run: Option<String> = conn
            .query_row(
                "SELECT run_id FROM sessions WHERE agent_id = ?1 AND ended_at IS NULL",
                params![agent.id.as_str()],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        let Some(run_id) = live_run else {
            let has_ended: bool = conn
                .query_row(
                    "SELECT 1 FROM sessions WHERE agent_id = ?1 LIMIT 1",
                    params![agent.id.as_str()],
                    |_| Ok(()),
                )
                .optional()
                .map_err(internal)?
                .is_some();
            if has_ended {
                return Err(StoreError::Conflict("session run has ended".into()));
            }
            return Ok(None);
        };
        if let Some(r) = req_run_id
            && r != run_id
        {
            return Err(StoreError::Conflict("stale session run".into()));
        }
        Ok(Some(run_id))
    })
}

pub fn attach_flight_presence(
    store: &Store,
    tower_id: &str,
    flights: Vec<FlightRecord>,
) -> Result<Vec<FlightView>, StoreError> {
    if flights.is_empty() {
        return Ok(Vec::new());
    }
    let map: HashMap<String, (SessionPresence, String, Option<i64>)> = store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT s.agent_id, s.run_id, s.started_at, s.ended_at
                 FROM sessions s
                 JOIN agents a ON a.id = s.agent_id
                 WHERE a.tower_id = ?1 AND a.kind = 'pilot'
                 ORDER BY CASE WHEN s.ended_at IS NULL THEN 1 ELSE 0 END ASC,
                          s.started_at ASC, s.id ASC",
            )
            .map_err(internal)?;
        let mut out = HashMap::new();
        for row in stmt
            .query_map(params![tower_id], |r| {
                let agent_id: String = r.get(0)?;
                let run_id: String = r.get(1)?;
                let started_at: i64 = r.get(2)?;
                let ended_at: Option<i64> = r.get(3)?;
                let presence = if ended_at.is_some() {
                    SessionPresence::Ended
                } else {
                    SessionPresence::Live
                };
                Ok((
                    agent_id,
                    (presence, run_id, Some(ended_at.unwrap_or(started_at))),
                ))
            })
            .map_err(internal)?
        {
            let (agent_id, info) = row.map_err(internal)?;
            out.insert(agent_id, info);
        }
        Ok(out)
    })?;
    Ok(flights
        .into_iter()
        .map(|flight| match map.get(flight.pilot_agent_id.as_str()) {
            Some((presence, run_id, presence_changed_at)) => FlightView {
                flight,
                presence: Some(*presence),
                run_id: Some(run_id.clone()),
                presence_changed_at: *presence_changed_at,
            },
            None => FlightView {
                flight,
                presence: None,
                run_id: None,
                presence_changed_at: None,
            },
        })
        .collect())
}

pub fn attach_tower_presence(
    store: &Store,
    towers: Vec<Tower>,
) -> Result<Vec<TowerView>, StoreError> {
    if towers.is_empty() {
        return Ok(Vec::new());
    }
    let map: HashMap<String, SessionPresence> = store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT a.tower_id, s.present,
                        EXISTS(SELECT 1 FROM sessions sess WHERE sess.agent_id = a.id)
                 FROM agents a
                 JOIN agent_state s ON s.agent_id = a.id
                 WHERE a.kind = 'controller'",
            )
            .map_err(internal)?;
        let mut out = HashMap::new();
        for row in stmt
            .query_map([], |r| {
                let tower_id: String = r.get(0)?;
                let present: i64 = r.get(1)?;
                let has_session: i64 = r.get(2)?;
                Ok((tower_id, present != 0, has_session != 0))
            })
            .map_err(internal)?
        {
            let (tower_id, present, has_session) = row.map_err(internal)?;
            if present {
                out.insert(tower_id, SessionPresence::Live);
            } else if has_session {
                out.insert(tower_id, SessionPresence::Ended);
            }
        }
        Ok(out)
    })?;
    Ok(towers
        .into_iter()
        .map(|tower| {
            let controller_presence = map.get(&tower.id).copied();
            TowerView {
                tower,
                controller_presence,
            }
        })
        .collect())
}

pub fn attach_single_tower_presence(store: &Store, tower: Tower) -> Result<TowerView, StoreError> {
    let mut out = attach_tower_presence(store, vec![tower])?;
    Ok(out.pop().unwrap())
}
