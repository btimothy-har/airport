use crate::agents::flights::store as flights_store;
use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::deliveries::routes::create_delivery_op;
use crate::machine::live::{conflict, live_flight, load_active_tower};
use crate::machine::routes::require_tower_session;
use crate::messages::MessageSenderKind;
use crate::messages::store as messages_store;
use crate::routes::{AppState, map_err};
use crate::text::MAX_TEXT;
use airport_machine::flight_state::{DELIVERY_MS, wait_outcome_error};
use airport_machine::text::{CONTROLLER_SENDER, check_text, trim_js};
use airport_protocol::{
    CreateDeliveryRequest, DeliveryKind, SendMessageRequest, SendMessageResponse,
};
use axum::Json;
use axum::extract::{Path, State, rejection::JsonRejection};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::Value;

fn bad_request(msg: impl Into<String>) -> Response {
    api_error(StatusCode::BAD_REQUEST, "bad_request", msg)
}

pub async fn send_message(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
    payload: Result<Json<SendMessageRequest>, JsonRejection>,
) -> Response {
    if let Err(resp) = require_tower_session(&auth, &tower_id) {
        return resp;
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return bad_request(err.body_text()),
    };
    let tower = match load_active_tower(&state, &tower_id) {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    let flights = match flights_store::list_flights(&state.store, &tower_id) {
        Ok(f) => f,
        Err(e) => return map_err(e),
    };
    let from_flight = auth.identity.role == TokenRole::Pilot;
    let (sender, text) = if from_flight {
        let sender = auth.identity.flight_id.as_deref().unwrap_or("");
        if sender == CONTROLLER_SENDER || !flights.iter().any(|f| f.id == sender) {
            let msg = if sender == CONTROLLER_SENDER {
                "a flight cannot send as the controller"
            } else {
                "send needs pilot token to name a flight of this tower"
            };
            return api_error(StatusCode::FORBIDDEN, "forbidden", msg);
        }
        if req.to.is_empty() || req.text.is_empty() {
            return bad_request("send needs flight, text");
        }
        if req.to == sender {
            return bad_request("a flight does not send to itself");
        }
        let trimmed = trim_js(&req.text).to_string();
        if let Err(msg) = check_text("send", &trimmed, true, true) {
            return bad_request(msg);
        }
        if req.to == CONTROLLER_SENDER {
            if let Err(e) = messages_store::insert_message(
                &state.store,
                &state.events_tx,
                &tower_id,
                MessageSenderKind::Pilot,
                Some(sender),
                CONTROLLER_SENDER,
                &trimmed,
            ) {
                return map_err(e);
            }
            return (
                StatusCode::OK,
                Json(SendMessageResponse {
                    delivery_id: None,
                    outcome: None,
                    text: "sent to the controller: it reads it with its updates".into(),
                }),
            )
                .into_response();
        }
        (sender.to_string(), trimmed)
    } else {
        if req.to.is_empty() || req.text.is_empty() {
            return bad_request("send needs flight, text");
        }
        if let Err(msg) = check_text("send", &req.text, false, false) {
            return bad_request(msg);
        }
        if req.text.chars().count() > MAX_TEXT {
            return bad_request(format!("send needs a text of 1 to {MAX_TEXT} characters"));
        }
        (CONTROLLER_SENDER.to_string(), req.text)
    };
    let (flight, _live) = match live_flight(&state, &tower, &flights, &req.to, from_flight, false) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let deliv_req = CreateDeliveryRequest {
        tower_id: tower_id.clone(),
        terminal_key: flight.terminal.clone(),
        kind: DeliveryKind::Direct,
        sender: sender.clone(),
        payload: Value::String(text.clone()),
        ttl_ms: Some(DELIVERY_MS),
        expect_report: None,
    };
    let deliv = match create_delivery_op(&state, Some(&auth.token_id), deliv_req, true).await {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    if let Err(msg) = wait_outcome_error(deliv.outcome, &flight.id, from_flight) {
        return conflict(msg);
    }
    let sender_kind = if from_flight {
        MessageSenderKind::Pilot
    } else {
        MessageSenderKind::Controller
    };
    if let Err(e) = messages_store::insert_message(
        &state.store,
        &state.events_tx,
        &tower_id,
        sender_kind,
        Some(&sender),
        &flight.id,
        &text,
    ) {
        return map_err(e);
    }
    (
        StatusCode::OK,
        Json(SendMessageResponse {
            delivery_id: Some(deliv.delivery.id),
            outcome: deliv.outcome,
            text: format!("sent to {}", req.to),
        }),
    )
        .into_response()
}
