use crate::agents::flights::{FlightRecord, FlightView};
use crate::agents::sessions::contract::{
    RegisterSessionRequest, SessionEndedReason, SessionPresence, SessionPresenceEventData,
    SessionView, UpdateSessionRequest,
};
use crate::agents::towers::TowerView;
use crate::agents::towers::store::require_tower;
use crate::auth::store::random_hex;
use crate::connections::ConnectionRegistry;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::store::{Store, StoreError, insert_event_tx, internal, now_ms};
use airport_protocol::Tower;
use rusqlite::{Connection, ErrorCode, OptionalExtension, Transaction, params};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, watch};

const SESSION_COLS: &str = "key, terminal, worktree, omp_session_id, COALESCE(run_id, 'migrated-' || rowid), presence, presence_changed_at, grace_until, ended_reason, last_seen_at";

fn presence_to_str(p: SessionPresence) -> &'static str {
    match p {
        SessionPresence::Live => "live",
        SessionPresence::OutOfContact => "out_of_contact",
        SessionPresence::Ended => "ended",
    }
}

fn str_to_presence(s: &str) -> rusqlite::Result<SessionPresence> {
    match s {
        "live" => Ok(SessionPresence::Live),
        "out_of_contact" => Ok(SessionPresence::OutOfContact),
        "ended" => Ok(SessionPresence::Ended),
        _ => Err(rusqlite::Error::InvalidColumnType(
            5,
            "presence".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn reason_to_str(r: SessionEndedReason) -> &'static str {
    match r {
        SessionEndedReason::Goodbye => "goodbye",
        SessionEndedReason::ProcessGone => "process_gone",
    }
}

fn str_to_reason(s: &str) -> rusqlite::Result<SessionEndedReason> {
    match s {
        "goodbye" => Ok(SessionEndedReason::Goodbye),
        "process_gone" => Ok(SessionEndedReason::ProcessGone),
        _ => Err(rusqlite::Error::InvalidColumnType(
            8,
            "ended_reason".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn row_to_session(r: &rusqlite::Row<'_>) -> rusqlite::Result<SessionView> {
    let presence_s: String = r.get(5)?;
    let reason_s: Option<String> = r.get(8)?;
    Ok(SessionView {
        key: r.get(0)?,
        terminal: r.get(1)?,
        worktree: r.get(2)?,
        omp_session_id: r.get(3)?,
        run_id: r.get(4)?,
        presence: str_to_presence(&presence_s)?,
        presence_changed_at: r.get(6)?,
        grace_until: r.get(7)?,
        ended_reason: reason_s.as_deref().map(str_to_reason).transpose()?,
        last_seen_at: r.get(9)?,
    })
}

pub fn list_sessions(
    store: &Store,
    tower_id: &str,
    prefix: Option<&str>,
) -> Result<Vec<SessionView>, StoreError> {
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {SESSION_COLS}
                 FROM sessions WHERE tower_id = ?1 AND instr(key, ?2) = 1
                 ORDER BY rowid DESC"
            ))
            .map_err(internal)?;
        stmt.query_map(params![tower_id, prefix.unwrap_or("")], row_to_session)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)
    })
}

pub fn register_session(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    req: RegisterSessionRequest,
) -> Result<(SessionView, bool), StoreError> {
    if req.key.trim().is_empty() || req.terminal.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "session key and terminal must be non-empty".into(),
        ));
    }
    if req.worktree.as_deref().is_some_and(|w| w.trim().is_empty()) {
        return Err(StoreError::BadRequest("worktree must be non-empty".into()));
    }
    if req
        .omp_session_id
        .as_deref()
        .is_some_and(|o| o.trim().is_empty())
    {
        return Err(StoreError::BadRequest(
            "omp_session_id must be non-empty".into(),
        ));
    }
    let req_run_id = validate_run_id(req.run_id)?;
    let cfg = store.cfg();
    let now = now_ms();

    let (view, replaced, event) = store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        require_tower(&tx, tower_id)?;
        let existing: Option<(String, String)> = tx
            .query_row(
                "SELECT COALESCE(run_id, 'migrated-' || rowid), presence
                 FROM sessions WHERE tower_id = ?1 AND key = ?2",
                params![tower_id, req.key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(internal)?;

        let (view, replaced, ev) = match existing {
            Some((existing_run, existing_pres)) if existing_pres == "ended" => {
                if req_run_id.as_deref() == Some(existing_run.as_str()) {
                    return Err(StoreError::Conflict("session run has ended".into()));
                }
                let new_run = match req_run_id {
                    Some(r) => r,
                    None => gen_run_id()?,
                };
                check_flight_conflicts(
                    &tx,
                    tower_id,
                    &req.key,
                    req.worktree.as_deref(),
                    req.omp_session_id.as_deref(),
                )?;
                let view = tx
                    .query_row(
                        &format!(
                            "UPDATE sessions
                             SET terminal = ?3, worktree = ?4, omp_session_id = ?5,
                                 run_id = ?6, presence = 'out_of_contact',
                                 presence_changed_at = ?7, grace_until = NULL,
                                 ended_reason = NULL, last_seen_at = ?7
                             WHERE tower_id = ?1 AND key = ?2
                             RETURNING {SESSION_COLS}"
                        ),
                        params![
                            tower_id,
                            req.key,
                            req.terminal,
                            req.worktree,
                            req.omp_session_id,
                            new_run,
                            now
                        ],
                        row_to_session,
                    )
                    .map_err(internal)?;
                let ev = insert_presence_event(&tx, cfg, tower_id, &view, now)?;
                (view, true, Some(ev))
            }
            Some((existing_run, _)) => {
                let is_new_run = req_run_id
                    .as_deref()
                    .is_some_and(|r| r != existing_run.as_str());
                check_flight_conflicts(
                    &tx,
                    tower_id,
                    &req.key,
                    req.worktree.as_deref(),
                    req.omp_session_id.as_deref(),
                )?;
                if is_new_run {
                    let new_run = req_run_id.unwrap();
                    let view = tx
                        .query_row(
                            &format!(
                                "UPDATE sessions
                                 SET terminal = ?3, worktree = ?4, omp_session_id = ?5,
                                     run_id = ?6, presence = 'out_of_contact',
                                     presence_changed_at = ?7, grace_until = NULL,
                                     ended_reason = NULL, last_seen_at = ?7
                                 WHERE tower_id = ?1 AND key = ?2
                                 RETURNING {SESSION_COLS}"
                            ),
                            params![
                                tower_id,
                                req.key,
                                req.terminal,
                                req.worktree,
                                req.omp_session_id,
                                new_run,
                                now
                            ],
                            row_to_session,
                        )
                        .map_err(internal)?;
                    let ev = insert_presence_event(&tx, cfg, tower_id, &view, now)?;
                    (view, true, Some(ev))
                } else {
                    let view = tx
                        .query_row(
                            &format!(
                                "UPDATE sessions
                                 SET terminal = ?3,
                                     worktree = COALESCE(?4, worktree),
                                     omp_session_id = COALESCE(?5, omp_session_id),
                                     last_seen_at = ?6
                                 WHERE tower_id = ?1 AND key = ?2
                                 RETURNING {SESSION_COLS}"
                            ),
                            params![
                                tower_id,
                                req.key,
                                req.terminal,
                                req.worktree,
                                req.omp_session_id,
                                now
                            ],
                            row_to_session,
                        )
                        .map_err(internal)?;
                    (view, false, None)
                }
            }
            None => {
                let new_run = match req_run_id {
                    Some(r) => r,
                    None => gen_run_id()?,
                };
                check_flight_conflicts(
                    &tx,
                    tower_id,
                    &req.key,
                    req.worktree.as_deref(),
                    req.omp_session_id.as_deref(),
                )?;
                let view = tx
                    .query_row(
                        &format!(
                            "INSERT INTO sessions (tower_id, key, terminal, worktree, omp_session_id, run_id, presence, presence_changed_at, grace_until, ended_reason, last_seen_at)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'out_of_contact', ?7, NULL, NULL, ?7)
                             RETURNING {SESSION_COLS}"
                        ),
                        params![
                            tower_id,
                            req.key,
                            req.terminal,
                            req.worktree,
                            req.omp_session_id,
                            new_run,
                            now
                        ],
                        row_to_session,
                    )
                    .map_err(internal)?;
                (view, false, None)
            }
        };
        tx.commit().map_err(internal)?;
        Ok((view, replaced, ev))
    })?;

    if let Some(ev) = event {
        let _ = events_tx.send(ev);
    }
    Ok((view, replaced))
}

