//! Append-only session run storage backed by `sessions`, `agents`, and `agent_state`.

use crate::agents::sessions::contract::{
    AgentId, RegisterSessionRequest, SessionEndedReason, SessionId, SessionPresence, SessionView,
    UpdateSessionRequest,
};
use crate::agents::sessions::store::{
    insert_presence_event, project_session_key, reason_to_str, str_to_reason, validate_run_id,
};
use crate::agents::towers::store::{require_active_tower, require_tower};
use crate::contract::ServerEvent;
use crate::deliveries::reset::reset_claimed_plan_check_deliveries_tx;
use crate::identifiers::{is_session_id_shape, mint_session_id};
use crate::store::{Store, StoreError, internal, now_ms};
use airport_protocol::AgentKind;
use rusqlite::{
    Connection, ErrorCode, OptionalExtension, Transaction, TransactionBehavior, params,
};
use tokio::sync::broadcast;

const SESSION_VIEW_SELECT: &str = "
    SELECT s.id, s.agent_id, a.tower_id, a.kind, f.callsign,
           s.terminal, s.worktree, s.omp_session_id, s.transcript_path,
           s.run_id, s.started_at, s.ended_at, s.ended_reason
    FROM sessions s
    JOIN agents a ON a.id = s.agent_id
    LEFT JOIN flights f ON f.id = a.flight_id
";

pub(crate) struct ResolvedAgent {
    pub(crate) id: AgentId,
    pub(crate) kind: AgentKind,
    pub(crate) flight_id: Option<String>,
    pub(crate) flight_status: Option<String>,
}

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

