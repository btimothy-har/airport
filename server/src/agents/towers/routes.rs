use crate::agents::require_tower_access;
use crate::agents::towers::store;
use crate::agents::towers::{
    CreateTowerRequest, MarkControllerReadRequest, TowerListResponse, UpdateControllerStateRequest,
    UpdateTowerRequest,
};
use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::routes::{AppState, map_err};
use axum::{
    Json, Router,
    extract::{Path, Query, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::Deserialize;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/towers", get(list_towers).post(create_tower))
        .route(
            "/api/v1/towers/{tower_id}",
            get(get_tower).patch(update_tower),
        )
        .route(
            "/api/v1/towers/{tower_id}/controller",
            get(get_controller_state).patch(update_controller_state),
        )
        .route(
            "/api/v1/towers/{tower_id}/controller/news",
            get(get_controller_news),
        )
        .route(
            "/api/v1/towers/{tower_id}/controller/read",
            post(mark_controller_read),
        )
        .route(
            "/api/v1/towers/{tower_id}/scrub-context",
            get(get_scrub_context),
        )
}

#[derive(Deserialize)]
pub struct ControllerNewsQuery {
    place: Option<String>,
}

pub async fn list_towers(State(state): State<AppState>, _auth: AuthUser) -> Response {
    match state.store.list_towers() {
        Ok(towers) => (StatusCode::OK, Json(TowerListResponse { towers })).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn create_tower(
    State(state): State<AppState>,
    auth: AuthUser,
    payload: Result<Json<CreateTowerRequest>, JsonRejection>,
) -> Response {
    if auth.identity.role == TokenRole::Pilot {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots cannot create towers",
        );
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match state.store.create_tower(req, &state.events_tx) {
        Ok(tower) => (StatusCode::CREATED, Json(tower)).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn get_tower(
    State(state): State<AppState>,
    _auth: AuthUser,
    Path(tower_id): Path<String>,
) -> Response {
    match state.store.get_tower(&tower_id) {
        Ok(Some(tower)) => (StatusCode::OK, Json(tower)).into_response(),
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("tower '{tower_id}' not found"),
        ),
        Err(e) => map_err(e),
    }
}

pub async fn update_tower(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<UpdateTowerRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match store::update_tower(&state.store, &tower_id, req) {
        Ok(Some(tower)) => (StatusCode::OK, Json(tower)).into_response(),
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("tower '{tower_id}' not found"),
        ),
        Err(e) => map_err(e),
    }
}

pub async fn get_controller_state(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    match store::get_controller_state(&state.store, &tower_id) {
        Ok(Some(cs)) => (StatusCode::OK, Json(cs)).into_response(),
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("tower '{tower_id}' not found"),
        ),
        Err(e) => map_err(e),
    }
}

pub async fn update_controller_state(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<UpdateControllerStateRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match store::update_controller_state(&state.store, &tower_id, req) {
        Ok(Some(cs)) => (StatusCode::OK, Json(cs)).into_response(),
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("tower '{tower_id}' not found"),
        ),
        Err(e) => map_err(e),
    }
}

pub async fn get_controller_news(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    Query(query): Query<ControllerNewsQuery>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    match store::get_controller_news(&state.store, &tower_id, query.place.as_deref()) {
        Ok(Some(news)) => (StatusCode::OK, Json(news)).into_response(),
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("tower '{tower_id}' not found"),
        ),
        Err(e) => map_err(e),
    }
}

pub async fn mark_controller_read(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<MarkControllerReadRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match store::mark_controller_read(&state.store, &tower_id, req) {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("tower '{tower_id}' not found"),
        ),
        Err(e) => map_err(e),
    }
}

pub async fn get_scrub_context(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, true) {
        return resp;
    }
    match store::get_scrub_context(&state.store, &tower_id) {
        Ok(Some(ctx)) => (StatusCode::OK, Json(ctx)).into_response(),
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("tower '{tower_id}' not found"),
        ),
        Err(e) => map_err(e),
    }
}
