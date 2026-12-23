use crate::agents::flights::{FlightRecord, FlightView};
use crate::agents::sessions::contract::{
    RegisterSessionRequest, SessionEndedReason, SessionPresence, SessionPresenceEventData,
    SessionView, UpdateSessionRequest,
};
use crate::agents::towers::TowerView;
use crate::agents::towers::store::{require_active_tower, require_tower};
use crate::auth::store::random_hex;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::store::{Store, StoreError, insert_event_tx, internal, now_ms};
use airport_protocol::Tower;
use rusqlite::{Connection, ErrorCode, OptionalExtension, Transaction, params};
use std::collections::HashMap;
use tokio::sync::broadcast;

pub(crate) const SESSION_COLS: &str =
    "key, terminal, worktree, omp_session_id, run_id, presence, presence_changed_at, ended_reason";

fn str_to_presence(s: &str) -> rusqlite::Result<SessionPresence> {
    match s {
        "live" => Ok(SessionPresence::Live),
        "ended" => Ok(SessionPresence::Ended),
        _ => Err(rusqlite::Error::InvalidColumnType(
            5,
            "presence".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn str_to_reason(s: &str) -> rusqlite::Result<SessionEndedReason> {
    match s {
        "process_gone" => Ok(SessionEndedReason::ProcessGone),
        _ => Err(rusqlite::Error::InvalidColumnType(
            7,
            "ended_reason".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

/// Clear specific server-owned condition marks for a flight session (never touches `unplaced`/`shared`).
fn clear_condition_marks(
    tx: &Transaction<'_>,
    tower_id: &str,
    session_key: &str,
    conditions: &[&str],
) -> Result<(), StoreError> {
    let Some(ft) = session_key.strip_prefix(&format!("{tower_id}/")) else {
        return Ok(());
    };
    for cond in conditions {
        tx.execute(
            "DELETE FROM flight_conditions WHERE tower_id = ?1 AND flight_terminal = ?2 AND condition = ?3",
            params![tower_id, ft, cond],
        )
        .map_err(internal)?;
    }
    Ok(())
}

pub(crate) fn row_to_session(r: &rusqlite::Row<'_>) -> rusqlite::Result<SessionView> {
    let presence_s: String = r.get(5)?;
    let reason_s: Option<String> = r.get(7)?;
    Ok(SessionView {
        key: r.get(0)?,
        terminal: r.get(1)?,
        worktree: r.get(2)?,
        omp_session_id: r.get(3)?,
        run_id: r.get(4)?,
        presence: str_to_presence(&presence_s)?,
        presence_changed_at: r.get(6)?,
        ended_reason: reason_s.as_deref().map(str_to_reason).transpose()?,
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

pub(crate) fn insert_presence_event(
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

fn flight_owner_of_key<'a>(tower_id: &'a str, key: &'a str) -> Option<(&'a str, &'a str)> {
    let rest = key.strip_prefix(tower_id)?.strip_prefix('/')?;
    let (flight, _) = rest.split_once('@')?;
    (!flight.is_empty()).then_some((tower_id, flight))
}

fn format_holder_label(caller_tower: &str, holder_tower: &str, holder_key: &str) -> String {
    match flight_owner_of_key(holder_tower, holder_key) {
        Some((_, flight)) if holder_tower == caller_tower => {
            format!("flight {flight} ({holder_key})")
        }
        Some((_, flight)) => format!("flight {flight}"),
        None if holder_tower == caller_tower => format!("session {holder_key}"),
        None => "another session".into(),
    }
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
                let label = format_holder_label(tower_id, &ot, &ok);
                return Err(StoreError::Conflict(format!(
                    "working copy already held by {label}"
                )));
            }
        }
    }
    if let Some(omp) = omp_session_id {
        let mut stmt = tx
            .prepare(
                "SELECT tower_id, key, presence FROM sessions
                 WHERE omp_session_id = ?1 AND NOT (tower_id = ?2 AND key = ?3)",
            )
            .map_err(internal)?;
        let rows: Vec<(String, String, String)> = stmt
            .query_map(params![omp, tower_id, session_key], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        for (ot, ok, pres) in &rows {
            if pres == "ended" {
                continue;
            }
            let other_flight = flight_owner_of_key(ot, ok);
            let same_flight = own_flight.is_some() && own_flight == other_flight;
            if !same_flight {
                let label = format_holder_label(tower_id, ot, ok);
                return Err(StoreError::Conflict(format!(
                    "omp session id already held by {label}"
                )));
            }
        }
        // Clear omp_session_id on ended rows and on earlier terminal rows of the same flight.
        tx.execute(
            "UPDATE sessions SET omp_session_id = NULL
             WHERE omp_session_id = ?1 AND presence = 'ended' AND NOT (tower_id = ?2 AND key = ?3)",
            params![omp, tower_id, session_key],
        )
        .map_err(internal)?;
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

pub fn register_session(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    req: RegisterSessionRequest,
) -> Result<(SessionView, Option<String>, bool), StoreError> {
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
    let (view, replaced_run, event) = store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        require_active_tower(&tx, tower_id)?;
        let existing: Option<(String, String)> = tx
            .query_row(
                "SELECT run_id, presence FROM sessions WHERE tower_id = ?1 AND key = ?2",
                params![tower_id, req.key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(internal)?;

        let (view, replaced_run, ev) = match existing {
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
                                 run_id = ?6, presence = 'live',
                                 presence_changed_at = ?7, ended_reason = NULL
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
                clear_condition_marks(
                    &tx,
                    tower_id,
                    &req.key,
                    &[
                        "ended",
                        "unregistered",
                        "blocked",
                        "error",
                        "held",
                        "idle",
                    ],
                )?;
                let ev = insert_presence_event(&tx, cfg, tower_id, &view, now)?;
                (view, Some(existing_run), Some(ev))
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
                                     run_id = ?6, presence = 'live',
                                     presence_changed_at = ?7, ended_reason = NULL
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
                    clear_condition_marks(
                        &tx,
                        tower_id,
                        &req.key,
                        &[
                            "ended",
                            "unregistered",
                            "blocked",
                            "error",
                            "held",
                            "idle",
                        ],
                    )?;
                    let ev = insert_presence_event(&tx, cfg, tower_id, &view, now)?;
                    (view, Some(existing_run), Some(ev))
                } else {
                    let view = tx
                        .query_row(
                            &format!(
                                "UPDATE sessions
                                 SET terminal = ?3,
                                     worktree = COALESCE(?4, worktree),
                                     omp_session_id = COALESCE(?5, omp_session_id)
                                 WHERE tower_id = ?1 AND key = ?2
                                 RETURNING {SESSION_COLS}"
                            ),
                            params![
                                tower_id,
                                req.key,
                                req.terminal,
                                req.worktree,
                                req.omp_session_id
                            ],
                            row_to_session,
                        )
                        .map_err(map_session_write_err)?;
                    (view, None, None)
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
                            "INSERT INTO sessions (tower_id, key, terminal, worktree, omp_session_id, run_id, presence, presence_changed_at, ended_reason)
                             VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'live', ?7, NULL)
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
                clear_condition_marks(&tx, tower_id, &req.key, &["unregistered"])?;
                let ev = insert_presence_event(&tx, cfg, tower_id, &view, now)?;
                (view, None, Some(ev))
            }
        };
        tx.commit().map_err(internal)?;
        Ok((view, replaced_run, ev))
    })?;

    let started_run = event.is_some();
    if let Some(ev) = event {
        let _ = events_tx.send(ev);
    }
    Ok((view, replaced_run, started_run))
}

pub fn forget_sessions(
    store: &Store,
    tower_id: &str,
    prefix: &str,
) -> Result<Vec<(String, String)>, StoreError> {
    if prefix.is_empty() {
        return Err(StoreError::BadRequest("prefix must be non-empty".into()));
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        require_tower(&tx, tower_id)?;
        let mut stmt = tx
            .prepare("SELECT key, run_id FROM sessions WHERE tower_id = ?1 AND instr(key, ?2) = 1")
            .map_err(internal)?;
        let rows: Vec<(String, String)> = stmt
            .query_map(params![tower_id, prefix], |r| Ok((r.get(0)?, r.get(1)?)))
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
        Ok(rows)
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
        // A restarted flight (`--continue`) registers under a new terminal key and transfers its
        // own omp_session_id off its earlier terminal row.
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
                 omp_session_id = COALESCE(?5, omp_session_id)
             WHERE tower_id = ?1 AND key = ?2 AND terminal = ?3",
            params![
                tower_id,
                session_key,
                req.terminal,
                req.worktree,
                req.omp_session_id,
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

pub fn check_sse_session_run(
    store: &Store,
    tower_id: &str,
    session_key: &str,
    req_run_id: Option<&str>,
) -> Result<Option<String>, StoreError> {
    store.with_conn(|conn| {
        let current: Option<(String, String)> = conn
            .query_row(
                "SELECT run_id, presence FROM sessions WHERE tower_id = ?1 AND key = ?2",
                params![tower_id, session_key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(internal)?;
        let Some((run_id, presence)) = current else {
            return Ok(None);
        };
        if presence == "ended" {
            return Err(StoreError::Conflict("session run has ended".into()));
        }
        if let Some(r) = req_run_id
            && r != run_id
        {
            return Err(StoreError::Conflict("stale session run".into()));
        }
        Ok(Some(run_id))
    })
}

pub fn attach_flight_presence(
    store: &Store,
    tower_id: &str,
    flights: Vec<FlightRecord>,
) -> Result<Vec<FlightView>, StoreError> {
    if flights.is_empty() {
        return Ok(Vec::new());
    }
    let map: HashMap<String, (SessionPresence, String, Option<i64>)> = store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT key, presence, run_id, presence_changed_at
                 FROM sessions WHERE tower_id = ?1",
            )
            .map_err(internal)?;
        let rows = stmt
            .query_map(params![tower_id], |r| {
                let key: String = r.get(0)?;
                let p = str_to_presence(&r.get::<_, String>(1)?)?;
                let run_id: String = r.get(2)?;
                let changed: Option<i64> = r.get(3)?;
                Ok((key, (p, run_id, changed)))
            })
            .map_err(internal)?
            .collect::<Result<HashMap<_, _>, _>>()
            .map_err(internal)?;
        Ok(rows)
    })?;
    Ok(flights
        .into_iter()
        .map(|flight| {
            let key = airport_machine::flight_state::flight_session_key(
                tower_id,
                &flight.callsign,
                &flight.terminal,
            );
            match map.get(&key) {
                Some((presence, run_id, presence_changed_at)) => FlightView {
                    flight,
                    presence: Some(*presence),
                    run_id: Some(run_id.clone()),
                    presence_changed_at: *presence_changed_at,
                },
                None => FlightView {
                    flight,
                    presence: None,
                    run_id: None,
                    presence_changed_at: None,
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
            let controller_presence = map
                .get(&(tower.id.clone(), format!("controller:{}", tower.id)))
                .copied()
                .or_else(|| {
                    tower
                        .controller_terminal_key
                        .as_ref()
                        .and_then(|k| map.get(&(tower.id.clone(), k.clone())).copied())
                });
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
