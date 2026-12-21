use crate::agents::sessions::contract::{
    RegisterSessionRequest, SessionViewListResponse, UpdateSessionRequest,
};
use crate::agents::sessions::store;
use crate::agents::{require_pilot_session, require_tower_access};
use crate::auth::AuthUser;
use crate::contract::api_error;
use crate::machine::reconcile::{ReconcileDeps, reconcile_terminal_ended};
use crate::routes::{AppState, map_err};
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
            get(list_sessions)
                .post(register_session)
                .delete(forget_sessions),
        )
        .route(
            "/api/v1/towers/{tower_id}/sessions/{session_key}",
            patch(update_session),
        )
}

#[derive(Deserialize)]
pub struct SessionsPrefixQuery {
    prefix: Option<String>,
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
    match store::list_sessions(&state.store, &tower_id, query.prefix.as_deref()) {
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
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    if let Err(resp) = require_pilot_session(&auth, &tower_id, &req.key, &req.terminal) {
        return resp;
    }
    match store::register_session(&state.store, &state.events_tx, &tower_id, req) {
        Ok((mut session, replaced_run, started_run)) => {
            if let Some(old_run) = replaced_run {
                state
                    .connections
                    .close_session_run(&tower_id, &session.key, &old_run);
            }
            if started_run && state.herdr.is_terminal_finished(&session.terminal) {
                let deps = ReconcileDeps {
                    store: Arc::clone(&state.store),
                    events_tx: state.events_tx.clone(),
                    connections: Arc::clone(&state.connections),
                    feed: Arc::clone(&state.herdr),
                    machine: Arc::clone(&state.machine),
                };
                let terminal = session.terminal.clone();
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
                match store::list_sessions(&state.store, &tower_id, Some(&session.key)) {
                    Ok(rows) => {
                        if let Some(settled) = rows.into_iter().find(|r| r.key == session.key) {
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

pub async fn forget_sessions(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    Query(query): Query<SessionsPrefixQuery>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Some(prefix) = query.prefix.as_deref() else {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "prefix query parameter is required",
        );
    };
    match store::forget_sessions(&state.store, &tower_id, prefix) {
        Ok(rows) => {
            for (key, run_id) in rows {
                state
                    .connections
                    .close_session_run(&tower_id, &key, &run_id);
            }
            StatusCode::NO_CONTENT.into_response()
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
    if let Err(resp) = require_pilot_session(&auth, &tower_id, &session_key, &req.terminal) {
        return resp;
    }
    match store::update_session(&state.store, &tower_id, &session_key, req) {
        Ok(session) => (StatusCode::OK, Json(session)).into_response(),
        Err(e) => map_err(e),
    }
}
