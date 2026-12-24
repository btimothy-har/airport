//! Append-only session run storage backed by `sessions`, `agents`, and `agent_state`.

use crate::agents::sessions::contract::{
    AgentId, SessionEndedReason, SessionId, SessionPresence, SessionView, UpdateSessionRequest,
};
use crate::agents::sessions::register::check_session_conflicts;
use crate::agents::sessions::resolve::resolve_agent_by_key_conn;
use crate::agents::sessions::store::{project_session_key, reason_to_str, str_to_reason};
use crate::agents::towers::store::require_tower;
use crate::identifiers::is_session_id_shape;
use crate::store::{Store, StoreError, internal};
use airport_protocol::{AgentKind, Callsign, FlightId};
use rusqlite::{
    Connection, ErrorCode, OptionalExtension, Transaction, TransactionBehavior, params,
};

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
    prefix: Option<&str>,
    include_ended: bool,
) -> Result<Vec<SessionView>, StoreError> {
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        let mut stmt = conn
            .prepare(&format!(
                "{SESSION_VIEW_SELECT}
                 WHERE a.tower_id = ?1
                   AND (?2 IS NULL OR s.agent_id = ?2)
                   AND (?3 = 1 OR s.ended_at IS NULL)
                 ORDER BY s.started_at ASC, s.rowid ASC"
            ))
            .map_err(internal)?;
        let mut rows = stmt
            .query_map(
                params![
                    tower_id,
                    agent_id.map(AgentId::as_str),
                    i64::from(include_ended)
                ],
                row_to_session_view,
            )
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        if let Some(p) = prefix.filter(|p| !p.is_empty()) {
            rows.retain(|v| v.key.starts_with(p));
        }
        Ok(rows)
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

pub fn update_session(
    store: &Store,
    tower_id: &str,
    session_ref: &str,
    req: UpdateSessionRequest,
) -> Result<SessionView, StoreError> {
    validate_non_empty("terminal", req.terminal.as_deref())?;
    validate_non_empty("worktree", req.worktree.as_deref())?;
    validate_non_empty("omp_session_id", req.omp_session_id.as_deref())?;
    validate_non_empty("transcript_path", req.transcript_path.as_deref())?;

    store.with_conn(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(internal)?;
        require_tower(&tx, tower_id)?;

        let (session_id, agent_id) = if is_session_id_shape(session_ref) {
            let row: Option<(String, String, Option<i64>)> = tx
                .query_row(
                    "SELECT s.id, s.agent_id, s.ended_at FROM sessions s
                     JOIN agents a ON a.id = s.agent_id WHERE s.id = ?1 AND a.tower_id = ?2",
                    params![session_ref, tower_id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .map_err(internal)?;
            let Some((sid, aid, ended_at)) = row else {
                return Err(StoreError::NotFound(format!("session '{session_ref}' not found in tower '{tower_id}'")));
            };
            if ended_at.is_some() {
                return Err(StoreError::Conflict("session has already ended".into()));
            }
            (SessionId::new(sid), AgentId::new(aid))
        } else {
            let agent = resolve_agent_by_key_conn(&tx, tower_id, session_ref)?.ok_or_else(|| {
                StoreError::NotFound(format!("session '{session_ref}' not found in tower '{tower_id}'"))
            })?;
            let live_id: Option<String> = tx
                .query_row("SELECT id FROM sessions WHERE agent_id = ?1 AND ended_at IS NULL", params![agent.id.as_str()], |r| r.get(0))
                .optional()
                .map_err(internal)?;
            match live_id {
                Some(sid) => (SessionId::new(sid), agent.id),
                None => {
                    let has_ended: bool = tx
                        .query_row("SELECT 1 FROM sessions WHERE agent_id = ?1 LIMIT 1", params![agent.id.as_str()], |_| Ok(()))
                        .optional()
                        .map_err(internal)?
                        .is_some();
                    if has_ended {
                        return Err(StoreError::Conflict("session has already ended".into()));
                    }
                    return Err(StoreError::NotFound(format!("session '{session_ref}' not found in tower '{tower_id}'")));
                }
            }
        };

        let (current_term, current_wt, current_omp): (
            Option<String>,
            Option<String>,
            Option<String>,
        ) = tx
            .query_row(
                "SELECT terminal, worktree, omp_session_id FROM sessions WHERE id = ?1",
                params![session_id.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .map_err(internal)?;
        if let Some(req_term) = req.terminal.as_deref()
            && current_term.as_deref() != Some(req_term)
        {
            return Err(StoreError::NotFound(format!(
                "session '{session_ref}' terminal mismatch"
            )));
        }
        let conflict_wt = if current_wt.is_none() {
            req.worktree.as_deref()
        } else {
            None
        };
        check_session_conflicts(
            &tx,
            tower_id,
            &agent_id,
            conflict_wt,
            req.omp_session_id.as_deref(),
        )?;
        if let (Some(req_omp), Some(cur_omp)) = (req.omp_session_id.as_deref(), current_omp.as_deref())
            && req_omp != cur_omp
        {
            return Err(StoreError::Conflict(
                "session omp_session_id cannot be overwritten; register a new session on conversation switch".into(),
            ));
        }
        tx.execute(
            "UPDATE sessions SET worktree = COALESCE(worktree, ?2),
             omp_session_id = COALESCE(omp_session_id, ?3),
             transcript_path = COALESCE(transcript_path, ?4)
             WHERE id = ?1",
            params![session_id.as_str(), req.worktree, req.omp_session_id, req.transcript_path],
        )
        .map_err(map_session_write_err)?;
        let updated = load_session_view_conn(&tx, &session_id)?;
        tx.commit().map_err(internal)?;
        Ok(updated)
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
            tx.execute(
                "UPDATE agent_state SET present = 0, current_session_id = NULL WHERE agent_id = ?1",
                params![agent_id.as_str()],
            )
            .map_err(internal)?;
            ended.push(load_session_view_conn(tx, &sid)?);
        }
    }
    Ok(ended)
}

pub(crate) fn mark_terminal_sessions_ended(
    tx: &Transaction<'_>,
    tower_id: &str,
    session_key: &str,
    terminal: &str,
    run_id: &str,
    now: i64,
) -> Result<Option<SessionView>, StoreError> {
    let mut stmt = tx
        .prepare(&format!("{SESSION_VIEW_SELECT} WHERE a.tower_id = ?1 AND s.terminal = ?2 AND s.run_id = ?3 AND s.ended_at IS NULL"))
        .map_err(internal)?;
    let matches = stmt
        .query_map(params![tower_id, terminal, run_id], row_to_session_view)
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)?;
    drop(stmt);
    let Some(target) = matches.into_iter().find(|v| v.key == session_key) else {
        return Ok(None);
    };
    let ended = end_sessions_for_agents_tx(
        tx,
        std::slice::from_ref(&target.agent_id),
        SessionEndedReason::ProcessGone,
        now,
    )?;
    Ok(ended.into_iter().next())
}
