use crate::agents::sessions::contract::{
    EndSessionRequest, RegisterSessionRequest, ReportSessionActivityRequest, SessionEndedReason,
    SessionViewListResponse, TakeUpControllerRequest, UpdateSessionRequest,
};
use crate::agents::sessions::store;
use crate::agents::towers::store as towers_store;
use crate::agents::{require_pilot_session, require_tower_access};
use crate::auth::{AuthUser, TokenRole};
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
            "/api/v1/towers/{tower_id}/sessions/{session_key}/goodbye",
            post(goodbye_session),
        )
        .route(
            "/api/v1/towers/{tower_id}/sessions/{session_key}/ended",
            post(ended_session),
        )
        .route(
            "/api/v1/towers/{tower_id}/sessions/{session_key}/activity",
            post(report_session_activity),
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
        Ok((mut session, replaced_run)) => {
            if let Some(old_run) = replaced_run {
                state.connections.cancel_timer(&tower_id, &session.key);
                state
                    .connections
                    .close_session_run(&tower_id, &session.key, &old_run);
            } else if state
                .connections
                .session_connection_count(&tower_id, &session.key)
                > 0
                && let Ok(Some(live)) = store::on_sse_connect(
                    &state.store,
                    &state.events_tx,
                    &state.connections,
                    &tower_id,
                    &session.key,
                    Some(&session.run_id),
                )
            {
                session = live;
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
                state.connections.cancel_timer(&tower_id, &key);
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

fn parse_end_request(body: &[u8]) -> Result<EndSessionRequest, Response> {
    if body.iter().all(|b| b.is_ascii_whitespace()) {
        return Ok(EndSessionRequest::default());
    }
    serde_json::from_slice(body)
        .map_err(|err| api_error(StatusCode::BAD_REQUEST, "bad_request", err.to_string()))
}

pub async fn goodbye_session(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((tower_id, session_key)): Path<(String, String)>,
    body: axum::body::Bytes,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, true) {
        return resp;
    }
    if auth.identity.role == TokenRole::Pilot {
        let own_term = auth.identity.terminal_key.as_deref().unwrap_or("");
        if let Err(resp) = require_pilot_session(&auth, &tower_id, &session_key, own_term) {
            return resp;
        }
    }
    let req = match parse_end_request(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match store::end_session(
        &state.store,
        &state.events_tx,
        &state.connections,
        &tower_id,
        &session_key,
        req.run_id,
        SessionEndedReason::Goodbye,
    ) {
        Ok(session) => (StatusCode::OK, Json(session)).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn ended_session(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((tower_id, session_key)): Path<(String, String)>,
    body: axum::body::Bytes,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let req = match parse_end_request(&body) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    match store::end_session(
        &state.store,
        &state.events_tx,
        &state.connections,
        &tower_id,
        &session_key,
        req.run_id,
        SessionEndedReason::ProcessGone,
    ) {
        Ok(session) => (StatusCode::OK, Json(session)).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn report_session_activity(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((tower_id, session_key)): Path<(String, String)>,
    payload: Result<Json<ReportSessionActivityRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, true) {
        return resp;
    }
    if auth.identity.role == TokenRole::Pilot {
        let own_term = auth.identity.terminal_key.as_deref().unwrap_or("");
        if let Err(resp) = require_pilot_session(&auth, &tower_id, &session_key, own_term) {
            return resp;
        }
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match store::report_activity(&state.store, &tower_id, &session_key, req) {
        Ok(session) => {
            state.inbox_notifier.notify_tower(&tower_id);
            (StatusCode::OK, Json(session)).into_response()
        }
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
    let inherit_reports = auth.identity.role == TokenRole::Human;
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
