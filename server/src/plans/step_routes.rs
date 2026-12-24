//! HTTP route handlers for flight plan steps (read, start, item answers, end).

use axum::Json;
use axum::extract::{Path, State, rejection::JsonRejection};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};

use airport_machine::patch::capture_tree;
use airport_machine::run::SystemRunner;

use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::plans::checks::{hide_step_check_paths, record_step_start_tree};
use crate::plans::contract::{
    AnswerPlanItemsRequest, EndPlanStepRequest, StartPlanStepRequest, StartPlanStepResponse,
};
use crate::plans::flight_routes::{scope_guard, shown_to};
use crate::plans::flight_store::update_flight_plan;
use crate::plans::routes::in_plan_scope;
use crate::plans::rules::{answer_flight_items, start_flight_step};
use crate::plans::seams::StepTypeProvider;
use crate::plans::step_types::BuiltinStepTypes;
use crate::plans::store::{get_plan, get_plan_step as store_get_plan_step};
use crate::routes::{AppState, map_err};
use crate::store::StoreError;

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
