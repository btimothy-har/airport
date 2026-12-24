//! Agent resolution helpers for session routes and storage.

use crate::agents::sessions::contract::AgentId;
use crate::store::{Store, StoreError, internal};
use airport_protocol::AgentKind;
use rusqlite::{Connection, OptionalExtension, params};

pub(crate) struct ResolvedAgent {
    pub(crate) id: AgentId,
    pub(crate) kind: AgentKind,
    pub(crate) flight_id: Option<String>,
    pub(crate) flight_status: Option<String>,
}

pub(crate) fn validate_agent_id(agent_id: &AgentId) -> Result<(), StoreError> {
    if crate::identifiers::is_agent_id_shape(agent_id.as_str()) {
        Ok(())
    } else {
        Err(StoreError::BadRequest(format!(
            "'{}' is not an agent id (ag_ and 16 hex digits)",
            agent_id.as_str()
        )))
    }
}

pub(crate) fn resolve_caller_open_pilot(
    store: &Store,
    tower_id: &str,
    flight_id: &airport_protocol::FlightId,
) -> Result<Option<AgentId>, StoreError> {
    store.with_conn(|conn| {
        conn.query_row(
            "SELECT a.id FROM agents a
             JOIN flights f ON f.id = a.flight_id
             JOIN flight_state fs ON fs.flight_id = f.id
             WHERE a.tower_id = ?1 AND a.kind = 'pilot' AND f.id = ?2 AND fs.status = 'open'",
            params![tower_id, flight_id.as_str()],
            |r| Ok(AgentId::new(r.get::<_, String>(0)?)),
        )
        .optional()
        .map_err(internal)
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
