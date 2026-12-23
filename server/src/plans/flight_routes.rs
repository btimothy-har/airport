//! HTTP route handlers for flight-keyed flight plans, step reads, step start/end, and amendments.

use axum::Json;
use axum::extract::{Path, Query, State, rejection::JsonRejection};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde::Deserialize;

use airport_machine::patch::capture_tree;
use airport_machine::run::SystemRunner;

use crate::agents::flights::store as flights_store;
use crate::auth::{AuthIdentity, AuthUser, TokenRole};
use crate::contract::api_error;
use crate::machine::plans::answer_flight_plan_hold;
use crate::plans::checks::{hide_check_paths, hide_step_check_paths, record_step_start_tree};
use crate::plans::contract::{
    AnswerPlanItemsRequest, CreateFlightPlanRequest, EndPlanStepRequest, NewFlightPlanStep, Plan,
    PlanAct, PlanActRequest, PlanActor, PlanState, StartPlanStepRequest, StartPlanStepResponse,
};
use crate::plans::flight_store::{
    create_flight_plan as store_create_flight_plan, get_plan_by_flight as store_get_plan_by_flight,
    update_flight_plan,
};
use crate::plans::routes::{in_plan_scope, owner_from_identity};
use crate::plans::rules::{
    add_flight_step, answer_flight_items, apply_act, drop_flight_step, move_flight_step,
    start_flight_step,
};
use crate::plans::seams::StepTypeProvider;
use crate::plans::step_types::BuiltinStepTypes;
use crate::plans::store::{PlanOwner, get_plan, get_plan_step as store_get_plan_step};
use crate::routes::{AppState, map_err};
use crate::store::StoreError;

#[derive(Deserialize)]
pub struct ByFlightQuery {
    pub tower_id: Option<String>,
}

fn scope_guard(identity: &AuthIdentity) -> impl Fn(&PlanOwner) -> Result<(), StoreError> + '_ {
    move |owner| {
        if !in_plan_scope(owner, identity) {
            return Err(StoreError::Forbidden(
                "cannot act on a plan outside your scope".into(),
            ));
        }
        Ok(())
    }
}

/// The plan as `identity` reads it.
fn shown_to(identity: &AuthIdentity, mut plan: Plan) -> Plan {
    if identity.role == TokenRole::Pilot {
        hide_check_paths(&mut plan);
    }
    plan
}

pub async fn create_flight_plan(
    State(state): State<AppState>,
    auth: AuthUser,
    payload: Result<Json<CreateFlightPlanRequest>, JsonRejection>,
) -> Response {
    if auth.identity.role != TokenRole::Pilot {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "only pilots can file a flight-keyed plan",
        );
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    if !crate::identifiers::is_flight_id_shape(req.flight_id.as_str()) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            format!(
                "flight_id '{}' must be a flight id (fl_<16 hex>)",
                req.flight_id.as_str()
            ),
        );
    }
    let mut owner = owner_from_identity(&auth.identity);
    let Some(tower_id) = owner.tower_id.as_deref() else {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilot token is missing tower scope",
        );
    };
    if let Some(own_fid) = owner.flight_id.as_ref()
        && own_fid != &req.flight_id
    {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "pilots may only file plans for their own flight",
        );
    }
    let flights = match flights_store::list_flights(&state.store, tower_id) {
        Ok(f) => f,
        Err(e) => return map_err(e),
    };
    let Some(flight) = flights.into_iter().find(|f| f.id == req.flight_id) else {
        return api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!(
                "flight {} not found in tower {tower_id}",
                req.flight_id.as_str()
            ),
        );
    };
    if flight.repo.folder == Some(true) {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "a folder that is not a git repository flies no flight plan",
        );
    }
    if owner.flight_id.is_none() {
        owner.flight_id = Some(flight.id.clone());
    }
    if owner.callsign.is_none() {
        owner.callsign = Some(flight.callsign.as_str().to_string());
    }
    let identity = auth.identity;
    match store_create_flight_plan(
        &state.store,
        &state.events_tx,
        req,
        owner,
        true,
        |open_owner| in_plan_scope(open_owner, &identity),
    ) {
        Ok(plan) => (StatusCode::CREATED, Json(plan)).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn get_plan_by_flight(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(flight_id): Path<String>,
    Query(query): Query<ByFlightQuery>,
) -> Response {
    let tower_id = match auth.identity.role {
        TokenRole::Human => query.tower_id.as_deref(),
        TokenRole::Controller | TokenRole::Pilot => auth.identity.tower_id.as_deref(),
    };
    match store_get_plan_by_flight(&state.store, tower_id, &flight_id) {
        Ok(Some(rec)) => {
            if !in_plan_scope(&rec.owner, &auth.identity) {
                return api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot read a plan outside your scope",
                );
            }
            (StatusCode::OK, Json(shown_to(&auth.identity, rec.plan))).into_response()
        }
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("no plan found for flight '{flight_id}'"),
        ),
        Err(e) => map_err(e),
    }
}

