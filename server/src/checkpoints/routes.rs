use crate::auth::{AuthUser, TokenRole};
use crate::checkpoints::contract::CreateCompactionCheckpointRequest;
use crate::checkpoints::store::{
    self, CheckpointCaller, DEFAULT_LIMIT, ListCheckpointsFilter, MAX_LIMIT,
};
use crate::contract::api_error;
use crate::routes::{AppState, map_err};
use airport_protocol::{AgentId, FlightId, SessionId};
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

enum ReadCaller<'a> {
    TowerWide,
    Pilot {
        agent_id: &'a AgentId,
        flight_id: &'a FlightId,
    },
}

fn require_create_caller<'a>(
    auth: &'a AuthUser,
    tower_id: &str,
) -> Result<CheckpointCaller<'a>, Response> {
    match auth.identity.role {
        TokenRole::Human => Err(api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "only controller and pilot sessions can record checkpoints",
        )),
        TokenRole::Controller => {
            if auth.identity.tower_id.as_deref() != Some(tower_id) {
                return Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot create checkpoints on another tower",
                ));
            }
            match auth.identity.agent_id.as_ref() {
                Some(agent_id) => Ok(CheckpointCaller::Controller(agent_id)),
                None => Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "controller token missing agent_id",
                )),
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
            match (
                auth.identity.agent_id.as_ref(),
                auth.identity.flight_id.as_ref(),
            ) {
                (Some(agent_id), Some(flight_id)) => Ok(CheckpointCaller::Pilot {
                    agent_id,
                    flight_id,
                }),
                _ => Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "pilot token missing agent_id or flight_id",
                )),
            }
        }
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
            match (
                auth.identity.agent_id.as_ref(),
                auth.identity.flight_id.as_ref(),
            ) {
                (Some(agent_id), Some(flight_id)) => Ok(ReadCaller::Pilot {
                    agent_id,
                    flight_id,
                }),
                _ => Err(api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "pilot token missing agent_id or flight_id",
                )),
            }
        }
    }
}

#[derive(Debug, Deserialize)]
struct ListCheckpointsQuery {
    session_id: Option<String>,
    agent_id: Option<String>,
    flight_id: Option<String>,
    flight: Option<String>,
    limit: Option<i64>,
}

fn parse_non_empty_param<'a>(
    field: &str,
    raw: Option<&'a str>,
) -> Result<Option<&'a str>, Response> {
    match raw {
        Some(v) => {
            let trimmed = v.trim();
            if trimmed.is_empty() {
                Err(api_error(
                    StatusCode::BAD_REQUEST,
                    "bad_request",
                    format!("{field} must not be empty"),
                ))
            } else {
                Ok(Some(trimmed))
            }
        }
        None => Ok(None),
    }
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
    let validated = match store::validate_create_request(&req, caller) {
        Ok(v) => v,
        Err(e) => return map_err(e),
    };

    match store::create_checkpoint(&state.store, &tower_id, caller, validated) {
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
    let session_id = match parse_non_empty_param("session_id", q.session_id.as_deref()) {
        Ok(v) => v.map(|s| SessionId::new(s.to_string())),
        Err(resp) => return resp,
    };
    let agent_id = match parse_non_empty_param("agent_id", q.agent_id.as_deref()) {
        Ok(v) => v.map(|s| AgentId::new(s.to_string())),
        Err(resp) => return resp,
    };
    let req_flight_id = match parse_non_empty_param("flight_id", q.flight_id.as_deref()) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let req_flight = match parse_non_empty_param("flight", q.flight.as_deref()) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    if let (Some(a), Some(b)) = (req_flight_id, req_flight)
        && a != b
    {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "conflicting flight and flight_id parameters",
        );
    }
    let requested_flight = req_flight_id.or(req_flight);
    let (pilot_agent_id, pilot_flight_id) = match caller {
        ReadCaller::TowerWide => (None, None),
        ReadCaller::Pilot {
            agent_id,
            flight_id,
        } => (Some(agent_id), Some(flight_id)),
    };

    let filter = ListCheckpointsFilter {
        session_id: session_id.as_ref(),
        agent_id: agent_id.as_ref(),
        flight_id: requested_flight,
        pilot_agent_id,
        pilot_flight_id,
    };
    match store::list_checkpoints(&state.store, &tower_id, filter, limit) {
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
    if let ReadCaller::Pilot {
        agent_id: own_agent,
        ..
    } = caller
        && &cp.agent_id != own_agent
    {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots may only read checkpoints for their own flight",
        );
    }
    (StatusCode::OK, Json(cp)).into_response()
}
