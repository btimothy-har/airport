//! `POST /api/v1/machine/towers/{tower_id}/flights/{flight_id}/close`.

use std::path::{Path, PathBuf};
use std::time::Duration;

use airport_machine::copies::{CopyContext, RandomUuid, Repo, WorkingCopy, remove_copy};
use airport_machine::flight_state::{flight_session_key, flight_session_prefix};
use airport_machine::host::{ProcessEnv, SystemClock, user_home_from_env};
use airport_machine::run::SystemRunner;
use airport_machine::transcripts::{omp_sessions_folder, session_files};
use airport_protocol::{CloseFlightResponse, FlightRecord, WorkingCopyRecord};
use axum::Json;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use rusqlite::{OptionalExtension, TransactionBehavior, params};

use crate::agents::flights::{FlightEventData, store as flights_store};
use crate::agents::require_tower_access;
use crate::agents::sessions::store::{
    self as sessions_store, SESSION_COLS, insert_presence_event, row_to_session,
};
use crate::auth::{AuthUser, TokenRole, store as auth_store};
use crate::contract::{EventType, ServerEventData, api_error};
use crate::machine::live::{
    conflict, flight_of, load_active_tower, others_in_worktree, read_live_terminals,
};
use crate::routes::{AppState, map_err};
use crate::store::{StoreError, insert_event_tx, internal, now_ms};
use crate::tickets::updates::release_tickets_for_holder_tx;

const END_TIMEOUT: Duration = Duration::from_secs(5);

fn working_copy_of(record: &WorkingCopyRecord) -> WorkingCopy {
    WorkingCopy {
        kind: record.kind,
        path: PathBuf::from(&record.path),
        branch: record.branch.clone(),
        base: record.base.clone(),
        subfolder: record.subfolder.clone(),
    }
}

/// Atomically verifies the flight is still on `flight.terminal` (CAS), revokes its pilot tokens,
/// settles its non-ended sessions, releases exact-holder tickets with `"the flight was closed"`,
/// and deletes the flight row in one `Immediate` transaction.
fn settle_and_delete_flight(
    state: &AppState,
    tower_id: &str,
    flight: &FlightRecord,
) -> Result<Vec<i64>, StoreError> {
    let cfg = state.store.cfg();
    let now = now_ms();
    let own_key = flight_session_key(tower_id, &flight.id, &flight.terminal);
    let prefix = flight_session_prefix(tower_id, &flight.id);
    let (released_ids, revoked_tokens, to_close, events) = state.store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let current: Option<String> = tx
            .query_row(
                "SELECT terminal FROM flights WHERE tower_id = ?1 AND id = ?2",
                params![tower_id, &flight.id],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        match current {
            None => {
                return Err(StoreError::NotFound(format!(
                    "flight '{}' not found in tower '{tower_id}'",
                    flight.id
                )));
            }
            Some(cur) if cur != flight.terminal => {
                return Err(StoreError::Conflict(format!(
                    "flight {} was started or closed by another command",
                    flight.id
                )));
            }
            Some(_) => {}
        }

        let revoked_tokens =
            auth_store::revoke_flight_tokens_tx(&tx, tower_id, &flight.id, now)?;

        let mut stmt = tx
            .prepare(&format!(
                "UPDATE sessions
                 SET presence = 'ended', ended_reason = 'process_gone',
                     grace_until = NULL, presence_changed_at = ?4
                 WHERE tower_id = ?1 AND (key = ?2 OR instr(key, ?3) = 1) AND presence != 'ended'
                 RETURNING {SESSION_COLS}"
            ))
            .map_err(internal)?;
        let ended_rows = stmt
            .query_map(params![tower_id, &own_key, &prefix, now], row_to_session)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        drop(stmt);

        let mut events = Vec::new();
        let mut to_close = Vec::new();
        let mut holders = vec![own_key.clone()];
        for row in &ended_rows {
            events.push(insert_presence_event(&tx, cfg, tower_id, row, now)?);
            to_close.push((row.key.clone(), row.run_id.clone()));
            if !holders.contains(&row.key) {
                holders.push(row.key.clone());
            }
        }
        let mut released_ids = Vec::new();
        for holder in &holders {
            let (tickets, ticket_evs) = release_tickets_for_holder_tx(
                &tx,
                cfg,
                holder,
                "airport",
                "the flight was closed",
                Some(tower_id),
                now,
            )?;
            released_ids.extend(tickets.into_iter().map(|t| t.id));
            events.extend(ticket_evs);
        }
        released_ids.sort_unstable();
        released_ids.dedup();

        tx.execute(
            "DELETE FROM flights WHERE tower_id = ?1 AND id = ?2",
            params![tower_id, &flight.id],
        )
        .map_err(internal)?;
        let ft = format!("{}@{}", flight.id, flight.terminal);
        tx.execute(
            "DELETE FROM flight_conditions
             WHERE tower_id = ?1 AND flight_terminal = ?2 AND condition NOT IN ('unplaced', 'shared')",
            params![tower_id, ft],
        )
        .map_err(internal)?;
        events.push(insert_event_tx(
            &tx,
            cfg,
            EventType::FlightUpdated,
            Some(tower_id.to_string()),
            now,
            ServerEventData::FlightUpdated(FlightEventData {
                tower_id: tower_id.to_string(),
                flight_id: flight.id.clone(),
                removed: true,
            }),
        )?);
        tx.commit().map_err(internal)?;
        Ok((released_ids, revoked_tokens, to_close, events))
    })?;

    for (token_id, token_file) in revoked_tokens {
        state.connections.close_token(&token_id);
        if let Some(path) = token_file {
            let _ = std::fs::remove_file(path);
        }
    }
    let space_dir = state.machine.airport_home.join("spaces").join(tower_id);
    let _ = std::fs::remove_file(space_dir.join(format!("flight-{}.token", flight.id)));
    let _ = std::fs::remove_file(space_dir.join(format!("flight-{}.token-id", flight.id)));
    for (key, run_id) in to_close {
        state.connections.cancel_timer(tower_id, &key);
        if !run_id.is_empty() {
            state.connections.close_session_run(tower_id, &key, &run_id);
        }
    }
    for ev in events {
        let _ = state.events_tx.send(ev);
    }
    Ok(released_ids)
}

