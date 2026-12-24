//! Append-only session run storage backed by `sessions` and `agents`.

use crate::agents::sessions::contract::{
    AgentId, SessionEndedReason, SessionId, SessionPresence, SessionView,
};
use crate::agents::sessions::store::{project_session_key, reason_to_str, str_to_reason};
use crate::agents::towers::store::require_tower;
use crate::store::{Store, StoreError, internal};
use airport_protocol::{AgentKind, Callsign, FlightId};
use rusqlite::{Connection, ErrorCode, OptionalExtension, Transaction, params};

const SESSION_VIEW_SELECT: &str = "
    SELECT s.id, s.agent_id, a.tower_id, a.kind, f.callsign,
           s.terminal, s.worktree, s.omp_session_id, s.transcript_path,
           s.run_id, s.started_at, s.ended_at, s.ended_reason
    FROM sessions s
    JOIN agents a ON a.id = s.agent_id
    LEFT JOIN flights f ON f.id = a.flight_id
";

fn row_to_session_view(r: &rusqlite::Row<'_>) -> rusqlite::Result<SessionView> {
    let id = SessionId::new(r.get::<_, String>(0)?);
    let agent_id = AgentId::new(r.get::<_, String>(1)?);
    let tower_id: String = r.get(2)?;
    let kind_s: String = r.get(3)?;
    let kind = AgentKind::parse(&kind_s).ok_or_else(|| {
        rusqlite::Error::InvalidColumnType(3, "kind".into(), rusqlite::types::Type::Text)
    })?;
    let callsign: Option<String> = r.get(4)?;
    let terminal: Option<String> = r.get(5)?;
    let started_at: i64 = r.get(10)?;
    let ended_at: Option<i64> = r.get(11)?;
    let reason_s: Option<String> = r.get(12)?;
    let key = project_session_key(
        &tower_id,
        kind,
        callsign.as_deref(),
        &agent_id,
        terminal.as_deref(),
    );
    let presence = if ended_at.is_some() {
        SessionPresence::Ended
    } else {
        SessionPresence::Live
    };
    Ok(SessionView {
        id,
        agent_id,
        key,
        terminal,
        worktree: r.get(6)?,
        omp_session_id: r.get(7)?,
        transcript_path: r.get(8)?,
        run_id: r.get(9)?,
        started_at,
        ended_at,
        presence,
        presence_changed_at: Some(ended_at.unwrap_or(started_at)),
        ended_reason: reason_s.as_deref().map(str_to_reason).transpose()?,
    })
}

pub(crate) fn load_session_view_conn(
    conn: &Connection,
    id: &SessionId,
) -> Result<SessionView, StoreError> {
    conn.query_row(
        &format!("{SESSION_VIEW_SELECT} WHERE s.id = ?1"),
        params![id.as_str()],
        row_to_session_view,
    )
    .map_err(internal)
}

pub(crate) fn map_session_write_err(err: rusqlite::Error) -> StoreError {
    match err {
        rusqlite::Error::SqliteFailure(f, _)
            if matches!(f.code, ErrorCode::ConstraintViolation) =>
        {
            StoreError::Conflict(
                "omp_session_id is already registered to another live session".into(),
            )
        }
        other => internal(other),
    }
}

pub(crate) fn validate_non_empty(label: &str, val: Option<&str>) -> Result<(), StoreError> {
    if val.is_some_and(|s| s.trim().is_empty()) {
        return Err(StoreError::BadRequest(format!("{label} must be non-empty")));
    }
    Ok(())
}

pub fn list_sessions(
    store: &Store,
    tower_id: &str,
    agent_id: Option<&AgentId>,
    flight_id: Option<&FlightId>,
    include_ended: bool,
) -> Result<Vec<SessionView>, StoreError> {
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        let mut stmt = conn
            .prepare(&format!(
                "{SESSION_VIEW_SELECT}
                 WHERE a.tower_id = ?1
                   AND (?2 IS NULL OR s.agent_id = ?2)
                   AND (?3 IS NULL OR a.flight_id = ?3)
                   AND (?4 = 1 OR s.ended_at IS NULL)
                 ORDER BY s.started_at ASC, s.rowid ASC"
            ))
            .map_err(internal)?;
        stmt.query_map(
            params![
                tower_id,
                agent_id.map(AgentId::as_str),
                flight_id.map(FlightId::as_str),
                i64::from(include_ended)
            ],
            row_to_session_view,
        )
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)
    })
}

