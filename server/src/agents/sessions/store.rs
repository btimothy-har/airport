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

fn gen_run_id() -> Result<String, StoreError> {
    Ok(format!("run_{}", random_hex(8).map_err(internal)?))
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

fn flight_owner_of_key<'a>(tower_id: &'a str, key: &'a str) -> Option<(&'a str, &'a str)> {
    let rest = key.strip_prefix(tower_id)?.strip_prefix('/')?;
    let (flight, _) = rest.split_once('@')?;
    (!flight.is_empty()).then_some((tower_id, flight))
}

fn check_flight_conflicts(
    tx: &Transaction<'_>,
    tower_id: &str,
    session_key: &str,
    worktree: Option<&str>,
    omp_session_id: Option<&str>,
) -> Result<(), StoreError> {
    let own_flight = flight_owner_of_key(tower_id, session_key);
    if let (Some(wt), Some(own)) = (worktree, own_flight) {
        let mut stmt = tx
            .prepare(
                "SELECT tower_id, key FROM sessions WHERE worktree = ?1 AND presence <> 'ended'",
            )
            .map_err(internal)?;
        let rows: Vec<(String, String)> = stmt
            .query_map(params![wt], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        for (ot, ok) in rows {
            if let Some(other) = flight_owner_of_key(&ot, &ok)
                && other != own
            {
                return Err(StoreError::Conflict(format!(
                    "working copy already held by flight {} ({ok})",
                    other.1
                )));
            }
        }
    }
    if let Some(omp) = omp_session_id {
        let mut stmt = tx
            .prepare(
                "SELECT tower_id, key FROM sessions
                 WHERE omp_session_id = ?1 AND NOT (tower_id = ?2 AND key = ?3)",
            )
            .map_err(internal)?;
        let rows: Vec<(String, String)> = stmt
            .query_map(params![omp, tower_id, session_key], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        for (ot, ok) in rows {
            let other_flight = flight_owner_of_key(&ot, &ok);
            let same_flight = own_flight.is_some() && own_flight == other_flight;
            if !same_flight {
                let label = match other_flight {
                    Some((_, f)) => format!("flight {f} ({ok})"),
                    None => format!("session {ok}"),
                };
                return Err(StoreError::Conflict(format!(
                    "omp session id already held by {label}"
                )));
            }
        }
        if let Some((_, flight)) = own_flight {
            let flight_prefix = format!("{tower_id}/{flight}@");
            tx.execute(
                "UPDATE sessions
                 SET omp_session_id = NULL
                 WHERE tower_id = ?1 AND omp_session_id = ?2 AND key <> ?3 AND instr(key, ?4) = 1",
                params![tower_id, omp, session_key, flight_prefix],
            )
            .map_err(internal)?;
        }
    }
    Ok(())
}

fn map_session_write_err(err: rusqlite::Error) -> StoreError {
    match err {
        rusqlite::Error::SqliteFailure(f, _)
            if matches!(f.code, ErrorCode::ConstraintViolation) =>
        {
            StoreError::Conflict("omp_session_id is already held by another session".into())
        }
        other => internal(other),
    }
}

fn insert_presence_event(
    tx: &Transaction<'_>,
    cfg: crate::store::StoreConfig,
    tower_id: &str,
    view: &SessionView,
    at: i64,
) -> Result<ServerEvent, StoreError> {
    insert_event_tx(
        tx,
        cfg,
        EventType::SessionPresenceUpdated,
        Some(tower_id.to_string()),
        at,
        ServerEventData::SessionPresenceUpdated(SessionPresenceEventData {
            tower_id: tower_id.to_string(),
            session_key: view.key.clone(),
            terminal: view.terminal.clone(),
            run_id: view.run_id.clone(),
            presence: view.presence,
            grace_until: view.grace_until,
            ended_reason: view.ended_reason,
        }),
    )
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
                    .map_err(map_session_write_err)?;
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
                        .map_err(map_session_write_err)?;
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
                        .map_err(map_session_write_err)?;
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
                    .map_err(map_session_write_err)?;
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

pub fn end_session(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    connections: &ConnectionRegistry,
    tower_id: &str,
    session_key: &str,
    req_run_id: Option<String>,
    reason: SessionEndedReason,
) -> Result<SessionView, StoreError> {
    let req_run_id = validate_run_id(req_run_id)?;
    let cfg = store.cfg();
    let now = now_ms();

    let (view, changed, event) = store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        require_tower(&tx, tower_id)?;
        let current: Option<SessionView> = tx
            .query_row(
                &format!("SELECT {SESSION_COLS} FROM sessions WHERE tower_id = ?1 AND key = ?2"),
                params![tower_id, session_key],
                row_to_session,
            )
            .optional()
            .map_err(internal)?;
        let Some(current) = current else {
            return Err(StoreError::NotFound(format!(
                "session '{session_key}' not found in tower '{tower_id}'"
            )));
        };
        if let Some(target_run) = req_run_id.as_deref()
            && target_run != current.run_id
        {
            return Ok((current, false, None));
        }
        if current.presence == SessionPresence::Ended {
            return Ok((current, false, None));
        }
        let new_last_seen = if reason == SessionEndedReason::Goodbye {
            Some(now)
        } else {
            current.last_seen_at
        };
        let updated = tx
            .query_row(
                &format!(
                    "UPDATE sessions
                     SET presence = 'ended',
                         ended_reason = ?3,
                         grace_until = NULL,
                         presence_changed_at = ?4,
                         last_seen_at = ?5
                     WHERE tower_id = ?1 AND key = ?2
                     RETURNING {SESSION_COLS}"
                ),
                params![
                    tower_id,
                    session_key,
                    reason_to_str(reason),
                    now,
                    new_last_seen
                ],
                row_to_session,
            )
            .map_err(internal)?;
        let ev = insert_presence_event(&tx, cfg, tower_id, &updated, now)?;
        tx.commit().map_err(internal)?;
        Ok((updated, true, Some(ev)))
    })?;

    if changed {
        connections.cancel_timer(tower_id, session_key);
        connections.close_session(tower_id, session_key);
    }
    if let Some(ev) = event {
        let _ = events_tx.send(ev);
    }
    Ok(view)
}

pub fn on_sse_connect(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    connections: &ConnectionRegistry,
    tower_id: &str,
    session_key: &str,
    req_run_id: Option<&str>,
) -> Result<Option<SessionView>, StoreError> {
    let cfg = store.cfg();
    let now = now_ms();
    let (view, event) = store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let current: Option<SessionView> = tx
            .query_row(
                &format!("SELECT {SESSION_COLS} FROM sessions WHERE tower_id = ?1 AND key = ?2"),
                params![tower_id, session_key],
                row_to_session,
            )
            .optional()
            .map_err(internal)?;
        let Some(current) = current else {
            return Ok((None, None));
        };
        if current.presence == SessionPresence::Ended {
            return Err(StoreError::Conflict("session run has ended".into()));
        }
        if let Some(r) = req_run_id
            && r != current.run_id
        {
            return Err(StoreError::Conflict("stale session run".into()));
        }
        let was_ooc = current.presence == SessionPresence::OutOfContact;
        let new_changed_at = if was_ooc {
            Some(now)
        } else {
            current.presence_changed_at
        };
        let updated = tx
            .query_row(
                &format!(
                    "UPDATE sessions
                     SET presence = 'live',
                         grace_until = NULL,
                         presence_changed_at = ?3,
                         last_seen_at = ?4
                     WHERE tower_id = ?1 AND key = ?2
                     RETURNING {SESSION_COLS}"
                ),
                params![tower_id, session_key, new_changed_at, now],
                row_to_session,
            )
            .map_err(internal)?;
        let ev = if was_ooc {
            Some(insert_presence_event(&tx, cfg, tower_id, &updated, now)?)
        } else {
            None
        };
        tx.commit().map_err(internal)?;
        Ok((Some(updated), ev))
    })?;

    connections.cancel_timer(tower_id, session_key);
    if let Some(ev) = event {
        let _ = events_tx.send(ev);
    }
    Ok(view)
}