fn open_assigned_tickets(
    state: &AppState,
    place_key: &str,
    terminal: &str,
) -> Result<Vec<i64>, StoreError> {
    state.store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT id FROM tickets
                 WHERE assigned_to = ?1 AND place_key = ?2 AND holder IS NULL AND state != 'closed'
                 ORDER BY id ASC",
            )
            .map_err(internal)?;
        stmt.query_map(params![terminal, place_key], |r| r.get(0))
            .map_err(internal)?
            .collect::<Result<Vec<i64>, _>>()
            .map_err(internal)
    })
}

fn format_assigned(ids: &[i64]) -> Option<String> {
    if ids.is_empty() {
        return None;
    }
    let list = ids
        .iter()
        .map(|n| format!("#{n}"))
        .collect::<Vec<_>>()
        .join(", ");
    Some(format!(
        "Assigned to it and not claimed: {list}: assign them to another flight"
    ))
}

pub async fn close_flight(
    State(state): State<AppState>,
    auth: AuthUser,
    AxumPath((tower_id, flight_id)): AxumPath<(String, String)>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let tower_guard = state.machine.tower_lock(&tower_id).lock_owned().await;

    let tower = match load_active_tower(&state, &tower_id) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let flights = match flights_store::list_flights(&state.store, &tower.id) {
        Ok(f) => f,
        Err(err) => return map_err(err),
    };
    let flight = match flight_of(&flights, &flight_id) {
        Ok(f) => f.clone(),
        Err(resp) => return resp,
    };
    let live = match read_live_terminals(&state) {
        Ok(t) => t,
        Err(resp) => return resp,
    };

    let settling_guard = state.machine.hold_settling_terminal(&flight.terminal);
    let client = match state.machine.herdr_client() {
        Ok(c) => c,
        Err(err) => return map_err(err),
    };
    if let Err(err) = client.end_terminal(&flight.terminal, END_TIMEOUT).await {
        return api_error(
            StatusCode::BAD_GATEWAY,
            "herdr_error",
            format!(
                "flight {flight_id}: terminal {} could not be ended ({err}): end it, then close again",
                flight.terminal
            ),
        );
    }

    let key = flight_session_key(&tower.id, &flight.id, &flight.terminal);
    let prefix = flight_session_prefix(&tower.id, &flight.id);
    let omp_id = sessions_store::list_sessions(&state.store, &tower.id, Some(&prefix))
        .ok()
        .and_then(|rows| {
            rows.iter()
                .find(|r| r.key == key)
                .and_then(|r| r.omp_session_id.clone())
                .or_else(|| rows.into_iter().find_map(|r| r.omp_session_id))
        });

    let released_tickets = match settle_and_delete_flight(&state, &tower.id, &flight) {
        Ok(ids) => ids,
        Err(StoreError::Conflict(msg)) => return conflict(msg),
        Err(err) => return map_err(err),
    };
    drop(settling_guard);

    let others = match others_in_worktree(
        &state,
        &tower,
        &flight,
        Path::new(&flight.copy.path),
        &live,
        auth.identity.role == TokenRole::Human,
    ) {
        Ok(o) => o,
        Err(resp) => return resp,
    };
    let (copy_line, patch_path) = if !others.is_empty() {
        (
            format!(
                "Its working copy stays at {}: {} works there",
                flight.copy.path,
                others.join(", ")
            ),
            None,
        )
    } else if flight.copy.custom.as_deref().is_some_and(|c| !c.is_empty()) {
        (
            format!(
                "Its working copy stays at {}: its place has no clean command",
                flight.copy.path
            ),
            None,
        )
    } else {
        let copy_repo = Repo {
            main: PathBuf::from(&flight.repo.main),
            label: flight.repo.label.clone(),
        };
        let wc = working_copy_of(&flight.copy);
        let copy_path_display = flight.copy.path.clone();
        let removed = tokio::task::spawn_blocking(move || {
            let _tower_guard = tower_guard;
            let env = ProcessEnv;
            let Some(user_home) = user_home_from_env(&env) else {
                return (
                    format!(
                        "Its working copy stays at {copy_path_display}: cannot locate user home directory"
                    ),
                    None,
                );
            };
            let clock = SystemClock;
            let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/sh".into());
            let copy_ctx = CopyContext {
                runner: &SystemRunner,
                env: &env,
                clock: &clock,
                uuid: &RandomUuid,
                user_home,
                shell,
            };
            let res = remove_copy(&copy_ctx, &copy_repo, &wc);
            (res.line, res.patch_path.map(|p| p.display().to_string()))
        })
        .await;
        match removed {
            Ok(pair) => pair,
            Err(err) => {
                return map_err(StoreError::Internal(format!(
                    "remove_copy task failed: {err}"
                )));
            }
        }
    };

    let transcript_path = omp_id.as_deref().and_then(|id| {
        omp_sessions_folder(&ProcessEnv, None)
            .ok()
            .and_then(|root| session_files(&root, &[id]).remove(id))
            .map(|p| p.display().to_string())
    });
    let unclaimed_assigned_tickets =
        match open_assigned_tickets(&state, &tower.place_key, &flight.terminal) {
            Ok(ids) => ids,
            Err(err) => return map_err(err),
        };

    let mut lines = vec![format!("closed {flight_id}")];
    if !released_tickets.is_empty() {
        let ids = released_tickets
            .iter()
            .map(|n| format!("#{n}"))
            .collect::<Vec<_>>()
            .join(", ");
        lines.push(format!("Back in the queue: {ids}"));
    }
    if let Some(line) = format_assigned(&unclaimed_assigned_tickets) {
        lines.push(line);
    }
    if !copy_line.is_empty() {
        lines.push(copy_line);
    }
    if let Some(path) = &transcript_path {
        lines.push(format!("Its session file: {path}"));
    }

    (
        StatusCode::OK,
        Json(CloseFlightResponse {
            flight_id,
            transcript_path,
            patch_path,
            released_tickets,
            unclaimed_assigned_tickets,
            text: lines.join("\n"),
        }),
    )
        .into_response()
}
