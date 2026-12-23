use crate::auth::{AuthIdentity, AuthUser, TokenRole};
use crate::contract::api_error;
use crate::plans::contract::PlanActRequest;
use crate::plans::{flight_routes, step_routes, store::PlanOwner};
use crate::routes::AppState;
use axum::{
    Json, Router,
    extract::{Path, State, rejection::JsonRejection},
    http::StatusCode,
    response::Response,
    routing::{get, post},
};

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/plans/flight",
            post(flight_routes::create_flight_plan),
        )
        .route(
            "/api/v1/plans/by-flight/{flight_id}",
            get(flight_routes::get_plan_by_flight),
        )
        .route(
            "/api/v1/plans/{plan_id}",
            get(flight_routes::get_plan_by_id),
        )
        .route("/api/v1/plans/{plan_id}/act", post(act_on_plan))
        .route(
            "/api/v1/plans/{plan_id}/steps/{step_id}",
            get(step_routes::get_plan_step),
        )
        .route(
            "/api/v1/plans/{plan_id}/steps/{step_id}/start",
            post(step_routes::start_plan_step),
        )
        .route(
            "/api/v1/plans/{plan_id}/steps/{step_id}/answers",
            post(step_routes::answer_plan_items),
        )
        .route(
            "/api/v1/plans/{plan_id}/steps/{step_id}/end",
            post(step_routes::end_plan_step),
        )
}

pub(super) fn owner_from_identity(id: &AuthIdentity) -> PlanOwner {
    PlanOwner {
        tower_id: id.tower_id.clone(),
        flight_id: id.flight_id.clone(),
        callsign: id.callsign().map(str::to_string),
    }
}

pub(super) fn in_plan_scope(owner: &PlanOwner, id: &AuthIdentity) -> bool {
    match id.role {
        TokenRole::Human => true,
        TokenRole::Controller => owner.tower_id.is_some() && owner.tower_id == id.tower_id,
        TokenRole::Pilot => {
            owner.tower_id.is_some()
                && owner.tower_id == id.tower_id
                && owner.flight_id.is_some()
                && owner.flight_id == id.flight_id
        }
    }
}

async fn act_on_plan(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(plan_id): Path<i64>,
    payload: Result<Json<PlanActRequest>, JsonRejection>,
) -> Response {
    let Json(req) = match payload {
        Ok(j) => j,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    flight_routes::act_on_flight_plan(&state, &auth, plan_id, req)
}
