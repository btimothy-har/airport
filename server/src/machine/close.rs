//! `POST /api/v1/machine/towers/{tower_id}/flights/{flight_id}/close`.

use std::path::{Path, PathBuf};
use std::time::Duration;

use airport_machine::copies::{CopyContext, RandomUuid, Repo, WorkingCopy, remove_copy};
use airport_machine::flight_state::{flight_session_key, flight_session_prefix};
use airport_machine::host::{ProcessEnv, SystemClock, user_home_from_env};
use airport_machine::run::SystemRunner;
use airport_machine::transcripts::{omp_sessions_folder, session_files};
use airport_protocol::{CloseFlightResponse, WorkingCopyRecord};
use axum::Json;
use axum::extract::{Path as AxumPath, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

use crate::agents::flights::{close_store, store as flights_store};
use crate::agents::require_tower_access;
use crate::agents::sessions::store as sessions_store;
use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::identifiers::format_flight_label;
use crate::machine::live::{
    conflict, flight_of, flight_terminal, load_active_tower, others_in_worktree,
    read_live_terminals,
};
use crate::routes::{AppState, map_err};
use crate::store::StoreError;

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
    let flight = match flight_of(&state, &tower.id, &flights, &flight_id) {
        Ok(f) => f.clone(),
        Err(resp) => return resp,
    };
    let live = match read_live_terminals(&state) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let flight_label = format_flight_label(&flight.callsign, &flight.id);

    let settling_guard = state.machine.hold_settling_terminal(&flight.terminal);
    if flight_terminal(&live, &tower.id, &flight.callsign, &flight.terminal).is_some() {
        let client = match state.machine.herdr_client() {
            Ok(c) => c,
            Err(err) => return map_err(err),
        };
        if let Err(err) = client.end_terminal(&flight.terminal, END_TIMEOUT).await {
            return api_error(
                StatusCode::BAD_GATEWAY,
                "herdr_error",
                format!(
                    "flight {flight_label}: terminal {} could not be ended ({err}): end it, then close again",
                    flight.terminal
                ),
            );
        }
    }

    let key = flight_session_key(&tower.id, &flight.callsign, &flight.terminal);
    let prefix = flight_session_prefix(&tower.id, &flight.callsign);
    let omp_id = sessions_store::list_sessions(&state.store, &tower.id, Some(&prefix))
        .ok()
        .and_then(|rows| {
            let own: Vec<_> = rows
                .into_iter()
                .filter(|r| r.agent_id == flight.pilot_agent_id)
                .collect();
            own.iter()
                .find(|r| {
                    r.key == key && r.omp_session_id.as_deref().is_some_and(|s| !s.is_empty())
                })
                .and_then(|r| r.omp_session_id.clone())
                .or_else(|| {
                    own.into_iter()
                        .find_map(|r| r.omp_session_id.filter(|s| !s.is_empty()))
                })
        });

    let settled = match close_store::settle_and_delete_flight(
        &state.store,
        &tower.id,
        &flight.id,
        &flight.callsign,
        &flight.terminal,
    ) {
        Ok(s) => s,
        Err(StoreError::Conflict(msg)) => return conflict(msg),
        Err(err) => return map_err(err),
    };
    for (token_id, token_file) in settled.revoked_tokens {
        state.connections.close_token(&token_id);
        if let Some(path) = token_file {
            let _ = std::fs::remove_file(path);
        }
    }
    let space_dir = state.machine.airport_home.join("spaces").join(&tower.id);
    let _ =
        std::fs::remove_file(space_dir.join(format!("flight-{}.token", flight.callsign.as_str())));
    let _ = std::fs::remove_file(
        space_dir.join(format!("flight-{}.token-id", flight.callsign.as_str())),
    );
    for (sess_key, run_id) in settled.ended_sessions {
        if !run_id.is_empty() {
            state
                .connections
                .close_session_run(&tower.id, &sess_key, &run_id);
        }
    }
    for ev in settled.events {
        let _ = state.events_tx.send(ev);
    }
    if let Some(plan_id) = settled.ended_plan {
        state.plan_checks.cleanup_closed_plan(plan_id);
    }
    let released_tickets = settled.released_tickets;
    drop(settling_guard);

    let others = match others_in_worktree(
        &state,
        &tower,
        &flight.id,
        &flight.repo,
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
            let _ = airport_machine::copies::cleanup_nested_checkouts(
                &wc.path,
                &std::collections::HashSet::new(),
                &SystemRunner,
            );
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
        match close_store::open_assigned_tickets(&state.store, &tower.place_key, &flight.id) {
            Ok(ids) => ids,
            Err(err) => return map_err(err),
        };

    let mut lines = vec![format!("closed {flight_label}")];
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
            flight_id: flight.id.clone(),
            callsign: flight.callsign.clone(),
            transcript_path,
            patch_path,
            released_tickets,
            unclaimed_assigned_tickets,
            text: lines.join("\n"),
        }),
    )
        .into_response()
}
