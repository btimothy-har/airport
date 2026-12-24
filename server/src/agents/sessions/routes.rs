use crate::agents::require_tower_access;
use crate::agents::sessions::contract::{
    AgentId, FlightId, RegisterSessionRequest, SessionViewListResponse,
};
use crate::agents::sessions::{log_store, register, resolve};
use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::extract::ApiQuery;
use crate::identifiers::{parse_agent_id, parse_flight_id};
use crate::machine::reconcile::{ReconcileDeps, reconcile_terminal_ended};
use crate::routes::{AppState, map_err};
use crate::store::Store;
use axum::{
    Json, Router,
    extract::{Path, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Deserialize;
use std::sync::Arc;

pub fn routes() -> Router<AppState> {
    Router::new().route(
        "/api/v1/towers/{tower_id}/sessions",
        get(list_sessions).post(register_session),
    )
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ListSessionsQuery {
    agent_id: Option<AgentId>,
    flight_id: Option<FlightId>,
    include_ended: Option<bool>,
}

pub async fn list_sessions(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    ApiQuery(query): ApiQuery<ListSessionsQuery>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, true) {
        return resp;
    }
    if let Some(aid) = &query.agent_id
        && let Err(e) = parse_agent_id(aid.as_str())
    {
        return map_err(e);
    }
    if let Some(fid) = &query.flight_id
        && let Err(e) = parse_flight_id(fid.as_str())
    {
        return map_err(e);
    }
    match log_store::list_sessions(
        &state.store,
        &tower_id,
        query.agent_id.as_ref(),
        query.flight_id.as_ref(),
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
    match auth.identity.role {
        TokenRole::Pilot => {
            if req.agent_id.is_none() {
                req.agent_id = auth.identity.agent_id.clone();
            }
            if req.terminal.is_none() {
                req.terminal = auth.identity.terminal_key.clone();
            }
        }
        TokenRole::Controller => {
            if req.agent_id.is_none() {
                req.agent_id = auth.identity.agent_id.clone();
            }
        }
        TokenRole::Human => {}
    }
    match register::register_session(&state.store, &state.events_tx, &tower_id, req) {
        Ok((mut session, replaced_run, started_run)) => {
            if let Some(old_run) = replaced_run {
                state
                    .connections
                    .close_session_run(&tower_id, &session.agent_id, &old_run);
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

fn check_pilot_register_auth(
    store: &Store,
    auth: &AuthUser,
    tower_id: &str,
    req: &RegisterSessionRequest,
) -> Result<(), Response> {
    if auth.identity.role != TokenRole::Pilot {
        return Ok(());
    }
    let Some(own_agent) = auth.identity.agent_id.as_ref() else {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilot token missing agent_id",
        ));
    };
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
        .filter(|f| !f.as_str().is_empty())
    else {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilot token missing flight_id",
        ));
    };
    if let Some(term) = req.terminal.as_deref()
        && term != own_term
    {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots can only update their own terminal session",
        ));
    }
    if let Some(aid) = req.agent_id.as_ref()
        && aid != own_agent
    {
        return Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots can only update their own agent session",
        ));
    }
    match resolve::resolve_caller_open_pilot(store, tower_id, own_flight) {
        Ok(Some(caller_agent_id)) if &caller_agent_id == own_agent => Ok(()),
        Ok(_) => Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots can only update their own open flight session",
        )),
        Err(e) => Err(map_err(e)),
    }
}
