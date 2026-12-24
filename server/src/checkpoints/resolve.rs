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

fn is_controller_session_key(tower_id: &str, sk: &str) -> bool {
    sk == format!("controller:{tower_id}")
}

fn parse_pilot_session_key<'a>(tower_id: &str, sk: &'a str) -> Option<(&'a str, &'a str)> {
    let rest = sk.strip_prefix(tower_id)?.strip_prefix('/')?;
    let (callsign, terminal) = rest.split_once('@')?;
    if callsign.is_empty() || terminal.is_empty() {
        return None;
    }
    Some((callsign, terminal))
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

pub(crate) fn resolve_checkpoint_session(
    tx: &Transaction<'_>,
    tower_id: &str,
    caller: CheckpointCaller<'_>,
    req: &ValidatedCreateRequest,
) -> Result<ResolvedSession, StoreError> {
    if let Some(sid) = &req.session_id {
        let resolved = fetch_session_by_id(tx, tower_id, sid)?.ok_or_else(|| {
            StoreError::NotFound(format!(
                "session '{}' not found for tower '{tower_id}'",
                sid.as_str()
            ))
        })?;
        match caller {
            CheckpointCaller::Controller(own_agent) if &resolved.agent_id != own_agent => {
                return Err(StoreError::Forbidden(
                    "controller checkpoints must reference this tower's controller session".into(),
                ));
            }
            CheckpointCaller::Pilot {
                agent_id: own_agent,
                ..
            } if &resolved.agent_id != own_agent => {
                return Err(StoreError::Forbidden(
                    "pilots may only create checkpoints for their own flight".into(),
                ));
            }
            _ => {}
        }
        return Ok(resolved);
    }

    if let Some(sk) = &req.session_key {
        if is_controller_session_key(tower_id, sk) {
            return match caller {
                CheckpointCaller::Controller(aid) => resolve_session_for_agent(tx, tower_id, aid),
                CheckpointCaller::Pilot { .. } => Err(StoreError::Forbidden(
                    "pilot checkpoints must use their own flight session_key".into(),
                )),
            };
        }
        if let Some((callsign, key_terminal)) = parse_pilot_session_key(tower_id, sk) {
            let agent_id = match caller {
                CheckpointCaller::Controller(_) => {
                    return Err(StoreError::Forbidden(
                        "controller checkpoints must use this tower's controller session_key"
                            .into(),
                    ));
                }
                CheckpointCaller::Pilot {
                    agent_id: own_agent,
                    ..
                } => own_agent,
            };
            let resolved = resolve_session_for_agent(tx, tower_id, agent_id)?;
            if resolved.flight_callsign.as_deref() != Some(callsign) {
                return Err(StoreError::Forbidden(
                    "pilot checkpoints must use their own flight session_key".into(),
                ));
            }
            if resolved.terminal.as_deref() != Some(key_terminal) {
                return Err(StoreError::NotFound(format!(
                    "session '{sk}' not found for tower '{tower_id}'"
                )));
            }
            return Ok(resolved);
        }
        return match caller {
            CheckpointCaller::Controller(_) => Err(StoreError::Forbidden(
                "controller checkpoints must use this tower's controller session_key".into(),
            )),
            CheckpointCaller::Pilot { .. } => Err(StoreError::Forbidden(
                "pilot checkpoints must use their own flight session_key".into(),
            )),
        };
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
