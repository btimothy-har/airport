//! Session resolution for compaction checkpoint creation.

use crate::checkpoints::store::{CheckpointCaller, ValidatedCreateRequest, parse_agent_kind_col};
use crate::store::{StoreError, internal};
use airport_protocol::{AgentId, AgentKind, FlightId, SessionId};
use rusqlite::{OptionalExtension, Transaction, params};

pub(crate) struct ResolvedSession {
    pub(crate) session_id: SessionId,
    pub(crate) agent_id: AgentId,
    pub(crate) agent_kind: AgentKind,
    pub(crate) flight_id: Option<FlightId>,
    pub(crate) flight_callsign: Option<String>,
    pub(crate) terminal: Option<String>,
    pub(crate) omp_session_id: Option<String>,
}

fn row_to_resolved_session(r: &rusqlite::Row<'_>) -> rusqlite::Result<ResolvedSession> {
    let agent_kind = parse_agent_kind_col(2, r.get(2)?)?;
    Ok(ResolvedSession {
        session_id: SessionId::new(r.get::<_, String>(0)?),
        agent_id: AgentId::new(r.get::<_, String>(1)?),
        agent_kind,
        flight_id: r.get::<_, Option<String>>(3)?.map(FlightId::new),
        flight_callsign: r.get(4)?,
        terminal: r.get(5)?,
        omp_session_id: r.get(6)?,
    })
}

fn fetch_session_by_id(
    tx: &Transaction<'_>,
    tower_id: &str,
    session_id: &SessionId,
) -> Result<Option<ResolvedSession>, StoreError> {
    tx.query_row(
        "SELECT s.id, a.id, a.kind, f.id, f.callsign, s.terminal, s.omp_session_id
         FROM sessions s
         JOIN agents a ON a.id = s.agent_id
         LEFT JOIN flights f ON f.id = a.flight_id
         WHERE s.id = ?1 AND a.tower_id = ?2",
        params![session_id.as_str(), tower_id],
        row_to_resolved_session,
    )
    .optional()
    .map_err(internal)
}

fn resolve_session_for_agent(
    tx: &Transaction<'_>,
    tower_id: &str,
    agent_id: &AgentId,
) -> Result<ResolvedSession, StoreError> {
    let current: Option<String> = tx
        .query_row(
            "SELECT current_session_id FROM agent_state WHERE agent_id = ?1",
            params![agent_id.as_str()],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?
        .flatten();
    if let Some(sid) = current
        && let Some(resolved) = fetch_session_by_id(tx, tower_id, &SessionId::new(sid))?
    {
        return Ok(resolved);
    }
    tx.query_row(
        "SELECT s.id, a.id, a.kind, f.id, f.callsign, s.terminal, s.omp_session_id
         FROM sessions s
         JOIN agents a ON a.id = s.agent_id
         LEFT JOIN flights f ON f.id = a.flight_id
         WHERE s.agent_id = ?1 AND a.tower_id = ?2
         ORDER BY s.started_at DESC, s.rowid DESC
         LIMIT 1",
        params![agent_id.as_str(), tower_id],
        row_to_resolved_session,
    )
    .optional()
    .map_err(internal)?
    .ok_or_else(|| StoreError::NotFound("agent has no session for checkpoint".into()))
}

fn check_caller_owns_agent(
    caller: CheckpointCaller<'_>,
    target: &AgentId,
    controller_msg: &str,
) -> Result<(), StoreError> {
    match caller {
        CheckpointCaller::Controller(own_agent) if target != own_agent => {
            Err(StoreError::Forbidden(controller_msg.into()))
        }
        CheckpointCaller::Pilot {
            agent_id: own_agent,
            ..
        } if target != own_agent => Err(StoreError::Forbidden(
            "pilots may only create checkpoints for their own flight".into(),
        )),
        _ => Ok(()),
    }
}

pub(crate) fn resolve_checkpoint_session(
    tx: &Transaction<'_>,
    tower_id: &str,
    caller: CheckpointCaller<'_>,
    req: &ValidatedCreateRequest,
) -> Result<ResolvedSession, StoreError> {
    if let Some(aid) = &req.agent_id {
        check_caller_owns_agent(
            caller,
            aid,
            "controller checkpoints must reference this tower's controller agent",
        )?;
    }
    if let Some(sid) = &req.session_id {
        let resolved = fetch_session_by_id(tx, tower_id, sid)?.ok_or_else(|| {
            StoreError::NotFound(format!(
                "session '{}' not found for tower '{tower_id}'",
                sid.as_str()
            ))
        })?;
        check_caller_owns_agent(
            caller,
            &resolved.agent_id,
            "controller checkpoints must reference this tower's controller session",
        )?;
        return Ok(resolved);
    }
    match caller {
        CheckpointCaller::Controller(own_agent) => {
            resolve_session_for_agent(tx, tower_id, own_agent)
        }
        CheckpointCaller::Pilot {
            agent_id: own_agent,
            ..
        } => resolve_session_for_agent(tx, tower_id, own_agent),
    }
}
