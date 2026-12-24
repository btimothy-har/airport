use crate::agents::identities::store;
use crate::agents::require_tower_access;
use crate::auth::AuthUser;
use crate::contract::api_error;
use crate::routes::{AppState, map_err};
use airport_protocol::{AgentKind, AgentListResponse, CreateAgentRequest, FlightId};
use axum::{
    Json, Router,
    extract::{Path, Query, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::get,
};
use serde::Deserialize;

pub fn routes() -> Router<AppState> {
    Router::new().route(
        "/api/v1/towers/{tower_id}/agents",
        get(list_agents).post(create_agent),
    )
}

#[derive(Deserialize)]
pub struct ListAgentsQuery {
    kind: Option<AgentKind>,
    flight_id: Option<FlightId>,
}

pub async fn list_agents(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    Query(query): Query<ListAgentsQuery>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, true) {
        return resp;
    }
    if let Some(fid) = &query.flight_id
        && let Err(e) = crate::identifiers::parse_flight_id("flight_id", fid.as_str())
    {
        return map_err(e);
    }
    match store::list_agents(
        &state.store,
        &tower_id,
        query.kind,
        query.flight_id.as_ref(),
    ) {
        Ok(agents) => (StatusCode::OK, Json(AgentListResponse { agents })).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn create_agent(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<CreateAgentRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    if let Some(fid) = &req.flight_id
        && let Err(e) = crate::identifiers::parse_flight_id("flight_id", fid.as_str())
    {
        return map_err(e);
    }
    match store::create_agent(&state.store, &tower_id, req) {
        Ok(agent) => (StatusCode::CREATED, Json(agent)).into_response(),
        Err(e) => map_err(e),
    }
}
