//! `POST /api/v1/machine/towers/{tower_id}/flights/{flight_id}/start`.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use airport_machine::TerminalState;
use airport_machine::copies::{
    CopyContext, CopyError, RandomUuid, Repo, ServerCopyOptions, WorkingCopy, could_not_make,
    drop_fresh, make_copy,
};
use airport_machine::flight_state::{SessionState, flight_session_key, is_main};
use airport_machine::host::{ProcessEnv, SystemClock, user_home_from_env, user_shell};
use airport_machine::launch::LaunchRestart;
use airport_machine::run::SystemRunner;
use airport_protocol::{FlightRecord, StartFlightResponse, WorkingCopyRecord};
use axum::Json;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

use crate::agents::flights::upsert::upsert_flight;
use crate::agents::flights::{close_store, store as flights_store};
use crate::agents::require_tower_access;
use crate::agents::sessions::store as sessions_store;
use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::identifiers::format_flight_label;
use crate::machine::launch::{END_WAIT, LaunchError, LaunchErrorKind, LaunchSpec, launch_flight};
use crate::machine::live::{
    conflict, controller_terminal, flight_of, flight_terminal, load_active_tower,
    others_in_worktree, read_live_terminals, session_state_of_terminal, tower_label,
};
use crate::places::store as places_store;
use crate::routes::{AppState, map_err};
use crate::store::{StoreError, now_ms};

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
        "Assigned to its earlier session and not claimed: {list}: assign them again"
    ))
}

fn store_error_message(err: &StoreError) -> &str {
    match err {
        StoreError::BadRequest(m)
        | StoreError::Forbidden(m)
        | StoreError::NotFound(m)
        | StoreError::Conflict(m)
        | StoreError::Internal(m) => m,
    }
}

fn with_store_message(err: StoreError, msg: String) -> StoreError {
    match err {
        StoreError::BadRequest(_) => StoreError::BadRequest(msg),
        StoreError::Forbidden(_) => StoreError::Forbidden(msg),
        StoreError::NotFound(_) => StoreError::NotFound(msg),
        StoreError::Conflict(_) => StoreError::Conflict(msg),
        StoreError::Internal(_) => StoreError::Internal(msg),
    }
}

enum StartFailure {
    Herdr(String),
    Launch(LaunchError),
    Store(StoreError),
}

