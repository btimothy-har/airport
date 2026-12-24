use crate::agents::flights::store as flights_store;
use crate::agents::identities::store::controller_agent_id_conn;
use crate::agents::require_tower_access;
use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::deliveries::routes::create_delivery_op;
use crate::identifiers::format_flight_label;
use crate::machine::live::{conflict, flight_of, load_active_tower};
use crate::machine::plan_checks::CheckKey;
use crate::plans::flight_store::update_flight_plan;
use crate::plans::rules::answer_flight_hold;
use crate::plans::seams::HoldAnswerDecision;
use crate::plans::store::get_plan;
use crate::routes::{AppState, map_err};
use crate::store::StoreError;
use airport_machine::flight_state::{DELIVERY_MS, is_delivered};
use airport_machine::plan_format::{continued_text, next_text};
use airport_machine::text::{check_text, scrub};
use airport_protocol::{
    AnswerPlanRequest, AnswerPlanResponse, CreateDeliveryRequest, DeliveryKind, DeliverySenderKind,
    Plan, PlanActor, PlanAnswerAction, PlanState,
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
    Path((tower_id, plan_id)): Path<(String, i64)>,
    payload: Result<Json<AnswerPlanRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    if req.hold < 1 {
        return api_error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "hold must be a positive integer",
        );
    }
    if let Err(resp) = load_active_tower(&state, &tower_id) {
        return resp;
    }
    let record = match get_plan(&state.store, plan_id) {
        Ok(Some(rec)) if rec.owner.tower_id.as_deref() == Some(tower_id.as_str()) => rec,
        Ok(_) => {
            return api_error(
                StatusCode::NOT_FOUND,
                "not_found",
                format!("plan {plan_id} not found"),
            );
        }
        Err(e) => return map_err(e),
    };
    if !matches!(record.plan.state, PlanState::Active | PlanState::Held) {
        return conflict(next_text(&record.plan));
    }
    let Some(flight_id) = record.plan.flight_id.as_ref().map(|f| f.as_str()) else {
        return api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("plan {plan_id} has no flight"),
        );
    };
    let flights = match flights_store::list_flights(&state.store, &tower_id) {
        Ok(f) => f,
        Err(e) => return map_err(e),
    };
    let flight = match flight_of(&state, &tower_id, &flights, flight_id) {
        Ok(f) => f,
        Err(resp) => return resp,
    };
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
    let answered = match answer_flight_plan_hold(
        &state,
        record.plan.id,
        by,
        req.action,
        words.clone(),
        req.hold,
    ) {
        Ok(p) => p,
        Err(StoreError::BadRequest(m)) => {
            return api_error(StatusCode::BAD_REQUEST, "bad_request", scrub(&m));
        }
        Err(StoreError::Conflict(m)) => return conflict(scrub(&m)),
        Err(e) => return map_err(e),
    };
    let suffix = if words.is_empty() {
        String::new()
    } else {
        format!(": {words}")
    };
    let (actor_label, sender_kind, sender_agent_id) = match by {
        PlanActor::Person => ("The person", DeliverySenderKind::Human, None),
        _ => {
            let ctrl_agent = state
                .store
                .with_conn(|conn| controller_agent_id_conn(conn, &tower_id))
                .ok()
                .flatten();
            ("The controller", DeliverySenderKind::Controller, ctrl_agent)
        }
    };
    let deliv_text = format!(
        "{actor_label} {verb}{suffix}\nNext: {}",
        next_text(&answered)
    );
    let deliv_req = CreateDeliveryRequest {
        tower_id,
        recipient_agent_id: flight.pilot_agent_id.clone(),
        kind: DeliveryKind::PlanHold,
        sender_kind,
        sender_agent_id,
        payload: Value::String(deliv_text),
        ttl_ms: Some(DELIVERY_MS),
        expect_report: None,
    };
    let outcome = create_delivery_op(&state, deliv_req, true)
        .await
        .ok()
        .and_then(|r| r.outcome);
    let delivered = is_delivered(outcome);
    let flight_label = format_flight_label(&flight.callsign, &flight.id);
    let text = format_answer_output(req.action, &answered, held_step, &flight_label, delivered);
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