pub async fn get_plan_by_id(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(plan_id): Path<i64>,
) -> Response {
    match get_plan(&state.store, plan_id) {
        Ok(Some(rec)) => {
            if !in_plan_scope(&rec.owner, &auth.identity) {
                return api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot read a plan outside your scope",
                );
            }
            (StatusCode::OK, Json(shown_to(&auth.identity, rec.plan))).into_response()
        }
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("plan {plan_id} not found"),
        ),
        Err(e) => map_err(e),
    }
}

pub async fn get_plan_step(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((plan_id, step_id)): Path<(i64, String)>,
) -> Response {
    match store_get_plan_step(&state.store, plan_id, &step_id) {
        Ok(Some((owner, maybe_step))) => {
            if !in_plan_scope(&owner, &auth.identity) {
                return api_error(
                    StatusCode::FORBIDDEN,
                    "forbidden",
                    "cannot read a plan step outside your scope",
                );
            }
            let Some(mut step) = maybe_step else {
                return api_error(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    format!("step {step_id} of plan {plan_id} not found"),
                );
            };
            if auth.identity.role == TokenRole::Pilot {
                hide_step_check_paths(&mut step);
            }
            (StatusCode::OK, Json(step)).into_response()
        }
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("plan {plan_id} not found"),
        ),
        Err(e) => map_err(e),
    }
}

pub async fn start_plan_step(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((plan_id, step_id)): Path<(i64, String)>,
    payload: Result<Json<StartPlanStepRequest>, JsonRejection>,
) -> Response {
    if auth.identity.role == TokenRole::Controller {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "controllers cannot start flight plan steps",
        );
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    let identity = auth.identity;
    let step_id_tx = step_id.clone();
    let updated = update_flight_plan(
        &state.store,
        &state.events_tx,
        plan_id,
        scope_guard(&identity),
        |plan, at| {
            let out = start_flight_step(plan, &step_id_tx, req.spec.clone(), at)?;
            let needs_tree = out
                .plan
                .steps
                .iter()
                .find(|s| s.id == step_id_tx)
                .is_some_and(|s| s.start_tree.is_none());
            Ok((out.mutated.then_some(out.plan), needs_tree))
        },
    );
    let (mut plan, needs_tree) = match updated {
        Ok(pair) => pair,
        Err(e) => return map_err(e),
    };
    if needs_tree
        && let Ok(Some(rec)) = get_plan(&state.store, plan_id)
        && let Ok(wt) = state.plan_checks.flight_worktree(&rec.owner)
        && let Ok(Ok(tree)) =
            tokio::task::spawn_blocking(move || capture_tree(&wt, &SystemRunner)).await
        && let Ok((with_tree, ())) = update_flight_plan(
            &state.store,
            &state.events_tx,
            plan_id,
            |_| Ok(()),
            |p, _| Ok((Some(record_step_start_tree(p, &step_id, tree.clone())?), ())),
        )
    {
        plan = with_tree;
    }
    let Some(step) = plan.steps.iter().find(|s| s.id == step_id) else {
        return api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("step {step_id} not found"),
        );
    };
    let prompt = match BuiltinStepTypes.start_prompt(&plan, step) {
        Ok(p) => p,
        Err(e) => return map_err(e),
    };
    let plan = shown_to(&identity, plan);
    (StatusCode::OK, Json(StartPlanStepResponse { plan, prompt })).into_response()
}

pub async fn answer_plan_items(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((plan_id, step_id)): Path<(i64, String)>,
    payload: Result<Json<AnswerPlanItemsRequest>, JsonRejection>,
) -> Response {
    if auth.identity.role == TokenRole::Controller {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "controllers cannot answer flight plan items",
        );
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    let identity = auth.identity;
    let step_id_tx = step_id.clone();
    match update_flight_plan(
        &state.store,
        &state.events_tx,
        plan_id,
        scope_guard(&identity),
        |plan, at| {
            if !plan.steps.iter().any(|s| s.id == step_id_tx) {
                return Err(StoreError::NotFound(format!("step {step_id_tx} not found")));
            }
            let next = answer_flight_items(plan, &step_id_tx, req.answers.clone(), at)?;
            Ok((Some(next), ()))
        },
    ) {
        Ok((plan, ())) => (StatusCode::OK, Json(shown_to(&identity, plan))).into_response(),
        Err(e) => map_err(e),
    }
}