fn mark_out_of_contact_if_live(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    connections: &ConnectionRegistry,
    tower_id: &str,
    session_key: &str,
    update_last_seen: Option<i64>,
) {
    let cfg = store.cfg();
    let now = now_ms();
    let event = store
        .with_conn(|conn| {
            let tx = conn.transaction().map_err(internal)?;
            // Re-check inside the store transaction so an opening SSE stream (which registers
            // before acquiring the store lock in on_sse_connect) cannot be overwritten.
            if connections.session_connection_count(tower_id, session_key) > 0 {
                return Ok(None);
            }
            let updated: Option<SessionView> = tx
                .query_row(
                    &format!(
                        "UPDATE sessions
                         SET presence = 'out_of_contact',
                             presence_changed_at = ?3,
                             grace_until = NULL,
                             last_seen_at = COALESCE(?4, last_seen_at)
                         WHERE tower_id = ?1 AND key = ?2 AND presence = 'live'
                         RETURNING {SESSION_COLS}"
                    ),
                    params![tower_id, session_key, now, update_last_seen],
                    row_to_session,
                )
                .optional()
                .map_err(internal)?;
            let ev = match updated {
                Some(view) => Some(insert_presence_event(&tx, cfg, tower_id, &view, now)?),
                None => None,
            };
            tx.commit().map_err(internal)?;
            Ok(ev)
        })
        .ok()
        .flatten();
    if let Some(ev) = event {
        let _ = events_tx.send(ev);
    }
}

