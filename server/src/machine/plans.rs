use crate::agents::flights::store as flights_store;
use crate::agents::require_tower_access;
use crate::agents::sessions::store as sessions_store;
use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::deliveries::routes::create_delivery_op;
use crate::machine::live::{conflict, flight_of, load_active_tower};
use crate::machine::plan_checks::CheckKey;
use crate::plans::flight_store::{get_plan_by_flight, update_flight_plan};
use crate::plans::routes::authorize_act;
use crate::plans::rules::answer_flight_hold;
use crate::plans::seams::HoldAnswerDecision;
use crate::plans::store as plans_store;
use crate::routes::{AppState, map_err};
use crate::store::StoreError;
use airport_machine::flight_state::{DELIVERY_MS, flight_session_key, is_delivered};
use airport_machine::plan_format::{continued_text, declined_section, next_text};
use airport_machine::text::{CONTROLLER_SENDER, check_text, scrub};
use airport_protocol::{
    AnswerPlanRequest, AnswerPlanResponse, CreateDeliveryRequest, DeliveryKind, Plan, PlanAct,
    PlanActRequest, PlanActor, PlanAnswerAction, PlanState,
};
use axum::Json;
use axum::extract::{Path, State, rejection::JsonRejection};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::Value;

fn format_answer_output(
    action: PlanAnswerAction,
    answered: &Plan,
    step: &str,
    flight_id: &str,
    delivered: bool,
) -> String {
    let told = if delivered {
        "answered".to_string()
    } else {
        format!(
            "answered, but flight {flight_id} did not take the message: tell it with flight send"
        )
    };
    if action == PlanAnswerAction::Continue {
        format!("{told}\n{}", continued_text(answered, step))
    } else {
        told
    }
}

/// Single hold-answer entry point for flight-keyed plans, shared by the controller machine route
/// and the person-only `/api/v1/plans/{id}/act` answer path.
pub fn answer_flight_plan_hold(
    state: &AppState,
    plan_id: i64,
    by: PlanActor,
    action: PlanAnswerAction,
    words: String,
    holds: i64,
) -> Result<airport_protocol::Plan, StoreError> {
    let (answered, pending_check) = update_flight_plan(
        &state.store,
        &state.events_tx,
        plan_id,
        |_| Ok(()),
        |plan, at| {
            let decision = answer_flight_hold(plan, by, action, words.clone(), holds, at)?;
            match decision {
                HoldAnswerDecision::StartCheck { plan, info } => Ok((
                    Some(plan),
                    Some(CheckKey::new(
                        plan_id,
                        info.step_id,
                        info.look,
                        info.attempt,
                    )),
                )),
                HoldAnswerDecision::Active { plan }
                | HoldAnswerDecision::ReturnToPilot { plan }
                | HoldAnswerDecision::Completed { plan } => Ok((Some(plan), None)),
            }
        },
    )?;
    if let Some(key) = pending_check {
        state.plan_checks.take_up_check(key, true);
    } else if matches!(answered.state, PlanState::Complete | PlanState::Ended) {
        state.plan_checks.cleanup_closed_plan(plan_id);
    }
    Ok(answered)
}

