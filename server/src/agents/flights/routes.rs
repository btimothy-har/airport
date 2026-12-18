use crate::agents::flights::contract::{FlightListResponse, FlightRecord};
use crate::agents::flights::store;
use crate::agents::require_tower_access;
use crate::auth::AuthUser;
use crate::contract::api_error;
use crate::routes::{AppState, map_store_error};
use axum::{
    Json, Router,
    extract::{Path, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, put},
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/towers/{tower_id}/flights", get(list_flights))
        .route(
            "/api/v1/towers/{tower_id}/flights/{flight_id}",
            put(upsert_flight).delete(delete_flight),
        )
}

pub async fn list_flights(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, true) {
        return resp;
    }
    match store::list_flights(&state.store, &tower_id) {
        Ok(Some(flights)) => (StatusCode::OK, Json(FlightListResponse { flights })).into_response(),
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("tower '{tower_id}' not found"),
        ),
        Err(e) => map_store_error(e),
    }
}

pub async fn upsert_flight(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((tower_id, flight_id)): Path<(String, String)>,
    payload: Result<Json<FlightRecord>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match store::upsert_flight(&state.store, &state.events_tx, &tower_id, &flight_id, req) {
        Ok(Some(flight)) => (StatusCode::OK, Json(flight)).into_response(),
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("tower '{tower_id}' not found"),
        ),
        Err(e) => map_store_error(e),
    }
}

pub async fn delete_flight(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((tower_id, flight_id)): Path<(String, String)>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    match store::delete_flight(&state.store, &state.events_tx, &tower_id, &flight_id) {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("flight '{flight_id}' not found in tower '{tower_id}'"),
        ),
        Err(e) => map_store_error(e),
    }
}