pub fn on_last_sse_disconnect(
    store: Arc<Store>,
    events_tx: broadcast::Sender<ServerEvent>,
    connections: Arc<ConnectionRegistry>,
    shutdown_tx: watch::Sender<bool>,
    tower_id: String,
    session_key: String,
    disconnect_grace_ms: u64,
) {
    if *shutdown_tx.borrow() || connections.session_connection_count(&tower_id, &session_key) > 0 {
        return;
    }
    let now = now_ms();
    if disconnect_grace_ms == 0 {
        mark_out_of_contact_if_live(
            &store,
            &events_tx,
            &connections,
            &tower_id,
            &session_key,
            Some(now),
        );
        return;
    }

    let deadline = now.saturating_add(disconnect_grace_ms as i64);
    let armed = store
        .with_conn(|conn| {
            if connections.session_connection_count(&tower_id, &session_key) > 0 {
                return Ok(false);
            }
            let n = conn
                .execute(
                    "UPDATE sessions
                     SET grace_until = ?3, last_seen_at = ?4
                     WHERE tower_id = ?1 AND key = ?2 AND presence = 'live'",
                    params![tower_id, session_key, deadline, now],
                )
                .map_err(internal)?;
            Ok(n > 0)
        })
        .unwrap_or(false);
    if !armed {
        return;
    }

    let (timer_gen, mut cancel_rx) = connections.arm_timer(&tower_id, &session_key);
    let mut shutdown_rx = shutdown_tx.subscribe();
    tokio::spawn(async move {
        if *shutdown_rx.borrow() || *cancel_rx.borrow() {
            return;
        }
        tokio::select! {
            _ = shutdown_rx.changed() => return,
            _ = cancel_rx.changed() => return,
            _ = tokio::time::sleep(Duration::from_millis(disconnect_grace_ms)) => {}
        }
        if *shutdown_rx.borrow()
            || !connections.take_timer_if_current(&tower_id, &session_key, timer_gen)
        {
            return;
        }
        mark_out_of_contact_if_live(
            &store,
            &events_tx,
            &connections,
            &tower_id,
            &session_key,
            None,
        );
    });
}

