//! `POST /api/v1/machine/towers/{tower_id}/flights/{flight_id}/park`.

use crate::agents::flights::store as flights_store;
use crate::auth::AuthUser;
use crate::contract::api_error;
use crate::identifiers::format_flight_label;
use crate::machine::live::{
    conflict, flight_of, flight_terminal, load_active_tower, read_live_terminals,
};
use crate::machine::routes::require_human_or_own_flight;
use crate::routes::{AppState, map_err};
use crate::store::StoreError;
use airport_machine::TerminalState;
use airport_machine::herdr_app::park_terminal;
use airport_machine::run::SystemRunner;
use airport_protocol::ParkFlightResponse;
use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

pub async fn park_flight(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((tower_id, flight_id)): Path<(String, String)>,
) -> Response {
    if auth.identity.role == crate::auth::TokenRole::Controller {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "controllers cannot perform this action",
        );
    }
    if let Err(resp) = crate::agents::require_tower_access(&auth, &tower_id, true) {
        return resp;
    }

    let guard = state.machine.tower_lock(&tower_id).lock_owned().await;

    let tower = match load_active_tower(&state, &tower_id) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let flights = match flights_store::list_flights(&state.store, &tower.id) {
        Ok(f) => f,
        Err(err) => return map_err(err),
    };
    let flight = match flight_of(&state, &tower.id, &flights, &flight_id) {
        Ok(f) => f,
        Err(resp) => return resp,
    };
    if let Err(resp) = require_human_or_own_flight(&auth, &tower.id, &flight.id) {
        return resp;
    }
    let live = match read_live_terminals(&state) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let ended = || {
        conflict(format!(
            "flight {}'s session has ended",
            format_flight_label(&flight.callsign, &flight.id)
        ))
    };
    let Some(term) = flight_terminal(&live, &tower.id, &flight.callsign, &flight.terminal) else {
        return ended();
    };
    if term.state != TerminalState::Live {
        return ended();
    }
    if term.labels.get("herdr.tab").is_none_or(String::is_empty) {
        return conflict(format!("{} is in no tab: nothing to park", flight.terminal));
    }

    let terminal = flight.terminal.clone();
    let env = state.machine.subprocess_env();
    let call_terminal = terminal.clone();
    let outcome = tokio::task::spawn_blocking(move || {
        let _guard = guard;
        let env_refs: Vec<(&str, String)> =
            env.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
        park_terminal(&SystemRunner, &env_refs, &call_terminal)
    })
    .await;

    match outcome {
        Ok(Ok(())) => (
            StatusCode::OK,
            Json(ParkFlightResponse {
                text: format!(
                    "parked {terminal}: its tab is gone, the session keeps running, and it shows under its tower in the sidebar again"
                ),
                terminal,
            }),
        )
            .into_response(),
        Ok(Err(err)) => api_error(StatusCode::BAD_GATEWAY, "herdr_app_error", err.message),
        Err(err) => map_err(StoreError::Internal(format!("herdr-app task failed: {err}"))),
    }
}
