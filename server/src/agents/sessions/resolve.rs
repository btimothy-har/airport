//! Agent and session-key resolution helpers for session routes and storage.

use crate::agents::sessions::contract::AgentId;
use crate::identifiers::is_session_id_shape;
use crate::store::{Store, StoreError, internal};
use airport_protocol::AgentKind;
use rusqlite::{Connection, OptionalExtension, params};

pub(crate) struct ResolvedAgent {
    pub(crate) id: AgentId,
    pub(crate) kind: AgentKind,
    pub(crate) flight_id: Option<String>,
    pub(crate) flight_status: Option<String>,
}

pub(crate) struct CallerPilot {
    pub(crate) agent_id: AgentId,
    pub(crate) callsign: String,
}

pub(crate) fn parse_pilot_key<'a>(tower_id: &str, key: &'a str) -> Option<(&'a str, &'a str)> {
    let rest = key.strip_prefix(tower_id)?.strip_prefix('/')?;
    let (callsign, term) = rest.split_once('@')?;
    (!callsign.is_empty() && !callsign.contains('/')).then_some((callsign, term))
}

pub(crate) fn resolve_caller_open_pilot(
    store: &Store,
    tower_id: &str,
    flight_ref: &str,
) -> Result<Option<CallerPilot>, StoreError> {
    store.with_conn(|conn| {
        let sql = if crate::identifiers::is_flight_id_shape(flight_ref) {
            "SELECT a.id, f.callsign FROM agents a
             JOIN flights f ON f.id = a.flight_id
             JOIN flight_state fs ON fs.flight_id = f.id
             WHERE a.tower_id = ?1 AND a.kind = 'pilot' AND f.id = ?2 AND fs.status = 'open'"
        } else {
            "SELECT a.id, f.callsign FROM agents a
             JOIN flights f ON f.id = a.flight_id
             JOIN flight_state fs ON fs.flight_id = f.id
             WHERE a.tower_id = ?1 AND a.kind = 'pilot' AND f.callsign = ?2 AND fs.status = 'open'"
        };
        conn.query_row(sql, params![tower_id, flight_ref], |r| {
            Ok(CallerPilot {
                agent_id: AgentId::new(r.get::<_, String>(0)?),
                callsign: r.get(1)?,
            })
        })
        .optional()
        .map_err(internal)
    })
}

pub(crate) fn resolve_session_target_agent_id(
    store: &Store,
    tower_id: &str,
    session_ref: &str,
) -> Result<Option<AgentId>, StoreError> {
    store.with_conn(|conn| {
        if is_session_id_shape(session_ref) {
            conn.query_row(
                "SELECT s.agent_id FROM sessions s
                 JOIN agents a ON a.id = s.agent_id
                 WHERE s.id = ?1 AND a.tower_id = ?2",
                params![session_ref, tower_id],
                |r| Ok(AgentId::new(r.get::<_, String>(0)?)),
            )
            .optional()
            .map_err(internal)
        } else {
            Ok(resolve_agent_by_key_conn(conn, tower_id, session_ref)?.map(|a| a.id))
        }
    })
}

pub(crate) fn resolve_agent_by_id_conn(
    conn: &Connection,
    tower_id: &str,
    agent_id: &AgentId,
) -> Result<ResolvedAgent, StoreError> {
    let row: Option<(String, String, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT a.tower_id, a.kind, a.flight_id, fs.status
             FROM agents a LEFT JOIN flight_state fs ON fs.flight_id = a.flight_id
             WHERE a.id = ?1",
            params![agent_id.as_str()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)),
        )
        .optional()
        .map_err(internal)?;
    let Some((row_tower, kind_s, flight_id, flight_status)) = row else {
        return Err(StoreError::NotFound(format!(
            "agent '{agent_id}' not found"
        )));
    };
    if row_tower != tower_id {
        return Err(StoreError::BadRequest(format!(
            "agent '{agent_id}' does not belong to tower '{tower_id}'"
        )));
    }
    let kind = AgentKind::parse(&kind_s)
        .ok_or_else(|| internal(format!("invalid agent kind '{kind_s}'")))?;
    Ok(ResolvedAgent {
        id: agent_id.clone(),
        kind,
        flight_id,
        flight_status,
    })
}

pub(crate) fn resolve_agent_by_key_conn(
    conn: &Connection,
    tower_id: &str,
    key: &str,
) -> Result<Option<ResolvedAgent>, StoreError> {
    if key == format!("controller:{tower_id}") {
        let id: Option<String> = conn
            .query_row(
                "SELECT id FROM agents WHERE tower_id = ?1 AND kind = 'controller'",
                params![tower_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        return Ok(id.map(|id| ResolvedAgent {
            id: AgentId::new(id),
            kind: AgentKind::Controller,
            flight_id: None,
            flight_status: None,
        }));
    }
    if let Some(checker_id) = key.strip_prefix(&format!("{tower_id}/checker/")) {
        let row: Option<(String, Option<String>, Option<String>)> = conn
            .query_row(
                "SELECT a.id, a.flight_id, fs.status FROM agents a
                 LEFT JOIN flight_state fs ON fs.flight_id = a.flight_id
                 WHERE a.id = ?1 AND a.tower_id = ?2 AND a.kind = 'checker'",
                params![checker_id, tower_id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(internal)?;
        return Ok(row.map(|(id, flight_id, flight_status)| ResolvedAgent {
            id: AgentId::new(id),
            kind: AgentKind::Checker,
            flight_id,
            flight_status,
        }));
    }
    if let Some((callsign, _term)) = parse_pilot_key(tower_id, key) {
        let row: Option<(String, String, String)> = conn
            .query_row(
                "SELECT a.id, f.id, fs.status FROM flights f
                 JOIN flight_state fs ON fs.flight_id = f.id
                 JOIN agents a ON a.flight_id = f.id AND a.kind = 'pilot'
                 WHERE f.tower_id = ?1 AND f.callsign = ?2
                 ORDER BY CASE WHEN fs.status = 'open' THEN 0 ELSE 1 END, f.created_at DESC, f.rowid DESC
                 LIMIT 1",
                params![tower_id, callsign],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(internal)?;
        return Ok(row.map(|(id, flight_id, flight_status)| ResolvedAgent {
            id: AgentId::new(id),
            kind: AgentKind::Pilot,
            flight_id: Some(flight_id),
            flight_status: Some(flight_status),
        }));
    }
    Ok(None)
}