pub fn forget_sessions(
    store: &Store,
    tower_id: &str,
    prefix: &str,
) -> Result<Vec<String>, StoreError> {
    if prefix.is_empty() {
        return Err(StoreError::BadRequest("prefix must be non-empty".into()));
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        require_tower(&tx, tower_id)?;
        let mut stmt = tx
            .prepare("SELECT key FROM sessions WHERE tower_id = ?1 AND instr(key, ?2) = 1")
            .map_err(internal)?;
        let keys: Vec<String> = stmt
            .query_map(params![tower_id, prefix], |r| r.get(0))
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        drop(stmt);
        tx.execute(
            "DELETE FROM sessions WHERE tower_id = ?1 AND instr(key, ?2) = 1",
            params![tower_id, prefix],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(keys)
    })
}

pub fn update_session(
    store: &Store,
    tower_id: &str,
    session_key: &str,
    req: UpdateSessionRequest,
) -> Result<SessionView, StoreError> {
    if req.terminal.trim().is_empty() {
        return Err(StoreError::BadRequest("terminal must be non-empty".into()));
    }
    if req.worktree.as_deref().is_some_and(|w| w.trim().is_empty()) {
        return Err(StoreError::BadRequest("worktree must be non-empty".into()));
    }
    if req
        .omp_session_id
        .as_deref()
        .is_some_and(|o| o.trim().is_empty())
    {
        return Err(StoreError::BadRequest(
            "omp_session_id must be non-empty".into(),
        ));
    }
    let now = now_ms();
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let exists: bool = tx
            .query_row(
                "SELECT 1 FROM sessions WHERE tower_id = ?1 AND key = ?2 AND terminal = ?3",
                params![tower_id, session_key, req.terminal],
                |_| Ok(()),
            )
            .optional()
            .map_err(internal)?
            .is_some();
        if !exists {
            return Err(StoreError::NotFound(format!(
                "session '{session_key}' for terminal not found in tower '{tower_id}'"
            )));
        }
        check_flight_conflicts(
            &tx,
            tower_id,
            session_key,
            req.worktree.as_deref(),
            req.omp_session_id.as_deref(),
        )?;
        match tx.execute(
            "UPDATE sessions
             SET worktree = COALESCE(?4, worktree),
                 omp_session_id = COALESCE(?5, omp_session_id),
                 last_seen_at = ?6
             WHERE tower_id = ?1 AND key = ?2 AND terminal = ?3",
            params![
                tower_id,
                session_key,
                req.terminal,
                req.worktree,
                req.omp_session_id,
                now,
            ],
        ) {
            Ok(_) => {}
            Err(rusqlite::Error::SqliteFailure(f, _))
                if matches!(f.code, ErrorCode::ConstraintViolation) =>
            {
                return Err(StoreError::Conflict(
                    "omp_session_id is already held by another session".into(),
                ));
            }
            Err(e) => return Err(internal(e)),
        }
        let updated = tx
            .query_row(
                &format!("SELECT {SESSION_COLS} FROM sessions WHERE tower_id = ?1 AND key = ?2"),
                params![tower_id, session_key],
                row_to_session,
            )
            .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(updated)
    })
}