pub(crate) fn list_pilot_sessions_for_tower(
    store: &Store,
    tower_id: &str,
) -> Result<Vec<(SessionView, FlightId, Callsign)>, StoreError> {
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        let mut stmt = conn
            .prepare(
                "SELECT s.id, s.agent_id, a.tower_id, a.kind, f.callsign,
                        s.terminal, s.worktree, s.omp_session_id, s.transcript_path,
                        s.run_id, s.started_at, s.ended_at, s.ended_reason,
                        a.flight_id
                 FROM sessions s
                 JOIN agents a ON a.id = s.agent_id
                 JOIN flights f ON f.id = a.flight_id
                 WHERE a.tower_id = ?1 AND a.kind = 'pilot'
                 ORDER BY s.started_at DESC, s.rowid DESC",
            )
            .map_err(internal)?;
        stmt.query_map(params![tower_id], |r| {
            let view = row_to_session_view(r)?;
            let flight_id = FlightId::new(r.get::<_, String>(13)?);
            let callsign = Callsign::new(r.get::<_, String>(4)?);
            Ok((view, flight_id, callsign))
        })
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)
    })
}

pub(crate) struct PilotWorktreeSession {
    pub flight_id: FlightId,
    pub callsign: Callsign,
    pub terminal: String,
    pub worktree: String,
}

pub(crate) fn pilot_worktree_sessions(
    store: &Store,
    tower_id: &str,
) -> Result<Vec<PilotWorktreeSession>, StoreError> {
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT a.flight_id, f.callsign, s.terminal, s.worktree
             FROM sessions s
             JOIN agents a ON a.id = s.agent_id
             JOIN flights f ON f.id = a.flight_id
             WHERE a.tower_id = ?1 AND a.kind = 'pilot' AND s.ended_at IS NULL
               AND s.terminal <> '' AND s.worktree <> ''
             ORDER BY s.started_at DESC, s.rowid DESC",
            )
            .map_err(internal)?;
        stmt.query_map([tower_id], |r| {
            Ok(PilotWorktreeSession {
                flight_id: FlightId::new(r.get::<_, String>(0)?),
                callsign: Callsign::new(r.get::<_, String>(1)?),
                terminal: r.get(2)?,
                worktree: r.get(3)?,
            })
        })
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)
    })
}

pub(crate) fn end_sessions_for_agents_tx(
    tx: &Transaction<'_>,
    agent_ids: &[AgentId],
    reason: SessionEndedReason,
    now: i64,
) -> Result<Vec<SessionView>, StoreError> {
    let reason_str = reason_to_str(reason);
    let mut ended = Vec::new();
    for agent_id in agent_ids {
        let live_id: Option<String> = tx
            .query_row(
                "SELECT id FROM sessions WHERE agent_id = ?1 AND ended_at IS NULL",
                params![agent_id.as_str()],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        if let Some(sid_str) = live_id {
            let sid = SessionId::new(sid_str);
            tx.execute("UPDATE sessions SET ended_at = ?2, ended_reason = ?3 WHERE id = ?1 AND ended_at IS NULL", params![sid.as_str(), now, reason_str])
                .map_err(internal)?;
            ended.push(load_session_view_conn(tx, &sid)?);
        }
    }
    Ok(ended)
}

pub(crate) fn mark_terminal_sessions_ended(
    tx: &Transaction<'_>,
    tower_id: &str,
    agent_id: &AgentId,
    terminal: &str,
    run_id: &str,
    now: i64,
) -> Result<Option<SessionView>, StoreError> {
    let exists: bool = tx
        .query_row(
            "SELECT 1
             FROM sessions s
             JOIN agents a ON a.id = s.agent_id
             WHERE a.tower_id = ?1 AND s.agent_id = ?2 AND s.terminal = ?3
               AND s.run_id = ?4 AND s.ended_at IS NULL
             LIMIT 1",
            params![tower_id, agent_id.as_str(), terminal, run_id],
            |_| Ok(()),
        )
        .optional()
        .map_err(internal)?
        .is_some();
    if !exists {
        return Ok(None);
    }
    let ended = end_sessions_for_agents_tx(
        tx,
        std::slice::from_ref(agent_id),
        SessionEndedReason::ProcessGone,
        now,
    )?;
    Ok(ended.into_iter().next())
}
