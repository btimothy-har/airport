use crate::agents::towers::{CreateTowerRequest, TowerListResponse};
use crate::auth::{AuthUser, TokenRole};
use crate::contract::{api_error, not_implemented};
use crate::routes::{AppState, map_store_error};
use axum::{
    Json, Router,
    extract::{Path, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/towers", get(list_towers).post(create_tower))
        .route(
            "/api/v1/towers/{tower_id}",
            get(get_tower).patch(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/controller",
            get(not_implemented).patch(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/controller/news",
            get(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/controller/read",
            post(not_implemented),
        )
        .route(
            "/api/v1/towers/{tower_id}/scrub-context",
            get(not_implemented),
        )
}

pub async fn list_towers(State(state): State<AppState>, _auth: AuthUser) -> Response {
    match state.store.list_towers() {
        Ok(towers) => (StatusCode::OK, Json(TowerListResponse { towers })).into_response(),
        Err(e) => map_store_error(e),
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
        Err(e) => map_store_error(e),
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
        Err(e) => map_store_error(e),
    }
}
