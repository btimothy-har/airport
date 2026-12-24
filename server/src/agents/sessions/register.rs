//! Session registration and live-session conflict checks.

use crate::agents::sessions::contract::{AgentId, RegisterSessionRequest, SessionId, SessionView};
use crate::agents::sessions::log_store::{
    load_session_view_conn, map_session_write_err, validate_non_empty,
};
use crate::agents::sessions::resolve::{
    parse_pilot_key, resolve_agent_by_id_conn, resolve_agent_by_key_conn,
};
use crate::agents::sessions::store::{insert_presence_event, project_session_key, validate_run_id};
use crate::agents::towers::store::require_active_tower;
use crate::contract::ServerEvent;
use crate::identifiers::mint_session_id;
use crate::store::{Store, StoreError, internal, now_ms};
use airport_protocol::AgentKind;
use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};
use tokio::sync::broadcast;

fn format_conflict_holder(
    caller_tower_id: &str,
    holder_tower_id: &str,
    holder_kind: AgentKind,
    holder_callsign: Option<&str>,
    holder_agent_id: &AgentId,
    holder_terminal: Option<&str>,
) -> String {
    if let Some(cs) = holder_callsign {
        format!("flight {cs}")
    } else if holder_tower_id == caller_tower_id {
        project_session_key(
            holder_tower_id,
            holder_kind,
            None,
            holder_agent_id,
            holder_terminal,
        )
    } else {
        "another live session".to_string()
    }
}

