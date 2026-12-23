use crate::auth::{AuthUser, TokenRole};
use crate::checkpoints::contract::CreateCompactionCheckpointRequest;
use crate::checkpoints::store::{self, DEFAULT_LIMIT, MAX_LIMIT};
use crate::contract::api_error;
use crate::routes::{AppState, map_err};
use axum::{
    Json, Router,
    extract::{
        Path, Query, State,
        rejection::{JsonRejection, QueryRejection},
    },
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Deserialize;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/towers/{tower_id}/checkpoints",
            get(list_checkpoints).post(create_checkpoint),
        )
        .route(
            "/api/v1/towers/{tower_id}/checkpoints/{seq}",
            get(get_checkpoint),
        )
}

enum CreateCaller<'a> {
    Controller,
    Pilot(&'a str),
}

enum ReadCaller<'a> {
    TowerWide,
    Pilot(&'a str),
}

fn require_create_caller<'a>(
    auth: &'a AuthUser,
    tower_id: &str,
) -> Result<CreateCaller<'a>, Response> {
    match auth.identity.role {
        TokenRole::Controller => {
            if auth.identity.tower_id.as_deref() == Some(tower_id) {
                Ok(CreateCaller::Controller)
            } else {
                Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot create checkpoints on another tower",
                ))
            }
        }
        TokenRole::Pilot => {
            if auth.identity.tower_id.as_deref() != Some(tower_id) {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot create checkpoints on another tower",
                ));
            }
            match auth.identity.flight_id.as_deref().filter(|s| !s.is_empty()) {
                Some(flight_id) => Ok(CreateCaller::Pilot(flight_id)),
                None => Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "pilot token missing flight_id",
                )),
            }
        }
        TokenRole::Human => Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "humans cannot create compaction checkpoints",
        )),
    }
}

fn require_read_caller<'a>(auth: &'a AuthUser, tower_id: &str) -> Result<ReadCaller<'a>, Response> {
    match auth.identity.role {
        TokenRole::Human => Ok(ReadCaller::TowerWide),
        TokenRole::Controller => {
            if auth.identity.tower_id.as_deref() == Some(tower_id) {
                Ok(ReadCaller::TowerWide)
            } else {
                Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot access another tower's checkpoints",
                ))
            }
        }
        TokenRole::Pilot => {
            if auth.identity.tower_id.as_deref() != Some(tower_id) {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot access another tower's checkpoints",
                ));
            }
            match auth.identity.flight_id.as_deref().filter(|s| !s.is_empty()) {
                Some(flight_id) => Ok(ReadCaller::Pilot(flight_id)),
                None => Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "pilot token missing flight_id",
                )),
            }
        }
    }
}

#[derive(Debug, Deserialize)]
struct ListCheckpointsQuery {
    flight: Option<String>,
    limit: Option<i64>,
}

async fn create_checkpoint(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<CreateCompactionCheckpointRequest>, JsonRejection>,
) -> Response {
    let caller = match require_create_caller(&auth, &tower_id) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    let is_controller = matches!(caller, CreateCaller::Controller);
    let validated = match store::validate_create_request(&req, is_controller) {
        Ok(v) => v,
        Err(e) => return map_err(e),
    };

    let stored_flight_id = match caller {
        CreateCaller::Controller => {
            let expected_key = format!("controller:{tower_id}");
            if validated.session_key != expected_key {
                return api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "controller checkpoints must use this tower's controller session_key",
                );
            }
            None
        }
        CreateCaller::Pilot(own_flight) => {
            if req.flight_id.as_deref().is_some_and(|f| f != own_flight) {
                return api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "pilots may only create checkpoints for their own flight",
                );
            }
            let prefix = format!("{tower_id}/{own_flight}@");
            let owns_key = validated
                .session_key
                .strip_prefix(&prefix)
                .is_some_and(|rest| !rest.is_empty());
            if !owns_key {
                return api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "pilot checkpoints must use their own flight session_key",
                );
            }
            Some(own_flight)
        }
    };

    match store::create_checkpoint(&state.store, &tower_id, stored_flight_id, validated) {
        Ok(cp) => (StatusCode::CREATED, Json(cp)).into_response(),
        Err(e) => map_err(e),
    }
}

async fn list_checkpoints(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    query: Result<Query<ListCheckpointsQuery>, QueryRejection>,
) -> Response {
    let caller = match require_read_caller(&auth, &tower_id) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let Query(q) = match query {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    let limit = q.limit.unwrap_or(DEFAULT_LIMIT);
    if !(1..=MAX_LIMIT).contains(&limit) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!("limit must be between 1 and {MAX_LIMIT}"),
        );
    }
    let requested_flight = match q.flight.as_deref() {
        Some(raw) => {
            let trimmed = raw.trim();
            if trimmed.is_empty() {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "bad_request",
                    "flight must not be empty",
                );
            }
            Some(trimmed)
        }
        None => None,
    };
    let flight_filter = match caller {
        ReadCaller::TowerWide => requested_flight,
        ReadCaller::Pilot(own_flight) => match requested_flight {
            None => Some(own_flight),
            Some(f) if f == own_flight => Some(own_flight),
            Some(_) => {
                return api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "pilots may only read checkpoints for their own flight",
                );
            }
        },
    };

    match store::list_checkpoints(&state.store, &tower_id, flight_filter, limit) {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(e) => map_err(e),
    }
}

async fn get_checkpoint(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((tower_id, raw_seq)): Path<(String, String)>,
) -> Response {
    let caller = match require_read_caller(&auth, &tower_id) {
        Ok(c) => c,
        Err(resp) => return resp,
    };
    let seq = match raw_seq.parse::<i64>() {
        Ok(v) if v >= 1 => v,
        _ => {
            return api_error(
                StatusCode::BAD_REQUEST,
                "bad_request",
                "checkpoint seq must be a positive integer",
            );
        }
    };
    let cp = match store::get_checkpoint(&state.store, &tower_id, seq) {
        Ok(v) => v,
        Err(e) => return map_err(e),
    };
    if let ReadCaller::Pilot(own_flight) = caller
        && cp.flight_id.as_deref() != Some(own_flight)
    {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots may only read checkpoints for their own flight",
        );
    }
    (StatusCode::OK, Json(cp)).into_response()
}
