use crate::auth::{AuthIdentity, AuthUser, TokenRole};
use crate::contract::api_error;
use crate::plans::contract::{CreatePlanRequest, PlanAct, PlanActRequest, PlanActor};
use crate::plans::store::{self, PlanOwner};
use crate::routes::{AppState, map_err};
use crate::store::StoreError;
use axum::{
    Json, Router,
    extract::{Path, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};

async fn plans_not_implemented(_auth: AuthUser) -> Response {
    crate::contract::not_implemented().await
}

pub fn routes() -> Router<AppState> {
    Router::new()
        .route("/api/v1/plans", post(create_plan))
        .route("/api/v1/plans/flight", post(plans_not_implemented))
        .route("/api/v1/plans/{plan_id}", get(get_plan))
        .route(
            "/api/v1/plans/by-session/{omp_session_id}",
            get(get_plan_by_session),
        )
        .route(
            "/api/v1/plans/by-flight/{flight_id}",
            get(plans_not_implemented),
        )
        .route("/api/v1/plans/{plan_id}/act", post(act_on_plan))
        .route(
            "/api/v1/plans/{plan_id}/steps/{step_id}/items/{item_id}",
            get(plans_not_implemented),
        )
        .route(
            "/api/v1/plans/{plan_id}/steps/{step_id}/start",
            post(plans_not_implemented),
        )
        .route(
            "/api/v1/plans/{plan_id}/steps/{step_id}/end",
            post(plans_not_implemented),
        )
}

fn owner_from_identity(id: &AuthIdentity) -> PlanOwner {
    PlanOwner {
        tower_id: id.tower_id.clone(),
        flight_id: id.flight_id.clone(),
        terminal_key: id.terminal_key.clone(),
    }
}

fn in_plan_scope(owner: &PlanOwner, id: &AuthIdentity) -> bool {
    match id.role {
        TokenRole::Human => true,
        TokenRole::Controller => owner.tower_id.is_some() && owner.tower_id == id.tower_id,
        TokenRole::Pilot => {
            if owner.tower_id.is_none() || owner.tower_id != id.tower_id {
                return false;
            }
            if owner.flight_id.is_some() {
                owner.flight_id == id.flight_id
            } else if owner.terminal_key.is_some() {
                owner.terminal_key == id.terminal_key
            } else {
                false
            }
        }
    }
}

pub(crate) fn authorize_act(
    owner: &PlanOwner,
    id: &AuthIdentity,
    req: &PlanActRequest,
) -> Result<(), StoreError> {
    if !in_plan_scope(owner, id) {
        return Err(StoreError::Forbidden(
            "cannot act on a plan outside your scope".into(),
        ));
    }
    let allowed = match id.role {
        TokenRole::Pilot => match req.by {
            PlanActor::Pilot => matches!(
                req.act,
                PlanAct::Start { .. }
                    | PlanAct::End { .. }
                    | PlanAct::Add { .. }
                    | PlanAct::Move { .. }
                    | PlanAct::Drop { .. }
                    | PlanAct::Criteria { .. }
                    | PlanAct::Objective { .. }
            ),
            PlanActor::Checker => matches!(req.act, PlanAct::Verdict { .. }),
            PlanActor::Controller | PlanActor::Person => false,
        },
        TokenRole::Controller => {
            req.by == PlanActor::Controller && matches!(req.act, PlanAct::Answer { .. })
        }
        TokenRole::Human => {
            req.by == PlanActor::Person
                && matches!(req.act, PlanAct::Answer { .. } | PlanAct::Stop { .. })
        }
    };
    if !allowed {
        return Err(StoreError::Forbidden(
            "role is not permitted to perform this plan action".into(),
        ));
    }
    Ok(())
}

async fn create_plan(
    State(state): State<AppState>,
    auth: AuthUser,
    payload: Result<Json<CreatePlanRequest>, JsonRejection>,
) -> Response {
    if auth.identity.role == TokenRole::Controller {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "controllers cannot file flight plans",
        );
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    if req.id.is_some() && auth.identity.role != TokenRole::Human {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "only human tokens may set an explicit plan id",
        );
    }
    let owner = owner_from_identity(&auth.identity);
    let identity = auth.identity;
    let require_pilot_session = identity.role == TokenRole::Pilot;
    match store::create_plan(
        &state.store,
        &state.events_tx,
        req,
        owner,
        require_pilot_session,
        |open_owner| in_plan_scope(open_owner, &identity),
    ) {
        Ok(plan) => (StatusCode::CREATED, Json(plan)).into_response(),
        Err(e) => map_err(e),
    }
}

async fn get_plan(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(plan_id): Path<i64>,
) -> Response {
    match store::get_plan(&state.store, plan_id) {
        Ok(Some(rec)) => {
            if !in_plan_scope(&rec.owner, &auth.identity) {
                return api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot read a plan outside your scope",
                );
            }
            (StatusCode::OK, Json(rec.plan)).into_response()
        }
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("plan {plan_id} not found"),
        ),
        Err(e) => map_err(e),
    }
}

async fn get_plan_by_session(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(omp_session_id): Path<String>,
) -> Response {
    match store::get_plan_by_session(&state.store, &omp_session_id) {
        Ok(Some(rec)) => {
            if !in_plan_scope(&rec.owner, &auth.identity) {
                return api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot read a plan outside your scope",
                );
            }
            (StatusCode::OK, Json(rec.plan)).into_response()
        }
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("no plan found for session '{omp_session_id}'"),
        ),
        Err(e) => map_err(e),
    }
}

async fn act_on_plan(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(plan_id): Path<i64>,
    payload: Result<Json<PlanActRequest>, JsonRejection>,
) -> Response {
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    let identity = auth.identity;
    match store::act_on_plan(&state.store, &state.events_tx, plan_id, req, |owner, r| {
        authorize_act(owner, &identity, r)
    }) {
        Ok(plan) => (StatusCode::OK, Json(plan)).into_response(),
        Err(e) => map_err(e),
    }
}