pub async fn start_flight(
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
    let flight = match flight_of(&state, &tower.id, &flights, &flight_id) {
        Ok(f) => f.clone(),
        Err(resp) => return resp,
    };
    let live = match read_live_terminals(&state) {
        Ok(t) => t,
        Err(resp) => return resp,
    };

    let flight_label = format_flight_label(&flight.callsign, &flight.id);
    let own_term = flight_terminal(&live, &tower.id, &flight.callsign, &flight.terminal).cloned();
    let sess_state = session_state_of_terminal(own_term.as_ref(), flight.launched, now_ms());
    let session_key = flight_session_key(&tower.id, &flight.callsign, &flight.terminal);
    let session_row =
        match sessions_store::list_sessions(&state.store, &tower.id, Some(&session_key)) {
            Ok(rows) => rows.into_iter().find(|r| r.key == session_key),
            Err(err) => return map_err(err),
        };
    let unplaced = sess_state == SessionState::Live
        && session_row
            .as_ref()
            .and_then(|r| r.worktree.as_deref())
            .is_some_and(|w| !w.is_empty() && is_main(&flight, Path::new(w)));
    if sess_state == SessionState::Starting || (sess_state == SessionState::Live && !unplaced) {
        return conflict(format!(
            "flight {flight_label} is already running as {}",
            flight.terminal
        ));
    }

    let probe = Path::new(&flight.copy.path).join(".git");
    let worktree = probe.exists().then(|| PathBuf::from(&flight.copy.path));
    let reveal_other_towers = auth.identity.role == TokenRole::Human;

    if let Some(wt) = worktree.as_deref() {
        let others = match others_in_worktree(
            &state,
            &tower,
            &flight.id,
            &flight.repo,
            wt,
            &live,
            reveal_other_towers,
        ) {
            Ok(o) => o,
            Err(resp) => return resp,
        };
        if !others.is_empty() {
            return conflict(format!(
                "flight {flight_label}: its worktree {} is the worktree of {}: bring it to the user",
                wt.display(),
                others.join(", ")
            ));
        }
    }

    let client = match state.machine.herdr_client() {
        Ok(c) => c,
        Err(err) => return map_err(err),
    };

    // Run the mutating sequence inside a spawned task owning `tower_guard` so a dropped HTTP
    // request cannot unlock mid-`make_copy`, skip old-session settle, or leak a remade copy.
    let state_owned = state.clone();
    let result = tokio::spawn(async move {
        let _tower_guard = tower_guard;
        let copy_repo = Repo {
            main: PathBuf::from(&flight.repo.main),
            label: flight.repo.label.clone(),
        };
        let made_copy: Option<WorkingCopy> = if worktree.is_none() {
            let place = match places_store::resolve_place(&state_owned.store, &tower.place_key) {
                Ok(p) => p,
                Err(err) => return map_err(err),
            };
            let repo_for_make = copy_repo.clone();
            let id_for_make = flight.callsign.as_str().to_string();
            let place_key_for_make = tower.place_key.clone();
            let made = tokio::task::spawn_blocking(move || {
                let env = ProcessEnv;
                let Some(user_home) = user_home_from_env(&env) else {
                    return Err(StoreError::Internal(
                        "cannot locate user home directory".into(),
                    ));
                };
                let clock = SystemClock;
                let copy_ctx = CopyContext {
                    runner: &SystemRunner,
                    env: &env,
                    clock: &clock,
                    uuid: &RandomUuid,
                    user_home,
                    shell: user_shell(&env),
                };
                Ok(make_copy(
                    &copy_ctx,
                    &repo_for_make,
                    &id_for_make,
                    ServerCopyOptions {
                        tower_dir: Path::new(&place_key_for_make),
                        place: place.as_ref(),
                    },
                )
                .map_err(|e| could_not_make(&id_for_make, e).message))
            })
            .await;
            match made {
                Ok(Ok(Ok(copy))) => Some(copy),
                Ok(Ok(Err(msg))) => {
                    return api_error(StatusCode::BAD_GATEWAY, "worktree_failed", msg);
                }
                Ok(Err(err)) => return map_err(err),
                Err(err) => {
                    return map_err(StoreError::Internal(format!(
                        "make_copy task failed: {err}"
                    )));
                }
            }
        } else {
            None
        };

        let mut back: Vec<String> = Vec::new();
        let mut released_tickets: Vec<i64> = Vec::new();
        let mut unclaimed_assigned_tickets: Vec<i64> = Vec::new();
        let cas_conflict = Arc::new(AtomicBool::new(false));
        let record_store_err: Arc<Mutex<Option<StoreError>>> = Arc::new(Mutex::new(None));
        let saved_flight: Arc<Mutex<Option<FlightRecord>>> = Arc::new(Mutex::new(None));

        let outcome: Result<String, StartFailure> = async {
            let settling_guard = state_owned.machine.hold_settling_terminal(&flight.terminal);
            if let Some(listed) = own_term.as_ref()
                && let Err(err) = client.end_terminal(&flight.terminal, END_WAIT).await
                && listed.state == TerminalState::Live
            {
                return Err(StartFailure::Herdr(format!(
                    "flight {flight_label}: terminal {} could not be ended ({err}): end it, then start again",
                    flight.terminal
                )));
            }
            let settled = close_store::settle_session_for_restart(
                &state_owned.store,
                &tower.id,
                &flight.id,
                &flight.terminal,
            )
            .map_err(StartFailure::Store)?;
            for (sess_key, run_id) in settled.ended_sessions {
                if !run_id.is_empty() {
                    state_owned
                        .connections
                        .close_session_run(&tower.id, &sess_key, &run_id);
                }
            }
            for ev in settled.events {
                let _ = state_owned.events_tx.send(ev);
            }
            drop(settling_guard);

            released_tickets = settled.released_tickets;
            if !released_tickets.is_empty() {
                let ids = released_tickets
                    .iter()
                    .map(|n| format!("#{n}"))
                    .collect::<Vec<_>>()
                    .join(", ");
                back.push(format!("Back in the queue: {ids}"));
            }

            unclaimed_assigned_tickets = close_store::open_assigned_tickets(
                &state_owned.store,
                &tower.place_key,
                &flight.id,
            )
            .map_err(StartFailure::Store)?;
            if let Some(line) = format_assigned(&unclaimed_assigned_tickets) {
                back.push(line);
            }

            let restart = if worktree.is_some() {
                LaunchRestart::Continued
            } else {
                LaunchRestart::Remade {
                    was: flight.copy.path.clone(),
                }
            };
            let mut next_flight = flight.to_upsert();
            if let Some(c) = &made_copy {
                next_flight.copy = WorkingCopyRecord::from(c);
            }
            let wt_path = worktree
                .as_deref()
                .or_else(|| made_copy.as_ref().map(|c| c.path.as_path()));
            let label = tower_label(&tower);
            let mut spec = LaunchSpec::new(label, Path::new(&flight.repo.main), wt_path);
            spec.restart = Some(&restart);
            spec.parent = tower
                .controller
                .as_ref()
                .filter(|c| {
                    controller_terminal(&live, &tower.id, &c.terminal)
                        .is_some_and(|t| t.state == TerminalState::Live)
                })
                .map(|c| c.terminal.as_str());
            spec.reveal_other_towers = reveal_other_towers;

            let store_rec = state_owned.store.clone();
            let events_rec = state_owned.events_tx.clone();
            let tower_rec = tower.id.clone();
            let id_rec = flight.id.clone();
            let label_rec = flight_label.clone();
            let old_term_rec = flight.terminal.clone();
            let conflict_rec = Arc::clone(&cas_conflict);
            let record_err_rec = Arc::clone(&record_store_err);
            let saved_rec = Arc::clone(&saved_flight);

            launch_flight(
                &state_owned,
                &client,
                &tower,
                &flight.id,
                &next_flight,
                spec,
                move |next| match upsert_flight(
                    &store_rec,
                    &events_rec,
                    &tower_rec,
                    &id_rec,
                    next.clone(),
                    Some(&old_term_rec),
                ) {
                    Ok(saved) => {
                        let fid = saved.id.clone();
                        *saved_rec.lock().unwrap_or_else(|e| e.into_inner()) = Some(saved);
                        Ok(fid)
                    }
                    Err(StoreError::Conflict(msg)) => {
                        conflict_rec.store(true, Ordering::SeqCst);
                        if msg.contains("is on terminal") {
                            Err(format!("flight {label_rec} was started by another command"))
                        } else {
                            Err(msg)
                        }
                    }
                    Err(err) => {
                        let msg = store_error_message(&err).to_string();
                        *record_err_rec.lock().unwrap_or_else(|e| e.into_inner()) = Some(err);
                        Err(msg)
                    }
                },
            )
            .await
            .map_err(StartFailure::Launch)
        }
        .await;

        match outcome {
            Ok(address) => {
                let wt_display = worktree
                    .as_deref()
                    .or_else(|| made_copy.as_ref().map(|c| c.path.as_path()))
                    .map(|p| p.display().to_string())
                    .unwrap_or_default();
                let mut lines = vec![format!(
                    "started {flight_label} again as {address} in {wt_display}"
                )];
                if let Some(c) = &made_copy {
                    lines.push(format!(
                        "Its working copy {} was gone: made {}; the branches stay in the repository",
                        flight.copy.path,
                        c.path.display()
                    ));
                }
                lines.extend(back);
                let updated_flight = saved_flight
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take()
                    .expect("launch_flight returned Ok without running record");
                (
                    StatusCode::OK,
                    Json(StartFlightResponse {
                        flight: updated_flight,
                        remade_copy: made_copy.is_some(),
                        released_tickets,
                        unclaimed_assigned_tickets,
                        text: lines.join("\n"),
                    }),
                )
                    .into_response()
            }
            Err(failure) => {
                let (base_msg, still_running, status_kind) = match failure {
                    StartFailure::Herdr(msg) => (msg, false, FailureResponse::Herdr),
                    StartFailure::Store(err) => (
                        store_error_message(&err).to_string(),
                        false,
                        FailureResponse::Store(err),
                    ),
                    StartFailure::Launch(mut err) => {
                        if !err.still_running
                            && let Some(updated) = saved_flight
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .take()
                            && let Err(restore_err) = upsert_flight(
                                &state_owned.store,
                                &state_owned.events_tx,
                                &tower.id,
                                &flight.id,
                                flight.to_upsert(),
                                Some(&updated.terminal),
                            )
                        {
                            err.message.push_str(&format!(
                                "; flight {flight_label} could not be restored to {} ({})",
                                flight.terminal,
                                store_error_message(&restore_err)
                            ));
                        }
                        let resp_kind = if cas_conflict.load(Ordering::SeqCst)
                            || err.kind == LaunchErrorKind::SharedWorktree
                        {
                            FailureResponse::Conflict
                        } else if let Some(store_err) = record_store_err
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .take()
                        {
                            FailureResponse::Store(store_err)
                        } else if err.kind == LaunchErrorKind::Internal {
                            FailureResponse::Internal
                        } else {
                            FailureResponse::Launch
                        };
                        (err.message, err.still_running, resp_kind)
                    }
                };
                let mut msg = if let Some(c) = made_copy {
                    tokio::task::spawn_blocking(move || {
                        let env = ProcessEnv;
                        let Some(user_home) = user_home_from_env(&env) else {
                            return base_msg;
                        };
                        let clock = SystemClock;
                        let copy_ctx = CopyContext {
                            runner: &SystemRunner,
                            env: &env,
                            clock: &clock,
                            uuid: &RandomUuid,
                            user_home,
                            shell: user_shell(&env),
                        };
                        drop_fresh(
                            &copy_ctx,
                            &copy_repo,
                            &c,
                            CopyError::new(base_msg),
                            still_running,
                        )
                        .message
                    })
                    .await
                    .unwrap_or_else(|e| format!("drop_fresh task failed: {e}"))
                } else {
                    base_msg
                };
                if !back.is_empty() {
                    msg.push('\n');
                    msg.push_str(&back.join("\n"));
                }
                match status_kind {
                    FailureResponse::Conflict => conflict(msg),
                    FailureResponse::Herdr => api_error(StatusCode::BAD_GATEWAY, "herdr_error", msg),
                    FailureResponse::Launch => {
                        api_error(StatusCode::BAD_GATEWAY, "launch_failed", msg)
                    }
                    FailureResponse::Store(err) => map_err(with_store_message(err, msg)),
                    FailureResponse::Internal => map_err(StoreError::Internal(msg)),
                }
            }
        }
    })
    .await;

    match result {
        Ok(resp) => resp,
        Err(err) => map_err(StoreError::Internal(format!(
            "start_flight task failed: {err}"
        ))),
    }
}

enum FailureResponse {
    Conflict,
    Herdr,
    Launch,
    Store(StoreError),
    Internal,
}