pub async fn end_plan_step(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((plan_id, step_id)): Path<(i64, String)>,
    payload: Result<Json<EndPlanStepRequest>, JsonRejection>,
) -> Response {
    if auth.identity.role == TokenRole::Controller {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "controllers cannot end flight plan steps",
        );
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => {
            let msg = err.body_text();
            if msg.contains("unknown field `answers`")
                || msg.contains("unknown field `item_answers`")
            {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "bad_request",
                    "end does not take answers; record item answers through POST .../answers first",
                );
            }
            return api_error(StatusCode::BAD_REQUEST, "bad_request", msg);
        }
    };
    let identity = auth.identity;
    match state
        .plan_checks
        .end_step(plan_id, step_id, req.result, scope_guard(&identity))
        .await
    {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(StoreError::Internal(msg)) if msg.contains("shutting down") => {
            api_error(StatusCode::SERVICE_UNAVAILABLE, "service_unavailable", msg)
        }
        Err(e) => map_err(e),
    }
}

pub fn act_on_flight_plan(
    state: &AppState,
    auth: &AuthUser,
    plan_id: i64,
    req: PlanActRequest,
) -> Response {
    if let PlanAct::Answer {
        action,
        words,
        holds,
    } = req.act
    {
        if auth.identity.role != TokenRole::Human || req.by != PlanActor::Person {
            return api_error(
                StatusCode::FORBIDDEN,
                "forbidden",
                "only a person token may answer a flight-keyed plan hold through /act",
            );
        }
        return match answer_flight_plan_hold(
            state,
            plan_id,
            PlanActor::Person,
            action,
            words,
            holds,
        ) {
            Ok(plan) => (StatusCode::OK, Json(plan)).into_response(),
            Err(e) => map_err(e),
        };
    }
    let allowed = match auth.identity.role {
        TokenRole::Pilot => {
            req.by == PlanActor::Pilot
                && matches!(
                    req.act,
                    PlanAct::Add { .. }
                        | PlanAct::Move { .. }
                        | PlanAct::Drop { .. }
                        | PlanAct::Criteria { .. }
                        | PlanAct::Objective { .. }
                )
        }
        TokenRole::Human => req.by == PlanActor::Person && matches!(req.act, PlanAct::Stop { .. }),
        TokenRole::Controller => false,
    };
    if !allowed {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "role is not permitted to perform this plan action",
        );
    }
    let res = update_flight_plan(
        &state.store,
        &state.events_tx,
        plan_id,
        scope_guard(&auth.identity),
        |plan, at| {
            let next = match req.act.clone() {
                PlanAct::Add {
                    step,
                    after,
                    reason,
                } => add_flight_step(
                    plan,
                    NewFlightPlanStep {
                        id: step.id,
                        kind: step.kind,
                        goal: step.goal,
                        criteria: step.criteria,
                        estimate_lines: None,
                    },
                    after,
                    reason,
                    at,
                )?,
                PlanAct::Move { id, after, reason } => {
                    move_flight_step(plan, &id, after, reason, at)?
                }
                PlanAct::Drop { id, reason } => drop_flight_step(plan, &id, reason, at)?,
                PlanAct::Criteria {
                    id,
                    criteria,
                    reason,
                } => {
                    apply_act(
                        plan,
                        crate::plans::rules::PlanChange::Criteria {
                            id,
                            criteria,
                            reason,
                        },
                        req.by,
                        at,
                    )?
                    .plan
                }
                PlanAct::Objective { objectives, reason } => {
                    apply_act(
                        plan,
                        crate::plans::rules::PlanChange::Objective { objectives, reason },
                        req.by,
                        at,
                    )?
                    .plan
                }
                PlanAct::Stop { reason } => {
                    apply_act(
                        plan,
                        crate::plans::rules::PlanChange::Stop { reason },
                        req.by,
                        at,
                    )?
                    .plan
                }
                PlanAct::Answer { .. } => unreachable!("handled above"),
            };
            Ok((Some(next), ()))
        },
    );
    match res {
        Ok((plan, ())) => {
            if matches!(plan.state, PlanState::Complete | PlanState::Ended) {
                state.plan_checks.cleanup_closed_plan(plan.id);
            }
            (StatusCode::OK, Json(shown_to(&auth.identity, plan))).into_response()
        }
        Err(e) => map_err(e),
    }
}