pub async fn answer_plan(
    State(state): State<AppState>,
    auth: AuthUser,
    Path((tower_id, flight_id)): Path<(String, String)>,
    payload: Result<Json<AnswerPlanRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    if req.holds < 1 {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "holds must be a positive integer",
        );
    }
    if let Err(resp) = load_active_tower(&state, &tower_id) {
        return resp;
    }
    let flights = match flights_store::list_flights(&state.store, &tower_id) {
        Ok(f) => f,
        Err(e) => return map_err(e),
    };
    let flight = match flight_of(&flights, &flight_id) {
        Ok(f) => f,
        Err(resp) => return resp,
    };
    let flight_plan_rec = match get_plan_by_flight(&state.store, Some(&tower_id), &flight_id) {
        Ok(r) => r,
        Err(e) => return map_err(e),
    };
    let is_flight_keyed = flight_plan_rec.is_some();
    let record = if let Some(rec) = flight_plan_rec {
        rec
    } else {
        let key = flight_session_key(&tower_id, &flight.id, &flight.terminal);
        let sessions = match sessions_store::list_sessions(&state.store, &tower_id, Some(&key)) {
            Ok(s) => s,
            Err(e) => return map_err(e),
        };
        let omp = sessions
            .into_iter()
            .find(|s| s.key == key)
            .and_then(|s| s.omp_session_id);
        let rec = match omp
            .as_deref()
            .map(|id| plans_store::get_plan_by_session(&state.store, id))
            .transpose()
        {
            Ok(r) => r.flatten(),
            Err(e) => return map_err(e),
        };
        let Some(rec) = rec else {
            return api_error(
                StatusCode::NOT_FOUND,
                "not_found",
                format!("flight {flight_id} has no flight plan"),
            );
        };
        rec
    };
    if !matches!(record.plan.state, PlanState::Active | PlanState::Held) {
        return conflict(next_text(&record.plan));
    }
    let (op_name, verb) = match req.action {
        PlanAnswerAction::Continue => (
            "flightplan continue",
            "let the held step of your flight plan continue",
        ),
        PlanAnswerAction::Approve => (
            "flightplan approve",
            "approved your request, so the plan is now as you asked",
        ),
        PlanAnswerAction::Refuse => (
            "flightplan refuse",
            "refused your request, so the plan stays as it was",
        ),
    };
    let words = req.words.unwrap_or_default();
    if let Err(msg) = check_text(
        op_name,
        &words,
        req.action != PlanAnswerAction::Approve,
        true,
    ) {
        return api_error(StatusCode::BAD_REQUEST, "bad_request", msg);
    }
    let held_step = record
        .plan
        .hold
        .as_ref()
        .and_then(|h| h.step.as_deref())
        .unwrap_or("");
    let by = match auth.identity.role {
        TokenRole::Human => PlanActor::Person,
        _ => PlanActor::Controller,
    };
    let answered = if is_flight_keyed {
        match answer_flight_plan_hold(
            &state,
            record.plan.id,
            by,
            req.action,
            words.clone(),
            req.holds,
        ) {
            Ok(p) => p,
            Err(StoreError::BadRequest(m)) => {
                return api_error(StatusCode::BAD_REQUEST, "bad_request", scrub(&m));
            }
            Err(StoreError::Conflict(m)) => return conflict(scrub(&m)),
            Err(e) => return map_err(e),
        }
    } else {
        let act_req = PlanActRequest {
            by,
            act: PlanAct::Answer {
                action: req.action,
                words: words.clone(),
                holds: req.holds,
            },
        };
        match plans_store::act_on_plan(
            &state.store,
            &state.events_tx,
            record.plan.id,
            act_req,
            |owner, r| authorize_act(owner, &auth.identity, r),
        ) {
            Ok(p) => p,
            Err(StoreError::BadRequest(m)) => {
                return api_error(StatusCode::BAD_REQUEST, "bad_request", scrub(&m));
            }
            Err(StoreError::Conflict(m)) => return conflict(scrub(&m)),
            Err(e) => return map_err(e),
        }
    };
    let suffix = if words.is_empty() {
        String::new()
    } else {
        format!(": {words}")
    };
    let declined = if answered.state == PlanState::Complete {
        declined_section(&answered)
    } else {
        String::new()
    };
    let (actor_label, sender) = match by {
        PlanActor::Person => ("The person", "human"),
        _ => ("The controller", CONTROLLER_SENDER),
    };
    let deliv_text = format!(
        "{actor_label} {verb}{suffix}\nNext: {}{declined}",
        next_text(&answered)
    );
    let deliv_req = CreateDeliveryRequest {
        tower_id,
        terminal_key: flight.terminal.clone(),
        kind: DeliveryKind::PlanHold,
        sender: sender.to_string(),
        payload: Value::String(deliv_text),
        ttl_ms: Some(DELIVERY_MS),
        expect_report: None,
    };
    let outcome = create_delivery_op(&state, Some(&auth.token_id), deliv_req, true)
        .await
        .ok()
        .and_then(|r| r.outcome);
    let delivered = is_delivered(outcome);
    let text = format_answer_output(req.action, &answered, held_step, &flight_id, delivered);
    (
        StatusCode::OK,
        Json(AnswerPlanResponse {
            plan: answered,
            delivered,
            outcome,
            text,
        }),
    )
        .into_response()
}