pub fn transition_sessions_on_boot(
    store: Arc<Store>,
    events_tx: &broadcast::Sender<ServerEvent>,
    connections: Arc<ConnectionRegistry>,
    shutdown_tx: watch::Sender<bool>,
    restart_grace_ms: u64,
) -> Result<(), String> {
    let cfg = store.cfg();
    let boot_now = now_ms();
    let restart_deadline = if restart_grace_ms > 0 {
        Some(boot_now.saturating_add(restart_grace_ms as i64))
    } else {
        None
    };

    let (events, active_waits) = store
        .with_conn(|conn| {
            let tx = conn.transaction().map_err(internal)?;
            tx.execute(
                "UPDATE sessions
                 SET grace_until = NULL
                 WHERE presence = 'out_of_contact' AND grace_until IS NOT NULL AND grace_until <= ?1",
                params![boot_now],
            )
            .map_err(internal)?;

            let mut stmt = tx
                .prepare("SELECT tower_id, key FROM sessions WHERE presence = 'live'")
                .map_err(internal)?;
            let live_keys: Vec<(String, String)> = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(internal)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(internal)?;
            drop(stmt);

            let mut events = Vec::new();
            for (tid, sk) in live_keys {
                let updated = tx
                    .query_row(
                        &format!(
                            "UPDATE sessions
                             SET presence = 'out_of_contact',
                                 presence_changed_at = ?3,
                                 grace_until = ?4
                             WHERE tower_id = ?1 AND key = ?2
                             RETURNING {SESSION_COLS}"
                        ),
                        params![tid, sk, boot_now, restart_deadline],
                        row_to_session,
                    )
                    .map_err(internal)?;
                events.push(insert_presence_event(&tx, cfg, &tid, &updated, boot_now)?);
            }

            let mut wait_stmt = tx
                .prepare(
                    "SELECT tower_id, key, grace_until FROM sessions
                     WHERE presence = 'out_of_contact' AND grace_until IS NOT NULL AND grace_until > ?1",
                )
                .map_err(internal)?;
            let waits: Vec<(String, String, i64)> = wait_stmt
                .query_map(params![boot_now], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .map_err(internal)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(internal)?;
            drop(wait_stmt);

            tx.commit().map_err(internal)?;
            Ok((events, waits))
        })
        .map_err(|e| format!("boot presence transition: {e:?}"))?;

    for ev in events {
        let _ = events_tx.send(ev);
    }
    for (tid, sk, deadline) in active_waits {
        let remaining_ms = (deadline - boot_now).max(0) as u64;
        let (timer_gen, mut cancel_rx) = connections.arm_timer(&tid, &sk);
        let mut shutdown_rx = shutdown_tx.subscribe();
        let store_c = Arc::clone(&store);
        let conns_c = Arc::clone(&connections);
        tokio::spawn(async move {
            if *shutdown_rx.borrow() || *cancel_rx.borrow() {
                return;
            }
            tokio::select! {
                _ = shutdown_rx.changed() => return,
                _ = cancel_rx.changed() => return,
                _ = tokio::time::sleep(Duration::from_millis(remaining_ms)) => {}
            }
            if *shutdown_rx.borrow() || !conns_c.take_timer_if_current(&tid, &sk, timer_gen) {
                return;
            }
            let _ = store_c.with_conn(|conn| {
                conn.execute(
                    "UPDATE sessions SET grace_until = NULL
                     WHERE tower_id = ?1 AND key = ?2 AND presence = 'out_of_contact' AND grace_until = ?3",
                    params![tid, sk, deadline],
                )
                .map_err(internal)
            });
        });
    }
    Ok(())
}

pub fn attach_flight_presence(
    store: &Store,
    tower_id: &str,
    flights: Vec<FlightRecord>,
) -> Result<Vec<FlightView>, StoreError> {
    if flights.is_empty() {
        return Ok(Vec::new());
    }
    let map: HashMap<String, (SessionPresence, String, Option<i64>, Option<i64>)> =
        store.with_conn(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT key, presence, COALESCE(run_id, 'migrated-' || rowid), presence_changed_at, grace_until
                     FROM sessions WHERE tower_id = ?1",
                )
                .map_err(internal)?;
            let rows = stmt
                .query_map(params![tower_id], |r| {
                    let key: String = r.get(0)?;
                    let p = str_to_presence(&r.get::<_, String>(1)?)?;
                    let run_id: String = r.get(2)?;
                    let changed: Option<i64> = r.get(3)?;
                    let grace: Option<i64> = r.get(4)?;
                    Ok((key, (p, run_id, changed, grace)))
                })
                .map_err(internal)?
                .collect::<Result<HashMap<_, _>, _>>()
                .map_err(internal)?;
            Ok(rows)
        })?;
    Ok(flights
        .into_iter()
        .map(|flight| {
            let key = format!("{tower_id}/{}@{}", flight.id, flight.terminal);
            match map.get(&key) {
                Some((presence, run_id, presence_changed_at, grace_until)) => FlightView {
                    flight,
                    presence: Some(*presence),
                    run_id: Some(run_id.clone()),
                    presence_changed_at: *presence_changed_at,
                    grace_until: *grace_until,
                },
                None => FlightView {
                    flight,
                    presence: None,
                    run_id: None,
                    presence_changed_at: None,
                    grace_until: None,
                },
            }
        })
        .collect())
}

fn load_controller_presence_map(
    conn: &Connection,
) -> Result<HashMap<(String, String), SessionPresence>, StoreError> {
    let mut stmt = conn
        .prepare("SELECT tower_id, key, presence FROM sessions")
        .map_err(internal)?;
    stmt.query_map([], |r| {
        Ok((
            (r.get::<_, String>(0)?, r.get::<_, String>(1)?),
            str_to_presence(&r.get::<_, String>(2)?)?,
        ))
    })
    .map_err(internal)?
    .collect::<Result<HashMap<_, _>, _>>()
    .map_err(internal)
}

pub fn attach_tower_presence(
    store: &Store,
    towers: Vec<Tower>,
) -> Result<Vec<TowerView>, StoreError> {
    if towers.is_empty() {
        return Ok(Vec::new());
    }
    let map = store.with_conn(|conn| load_controller_presence_map(conn))?;
    Ok(towers
        .into_iter()
        .map(|tower| {
            let controller_presence = tower
                .controller_terminal_key
                .as_ref()
                .and_then(|k| map.get(&(tower.id.clone(), k.clone())).copied());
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

pub fn presence_name(p: SessionPresence) -> &'static str {
    presence_to_str(p)
}
