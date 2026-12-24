use crate::agents::flights::contract::{FlightViewListResponse, UpsertFlightRequest};
use crate::agents::flights::store;
use crate::agents::flights::upsert;
use crate::agents::require_tower_access;
use crate::agents::sessions::store as sessions_store;
use crate::auth::AuthUser;
use crate::contract::api_error;
use crate::extract::ApiQuery;
use crate::routes::{AppState, map_err};
use axum::{
    Json, Router,
    extract::{Path, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, put},
};
use serde::Deserialize;

#[derive(Deserialize)]
pub struct FlightGuardQuery {
    pub expected_terminal: Option<String>,
}

#[derive(Deserialize)]
pub struct ListFlightsQuery {
    #[serde(default)]
    pub include_closed: bool,
}
pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/towers/{tower_id}/flights",
            get(list_flights).post(create_flight),
        )
        .route(
            "/api/v1/towers/{tower_id}/flights/{flight_id}",
            put(upsert_flight).delete(delete_flight),
        )
}

pub async fn create_flight(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<UpsertFlightRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match upsert::create_flight(&state.store, &state.events_tx, &tower_id, req, None) {
        Ok(flight) => {
            match sessions_store::attach_flight_presence(&state.store, &tower_id, vec![flight]) {
                Ok(mut views) => (StatusCode::CREATED, Json(views.pop().unwrap())).into_response(),
                Err(e) => map_err(e),
            }
        }
        Err(e) => map_err(e),
    }
}

pub async fn list_flights(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    ApiQuery(query): ApiQuery<ListFlightsQuery>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, true) {
        return resp;
    }
    match store::list_flights_with_closed(&state.store, &tower_id, query.include_closed).and_then(
        |flights| sessions_store::attach_flight_presence(&state.store, &tower_id, flights),
    ) {
        Ok(flights) => (StatusCode::OK, Json(FlightViewListResponse { flights })).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn upsert_flight(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((tower_id, flight_id)): Path<(String, String)>,
    ApiQuery(query): ApiQuery<FlightGuardQuery>,
    payload: Result<Json<UpsertFlightRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let flight_id = match crate::identifiers::parse_flight_id("flight_id", &flight_id) {
        Ok(id) => id,
        Err(e) => return map_err(e),
    };
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    match upsert::upsert_flight(
        &state.store,
        &state.events_tx,
        &tower_id,
        &flight_id,
        req,
        query.expected_terminal.as_deref(),
    ) {
        Ok(flight) => {
            match sessions_store::attach_flight_presence(&state.store, &tower_id, vec![flight]) {
                Ok(mut views) => (StatusCode::OK, Json(views.pop().unwrap())).into_response(),
                Err(e) => map_err(e),
            }
        }
        Err(e) => map_err(e),
    }
}

pub async fn delete_flight(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((tower_id, flight_id)): Path<(String, String)>,
    ApiQuery(query): ApiQuery<FlightGuardQuery>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let flight_id = match crate::identifiers::parse_flight_id("flight_id", &flight_id) {
        Ok(id) => id,
        Err(e) => return map_err(e),
    };
    match store::delete_flight(
        &state.store,
        &state.events_tx,
        &tower_id,
        &flight_id,
        query.expected_terminal.as_deref(),
    ) {
        Ok((ended_plan, revoked_tokens)) => {
            for (tok_id, tok_file) in revoked_tokens {
                state.connections.close_token(&tok_id);
                if let Some(path) = tok_file {
                    let _ = std::fs::remove_file(path);
                }
            }
            if let Some(plan_id) = ended_plan {
                state.plan_checks.cleanup_closed_plan(plan_id);
            }
            StatusCode::NO_CONTENT.into_response()
        }
        Err(e) => map_err(e),
    }
}
