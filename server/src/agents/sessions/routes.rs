use crate::agents::sessions::contract::{
    AgentId, RegisterSessionRequest, SessionViewListResponse, UpdateSessionRequest,
};
use crate::agents::sessions::{log_store, register, resolve};
use crate::agents::{pilot_session_key_matches, require_tower_access};
use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::identifiers::is_session_id_shape;
use crate::machine::reconcile::{ReconcileDeps, reconcile_terminal_ended};
use crate::routes::{AppState, map_err};
use crate::store::Store;
use axum::{
    Json, Router,
    extract::{Path, Query, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, patch},
};
use serde::Deserialize;
use std::sync::Arc;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/towers/{tower_id}/sessions",
            get(list_sessions).post(register_session),
        )
        .route(
            "/api/v1/towers/{tower_id}/sessions/{session_key}",
            patch(update_session),
        )
}

#[derive(Deserialize)]
pub struct SessionsPrefixQuery {
    agent_id: Option<AgentId>,
    prefix: Option<String>,
    include_ended: Option<bool>,
}

pub async fn list_sessions(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    Query(query): Query<SessionsPrefixQuery>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, true) {
        return resp;
    }
    match log_store::list_sessions(
        &state.store,
        &tower_id,
        query.agent_id.as_ref(),
        query.prefix.as_deref(),
        query.include_ended.unwrap_or(true),
    ) {
        Ok(sessions) => {
            (StatusCode::OK, Json(SessionViewListResponse { sessions })).into_response()
        }
        Err(e) => map_err(e),
    }
}

pub async fn register_session(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<RegisterSessionRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, true) {
        return resp;
    }
    let Json(mut req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    if let Err(resp) = check_pilot_register_auth(&state.store, &auth, &tower_id, &req) {
        return resp;
    }
    if req.agent_id.is_none()
        && (auth.identity.role == TokenRole::Pilot
            || (auth.identity.role == TokenRole::Controller
                && req
                    .key
                    .as_deref()
                    .is_none_or(|k| k == format!("controller:{tower_id}"))))
    {
        req.agent_id = auth.identity.agent_id.clone();
    }
    match register::register_session(&state.store, &state.events_tx, &tower_id, req) {
        Ok((mut session, replaced_run, started_run)) => {
            if let Some(old_run) = replaced_run {
                state
                    .connections
                    .close_session_run(&tower_id, &session.key, &old_run);
            }
            if started_run
                && let Some(terminal) = session.terminal.clone()
                && state.herdr.is_terminal_finished(&terminal)
            {
                let deps = ReconcileDeps {
                    store: Arc::clone(&state.store),
                    events_tx: state.events_tx.clone(),
                    connections: Arc::clone(&state.connections),
                    feed: Arc::clone(&state.herdr),
                    machine: Arc::clone(&state.machine),
                };
                match tokio::task::spawn_blocking(move || {
                    reconcile_terminal_ended(&deps, &terminal)
                })
                .await
                {
                    Ok(Ok(())) => {}
                    Ok(Err(err)) => state
                        .request_log
                        .log_job_error("herdr_reconcile", crate::log::classify_store_error(&err)),
                    Err(_) => state
                        .request_log
                        .log_job_error("herdr_reconcile", "task_failed"),
                }
                match log_store::list_sessions(
                    &state.store,
                    &tower_id,
                    Some(&session.agent_id),
                    None,
                    true,
                ) {
                    Ok(rows) => {
                        if let Some(settled) = rows.into_iter().find(|r| r.id == session.id) {
                            session = settled;
                        }
                    }
                    Err(err) => state
                        .request_log
                        .log_job_error("herdr_reconcile", crate::log::classify_store_error(&err)),
                }
            }
            (StatusCode::CREATED, Json(session)).into_response()
        }
        Err(e) => map_err(e),
    }
}

pub async fn update_session(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((tower_id, session_key)): Path<(String, String)>,
    payload: Result<Json<UpdateSessionRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, true) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    if let Err(resp) = check_pilot_update_auth(&state.store, &auth, &tower_id, &session_key, &req) {
        return resp;
    }
    match log_store::update_session(&state.store, &tower_id, &session_key, req) {
        Ok(session) => (StatusCode::OK, Json(session)).into_response(),
        Err(e) => map_err(e),
    }
}

fn resolve_pilot_caller<'a>(
    store: &Store,
    auth: &'a AuthUser,
    tower_id: &str,
    req_terminal: Option<&str>,
) -> Result<Option<(resolve::CallerPilot, &'a str)>, Response> {
    if auth.identity.role != TokenRole::Pilot {
        return Ok(None);
    }
    let Some(own_term) = auth.identity.terminal_key.as_deref() else {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilot token missing terminal_key",
        ));
    };
    let Some(own_flight) = auth
        .identity
        .flight_id
        .as_ref()
        .map(|f| f.as_str())
        .filter(|s| !s.is_empty())
    else {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilot token missing flight_id",
        ));
    };
    if let Some(term) = req_terminal
        && term != own_term
    {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots can only update their own terminal session",
        ));
    }
    match resolve::resolve_caller_open_pilot(store, tower_id, own_flight) {
        Ok(Some(caller)) => Ok(Some((caller, own_term))),
        Ok(None) => Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots can only update their own open flight session",
        )),
        Err(e) => Err(map_err(e)),
    }
}

fn check_pilot_register_auth(
    store: &Store,
    auth: &AuthUser,
    tower_id: &str,
    req: &RegisterSessionRequest,
) -> Result<(), Response> {
    let Some((caller, own_term)) =
        resolve_pilot_caller(store, auth, tower_id, req.terminal.as_deref())?
    else {
        return Ok(());
    };
    if let Some(aid) = req.agent_id.as_ref()
        && aid != &caller.agent_id
    {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots can only update their own agent session",
        ));
    }
    if let Some(key) = req.key.as_deref() {
        if !pilot_session_key_matches(tower_id, Some(&caller.callsign), own_term, key) {
            return Err(api_error(
                StatusCode::FORBIDDEN,
                "forbidden",
                "pilots can only update their own session key",
            ));
        }
        match resolve::resolve_session_target_agent_id(store, tower_id, key) {
            Ok(Some(aid)) if aid == caller.agent_id => {}
            Ok(_) => {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "pilots can only update their own agent session",
                ));
            }
            Err(e) => return Err(map_err(e)),
        }
    }
    Ok(())
}

fn check_pilot_update_auth(
    store: &Store,
    auth: &AuthUser,
    tower_id: &str,
    session_ref: &str,
    req: &UpdateSessionRequest,
) -> Result<(), Response> {
    let Some((caller, own_term)) =
        resolve_pilot_caller(store, auth, tower_id, req.terminal.as_deref())?
    else {
        return Ok(());
    };
    if !is_session_id_shape(session_ref)
        && !pilot_session_key_matches(tower_id, Some(&caller.callsign), own_term, session_ref)
    {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots can only update their own session key",
        ));
    }
    match resolve::resolve_session_target_agent_id(store, tower_id, session_ref) {
        Ok(Some(aid)) if aid == caller.agent_id => Ok(()),
        Ok(_) => Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots can only update their own agent session",
        )),
        Err(e) => Err(map_err(e)),
    }
}