fn map_session_write_err(err: rusqlite::Error) -> StoreError {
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

fn validate_non_empty(label: &str, val: Option<&str>) -> Result<(), StoreError> {
    if val.is_some_and(|s| s.trim().is_empty()) {
        return Err(StoreError::BadRequest(format!("{label} must be non-empty")));
    }
    Ok(())
}

fn resolve_agent_by_id_conn(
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
    if key == format!("{tower_id}/controller") || key == format!("controller:{tower_id}") {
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
    if let Some(rest) = key.strip_prefix(&format!("{tower_id}/"))
        && let Some((callsign, _term)) = rest.split_once('@')
        && !callsign.is_empty()
    {
        let row: Option<(String, String, String)> = conn
            .query_row(
                "SELECT a.id, f.id, fs.status FROM flights f
                 JOIN flight_state fs ON fs.flight_id = f.id
                 JOIN agents a ON a.flight_id = f.id AND a.kind = 'pilot'
                 WHERE f.tower_id = ?1 AND f.callsign = ?2
                 ORDER BY CASE WHEN fs.status = 'open' THEN 0 ELSE 1 END, f.created_at DESC, f.id DESC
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
                 ORDER BY s.started_at ASC, s.id ASC"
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

pub fn register_session(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    req: RegisterSessionRequest,
) -> Result<(SessionView, Option<String>, bool), StoreError> {
    if req.agent_id.is_none() && req.key.is_none() {
        return Err(StoreError::BadRequest(
            "either agent_id or key is required".into(),
        ));
    }
    validate_non_empty("key", req.key.as_deref())?;
    validate_non_empty("terminal", req.terminal.as_deref())?;
    validate_non_empty("worktree", req.worktree.as_deref())?;
    validate_non_empty("omp_session_id", req.omp_session_id.as_deref())?;
    validate_non_empty("transcript_path", req.transcript_path.as_deref())?;
    let req_run_id = validate_run_id(req.run_id)?;
    let cfg = store.cfg();
    let now = now_ms();

    let (view, replaced_run, event, reset_events) = store.with_conn(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(internal)?;
        require_active_tower(&tx, tower_id)?;

        let agent = if let Some(aid) = &req.agent_id {
            resolve_agent_by_id_conn(&tx, tower_id, aid)?
        } else {
            let key = req.key.as_deref().unwrap_or("");
            resolve_agent_by_key_conn(&tx, tower_id, key)?.ok_or_else(|| {
                StoreError::NotFound(format!("agent for session key '{key}' not found in tower '{tower_id}'"))
            })?
        };
        if agent.flight_status.as_deref() == Some("closed") {
            return Err(StoreError::Conflict("target flight is closed".into()));
        }

        // Transition 1: ended run_id reuse -> 409 Conflict.
        if let Some(r) = &req_run_id {
            let ended: bool = tx
                .query_row(
                    "SELECT 1 FROM sessions WHERE agent_id = ?1 AND run_id = ?2 AND ended_at IS NOT NULL LIMIT 1",
                    params![agent.id.as_str(), r],
                    |_| Ok(()),
                )
                .optional()
                .map_err(internal)?
                .is_some();
            if ended {
                return Err(StoreError::Conflict("session run has ended".into()));
            }
        }

        let live: Option<(SessionId, String)> = tx
            .query_row(
                "SELECT id, run_id FROM sessions WHERE agent_id = ?1 AND ended_at IS NULL",
                params![agent.id.as_str()],
                |r| Ok((SessionId::new(r.get::<_, String>(0)?), r.get(1)?)),
            )
            .optional()
            .map_err(internal)?;

        let (view, replaced_run, ev, reset_evs) = match live {
            // Transition 2: live session & (req.run_id is None OR matches live.run_id) -> update in place.
            Some((live_id, live_run))
                if req_run_id.is_none() || req_run_id.as_deref() == Some(live_run.as_str()) =>
            {
                tx.execute(
                    "UPDATE sessions SET terminal = COALESCE(?2, terminal), worktree = COALESCE(?3, worktree),
                     omp_session_id = COALESCE(?4, omp_session_id), transcript_path = COALESCE(?5, transcript_path)
                     WHERE id = ?1",
                    params![live_id.as_str(), req.terminal, req.worktree, req.omp_session_id, req.transcript_path],
                )
                .map_err(map_session_write_err)?;
                if req.terminal.is_some() {
                    tx.execute(
                        "UPDATE agent_state SET terminal = COALESCE(?2, terminal) WHERE agent_id = ?1",
                        params![agent.id.as_str(), req.terminal],
                    )
                    .map_err(internal)?;
                }
                (load_session_view_conn(&tx, &live_id)?, None, None, Vec::new())
            }
            // Transition 3 & 4: replace live session (if any) and insert a fresh session row.
            live_opt => {
                let replaced = if let Some((live_id, live_run)) = live_opt {
                    tx.execute(
                        "UPDATE sessions SET ended_at = ?2, ended_reason = 'replaced' WHERE id = ?1 AND ended_at IS NULL",
                        params![live_id.as_str(), now],
                    )
                    .map_err(internal)?;
                    Some(live_run)
                } else {
                    None
                };
                let new_id = mint_session_id()?;
                let new_run = req_run_id.unwrap_or_else(|| new_id.as_str().to_string());
                tx.execute(
                    "INSERT INTO sessions (id, agent_id, run_id, terminal, worktree, omp_session_id, transcript_path, started_at, ended_at, ended_reason)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL)",
                    params![new_id.as_str(), agent.id.as_str(), new_run, req.terminal, req.worktree, req.omp_session_id, req.transcript_path, now],
                )
                .map_err(map_session_write_err)?;
                tx.execute(
                    "UPDATE agent_state SET present = 1, since = ?2, current_session_id = ?3, terminal = COALESCE(?4, terminal) WHERE agent_id = ?1",
                    params![agent.id.as_str(), now, new_id.as_str(), req.terminal],
                )
                .map_err(internal)?;
                if agent.kind == AgentKind::Pilot
                    && let Some(fid) = agent.flight_id.as_deref()
                {
                    tx.execute("DELETE FROM controller_condition_acks WHERE flight_id = ?1", params![fid])
                        .map_err(internal)?;
                }
                let view = load_session_view_conn(&tx, &new_id)?;
                let ev = insert_presence_event(&tx, cfg, tower_id, &view, now)?;
                let reset_evs = reset_claimed_plan_check_deliveries_tx(
                    &tx,
                    cfg,
                    tower_id,
                    &agent.id,
                    now,
                )?;
                (view, replaced, Some(ev), reset_evs)
            }
        };
        tx.commit().map_err(internal)?;
        Ok((view, replaced_run, ev, reset_evs))
    })?;

    let started_run = event.is_some();
    if let Some(ev) = event {
        let _ = events_tx.send(ev);
    }
    for ev in reset_events {
        let _ = events_tx.send(ev);
    }
    Ok((view, replaced_run, started_run))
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

        tx.execute(
            "UPDATE sessions SET terminal = COALESCE(?2, terminal), worktree = COALESCE(?3, worktree),
             omp_session_id = COALESCE(?4, omp_session_id), transcript_path = COALESCE(?5, transcript_path)
             WHERE id = ?1",
            params![session_id.as_str(), req.terminal, req.worktree, req.omp_session_id, req.transcript_path],
        )
        .map_err(map_session_write_err)?;
        if let Some(term) = &req.terminal {
            tx.execute("UPDATE agent_state SET terminal = ?2 WHERE agent_id = ?1", params![agent_id.as_str(), term])
                .map_err(internal)?;
        }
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
            tx.execute("UPDATE agent_state SET present = 0, since = ?2, current_session_id = NULL WHERE agent_id = ?1", params![agent_id.as_str(), now])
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
