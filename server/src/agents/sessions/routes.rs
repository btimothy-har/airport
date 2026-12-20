use crate::agents::sessions::contract::{
    RegisterSessionRequest, SessionListResponse, TakeUpControllerRequest, UpdateSessionRequest,
};
use crate::agents::sessions::store;
use crate::agents::towers::store as towers_store;
use crate::agents::{require_pilot_session, require_tower_access};
use crate::auth::AuthUser;
use crate::contract::api_error;
use crate::routes::{AppState, map_err};
use axum::{
    Json, Router,
    extract::{Path, Query, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, patch, post},
};
use serde::Deserialize;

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
        .route(
            "/api/v1/towers/{tower_id}/controller/take-up",
            post(take_up_controller),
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
        Ok(sessions) => (StatusCode::OK, Json(SessionListResponse { sessions })).into_response(),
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
    match store::register_session(&state.store, &tower_id, req) {
        Ok(session) => (StatusCode::CREATED, Json(session)).into_response(),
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
    match store::forget_sessions(
        &state.store,
        &tower_id,
        query.prefix.as_deref().unwrap_or(""),
    ) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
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

pub async fn take_up_controller(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<TakeUpControllerRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    let inherit_reports = auth.identity.role == crate::auth::TokenRole::Human;
    match towers_store::take_up_controller(
        &state.store,
        &tower_id,
        &req.from_tower_id,
        inherit_reports,
    ) {
        Ok(()) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => map_err(e),
    }
}