pub(crate) fn check_session_conflicts(
    tx: &Transaction<'_>,
    caller_tower_id: &str,
    self_agent_id: &AgentId,
    worktree: Option<&str>,
    omp_session_id: Option<&str>,
) -> Result<(), StoreError> {
    const HOLDER_SELECT: &str = "
        SELECT a.tower_id, a.kind, f.callsign, s.agent_id, s.terminal
        FROM sessions s
        JOIN agents a ON a.id = s.agent_id
        LEFT JOIN flights f ON f.id = a.flight_id
        WHERE s.ended_at IS NULL AND s.agent_id != ?1";

    let parse_holder = |r: &rusqlite::Row<'_>| -> rusqlite::Result<String> {
        let holder_tower: String = r.get(0)?;
        let kind_s: String = r.get(1)?;
        let kind = AgentKind::parse(&kind_s).ok_or_else(|| {
            rusqlite::Error::InvalidColumnType(1, "kind".into(), rusqlite::types::Type::Text)
        })?;
        let callsign: Option<String> = r.get(2)?;
        let agent_id = AgentId::new(r.get::<_, String>(3)?);
        let terminal: Option<String> = r.get(4)?;
        Ok(format_conflict_holder(
            caller_tower_id,
            &holder_tower,
            kind,
            callsign.as_deref(),
            &agent_id,
            terminal.as_deref(),
        ))
    };

    if let Some(wt) = worktree.filter(|s| !s.trim().is_empty()) {
        let holder: Option<String> = tx
            .query_row(
                &format!("{HOLDER_SELECT} AND s.worktree = ?2 LIMIT 1"),
                params![self_agent_id.as_str(), wt],
                parse_holder,
            )
            .optional()
            .map_err(internal)?;
        if let Some(holder) = holder {
            return Err(StoreError::Conflict(format!(
                "working copy already held by {holder}"
            )));
        }
    }

    if let Some(omp) = omp_session_id.filter(|s| !s.trim().is_empty()) {
        let holder: Option<String> = tx
            .query_row(
                &format!("{HOLDER_SELECT} AND s.omp_session_id = ?2 LIMIT 1"),
                params![self_agent_id.as_str(), omp],
                parse_holder,
            )
            .optional()
            .map_err(internal)?;
        if let Some(holder) = holder {
            return Err(StoreError::Conflict(format!(
                "omp_session_id is already registered to {holder}"
            )));
        }
    }

    Ok(())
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
    let effective_terminal = if let Some(key) = req.key.as_deref()
        && let Some((_callsign, key_term)) = parse_pilot_key(tower_id, key)
    {
        match req.terminal.as_deref() {
            Some(t) if t != key_term => {
                return Err(StoreError::BadRequest(format!(
                    "terminal '{t}' does not match session key terminal '{key_term}'"
                )));
            }
            Some(_) => req.terminal,
            None if !key_term.trim().is_empty() => Some(key_term.to_string()),
            None => None,
        }
    } else {
        req.terminal
    };
    let cfg = store.cfg();
    let now = now_ms();

    let (view, replaced_run, events) = store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        require_active_tower(&tx, tower_id)?;

        let agent = match (&req.agent_id, req.key.as_deref()) {
            (Some(aid), Some(key)) => {
                let by_id = resolve_agent_by_id_conn(&tx, tower_id, aid)?;
                let by_key = resolve_agent_by_key_conn(&tx, tower_id, key)?;
                match by_key {
                    Some(k) if k.id == by_id.id => by_id,
                    _ => {
                        return Err(StoreError::BadRequest(format!(
                            "agent_id '{aid}' does not match session key '{key}'"
                        )));
                    }
                }
            }
            (Some(aid), None) => resolve_agent_by_id_conn(&tx, tower_id, aid)?,
            (None, Some(key)) => resolve_agent_by_key_conn(&tx, tower_id, key)?.ok_or_else(|| {
                StoreError::NotFound(format!(
                    "agent for session key '{key}' not found in tower '{tower_id}'"
                ))
            })?,
            (None, None) => unreachable!("checked above"),
        };
        if agent.flight_status.as_deref() == Some("closed") {
            return Err(StoreError::Conflict("target flight is closed".into()));
        }
        // Transition 1: ended run_id reuse -> 409 Conflict (ignore 'switched' rows while the same run_id is still live).
        if let Some(r) = &req_run_id {
            let ended: bool = tx
                .query_row(
                    "SELECT 1 FROM sessions
                     WHERE agent_id = ?1 AND run_id = ?2 AND ended_at IS NOT NULL
                       AND (ended_reason != 'switched' OR NOT EXISTS (
                           SELECT 1 FROM sessions WHERE agent_id = ?1 AND run_id = ?2 AND ended_at IS NULL
                       ))
                     LIMIT 1",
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
        check_session_conflicts(
            &tx,
            tower_id,
            &agent.id,
            req.worktree.as_deref(),
            req.omp_session_id.as_deref(),
        )?;

        struct LiveSessionRow {
            id: SessionId,
            run_id: String,
            terminal: Option<String>,
            worktree: Option<String>,
            omp_session_id: Option<String>,
            transcript_path: Option<String>,
        }
        let live: Option<LiveSessionRow> = tx
            .query_row(
                "SELECT id, run_id, terminal, worktree, omp_session_id, transcript_path
                 FROM sessions WHERE agent_id = ?1 AND ended_at IS NULL",
                params![agent.id.as_str()],
                |r| {
                    Ok(LiveSessionRow {
                        id: SessionId::new(r.get::<_, String>(0)?),
                        run_id: r.get(1)?,
                        terminal: r.get(2)?,
                        worktree: r.get(3)?,
                        omp_session_id: r.get(4)?,
                        transcript_path: r.get(5)?,
                    })
                },
            )
            .optional()
            .map_err(internal)?;

        let (view, replaced_run, evs) = match live {
            // Transition 2: live session & (req.run_id is None OR matches live.run_id).
            Some(LiveSessionRow {
                id: live_id,
                run_id: live_run,
                terminal: live_terminal,
                worktree: live_worktree,
                omp_session_id: live_omp,
                transcript_path: live_transcript,
            }) if req_run_id.is_none() || req_run_id.as_deref() == Some(live_run.as_str()) => {
                if let Some(req_term) = effective_terminal.as_deref()
                    && live_terminal.as_deref() != Some(req_term)
                {
                    return Err(StoreError::NotFound(format!(
                        "session '{}' terminal does not match '{req_term}'",
                        live_id.as_str()
                    )));
                }
                let is_conversation_switch = live_omp.is_some()
                    && req.omp_session_id.is_some()
                    && req.omp_session_id != live_omp;
                let is_worktree_switch = live_worktree.is_some()
                    && req.worktree.is_some()
                    && req.worktree != live_worktree;
                if is_conversation_switch || is_worktree_switch {
                    // Conversation or working-copy switch in the same process: end current row with 'switched'
                    // (preserving its omp_session_id and worktree) and open a brand-new row with unbroken presence.
                    tx.execute(
                        "UPDATE sessions SET ended_at = ?2, ended_reason = 'switched' WHERE id = ?1 AND ended_at IS NULL",
                        params![live_id.as_str(), now],
                    )
                    .map_err(internal)?;
                    let new_id = mint_session_id()?;
                    let new_terminal = effective_terminal.or(live_terminal);
                    let new_worktree = req.worktree.or(live_worktree);
                    let new_omp = req.omp_session_id.or(live_omp);
                    let new_transcript = if is_conversation_switch {
                        req.transcript_path
                    } else {
                        req.transcript_path.or(live_transcript)
                    };
                    tx.execute(
                        "INSERT INTO sessions (id, agent_id, run_id, terminal, worktree, omp_session_id, transcript_path, started_at, ended_at, ended_reason)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, NULL, NULL)",
                        params![
                            new_id.as_str(),
                            agent.id.as_str(),
                            live_run,
                            new_terminal,
                            new_worktree,
                            new_omp,
                            new_transcript,
                            now
                        ],
                    )
                    .map_err(map_session_write_err)?;
                    tx.execute(
                        "UPDATE agent_state SET present = 1, current_session_id = ?2 WHERE agent_id = ?1",
                        params![agent.id.as_str(), new_id.as_str()],
                    )
                    .map_err(internal)?;
                    let view = load_session_view_conn(&tx, &new_id)?;
                    let evs = vec![insert_presence_event(&tx, cfg, tower_id, &view, now)?];
                    (view, None, evs)
                } else {
                    // Same conversation and working copy: fill-when-NULL only; refuse overwriting transcript_path.
                    if let (Some(req_tp), Some(cur_tp)) = (req.transcript_path.as_deref(), live_transcript.as_deref())
                        && req_tp != cur_tp
                    {
                        return Err(StoreError::Conflict(
                            "session transcript_path cannot be overwritten".into(),
                        ));
                    }
                    tx.execute(
                        "UPDATE sessions SET worktree = COALESCE(worktree, ?2),
                         omp_session_id = COALESCE(omp_session_id, ?3),
                         transcript_path = COALESCE(transcript_path, ?4)
                         WHERE id = ?1",
                        params![
                            live_id.as_str(),
                            req.worktree,
                            req.omp_session_id,
                            req.transcript_path
                        ],
                    )
                    .map_err(map_session_write_err)?;
                    (load_session_view_conn(&tx, &live_id)?, None, Vec::new())
                }
            }
            // Transition 3 & 4: replace live session (if any) and insert a fresh session row.
            live_opt => {
                let replaced = if let Some(LiveSessionRow { id: live_id, run_id: live_run, .. }) = live_opt {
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
                    params![
                        new_id.as_str(),
                        agent.id.as_str(),
                        new_run,
                        effective_terminal,
                        req.worktree,
                        req.omp_session_id,
                        req.transcript_path,
                        now
                    ],
                )
                .map_err(map_session_write_err)?;
                tx.execute(
                    "UPDATE agent_state SET present = 1, current_session_id = ?2 WHERE agent_id = ?1",
                    params![agent.id.as_str(), new_id.as_str()],
                )
                .map_err(internal)?;
                if agent.kind == AgentKind::Pilot
                    && let Some(fid) = agent.flight_id.as_deref()
                {
                    tx.execute(
                        "DELETE FROM controller_condition_acks WHERE flight_id = ?1",
                        params![fid],
                    )
                    .map_err(internal)?;
                }
                let view = load_session_view_conn(&tx, &new_id)?;
                let mut evs = vec![insert_presence_event(&tx, cfg, tower_id, &view, now)?];
                evs.extend(
                    crate::deliveries::reset::reset_claimed_plan_check_deliveries_tx(
                        &tx, cfg, tower_id, &agent.id, now,
                    )?,
                );
                (view, replaced, evs)
            }
        };
        tx.commit().map_err(internal)?;
        Ok((view, replaced_run, evs))
    })?;

    let started_run = !events.is_empty();
    for ev in events {
        let _ = events_tx.send(ev);
    }
    Ok((view, replaced_run, started_run))
}
