use crate::agents::flights::store as flights_store;
use crate::agents::identities::store::controller_agent_id_conn;
use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::deliveries::with_message::{DirectMessageRecord, create_delivery_with_message_op};
use crate::machine::live::{conflict, live_flight, load_active_tower};
use crate::machine::routes::require_tower_session;
use crate::messages::MessageSenderKind;
use crate::messages::store as messages_store;
use crate::routes::{AppState, map_err};
use airport_machine::flight_state::{DELIVERY_MS, wait_outcome_error};
use airport_machine::text::{CONTROLLER_SENDER, check_text, trim_js};
use airport_protocol::{
    CreateDeliveryRequest, DeliveryKind, DeliverySenderKind, SendMessageRequest,
    SendMessageResponse,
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
    let (sender_agent_id, text) = if from_flight {
        let sender = auth.identity.flight_id.as_deref().unwrap_or("");
        let own_flight = flights.iter().find(|f| f.callsign.as_str() == sender);
        if sender == CONTROLLER_SENDER || own_flight.is_none() {
            let msg = if sender == CONTROLLER_SENDER {
                "a flight cannot send as the controller"
            } else {
                "send needs pilot token to name a flight of this tower"
            };
            return api_error(StatusCode::FORBIDDEN, "forbidden", msg);
        }
        let own = own_flight.expect("checked above");
        let caller_agent =
            match crate::deliveries::routes::resolve_caller_agent_id(&state.store, &auth) {
                Ok(a) => a,
                Err(resp) => return resp,
            };
        if caller_agent.as_ref() != Some(&own.pilot_agent_id) {
            return api_error(
                StatusCode::FORBIDDEN,
                "forbidden",
                "pilot token does not match the live flight for this callsign",
            );
        }
        if req.to.is_empty() || req.text.is_empty() {
            return bad_request("send needs flight, text");
        }
        if req.to == sender || own.id.as_str() == req.to {
            return bad_request("a flight does not send to itself");
        }
        let trimmed = trim_js(&req.text).to_string();
        if let Err(msg) = check_text("send", &trimmed, true, true) {
            return bad_request(msg);
        }
        if req.to == CONTROLLER_SENDER {
            let ctrl_agent = match state
                .store
                .with_conn(|conn| controller_agent_id_conn(conn, &tower_id))
            {
                Ok(Some(id)) => id,
                Ok(None) => {
                    return api_error(
                        StatusCode::NOT_FOUND,
                        "not_found",
                        "controller agent not found for tower",
                    );
                }
                Err(e) => return map_err(e),
            };
            if let Err(e) = messages_store::insert_message(
                &state.store,
                &state.events_tx,
                &tower_id,
                MessageSenderKind::Pilot,
                Some(&own.pilot_agent_id),
                &ctrl_agent,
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
        (own.pilot_agent_id.clone(), trimmed)
    } else {
        if req.to.is_empty() || req.text.is_empty() {
            return bad_request("send needs flight, text");
        }
        if let Err(msg) = check_text("send", &req.text, false, false) {
            return bad_request(msg);
        }
        let ctrl_agent = match state
            .store
            .with_conn(|conn| controller_agent_id_conn(conn, &tower_id))
        {
            Ok(Some(id)) => id,
            Ok(None) => {
                return api_error(
                    StatusCode::NOT_FOUND,
                    "not_found",
                    "controller agent not found for tower",
                );
            }
            Err(e) => return map_err(e),
        };
        (ctrl_agent, req.text)
    };
    let (flight, _live) = match live_flight(&state, &tower, &flights, &req.to, from_flight, false) {
        Ok(v) => v,
        Err(resp) => return resp,
    };
    let (delivery_sender_kind, msg_sender_kind) = if from_flight {
        (DeliverySenderKind::Pilot, MessageSenderKind::Pilot)
    } else {
        (
            DeliverySenderKind::Controller,
            MessageSenderKind::Controller,
        )
    };
    let deliv_req = CreateDeliveryRequest {
        tower_id: tower_id.clone(),
        recipient_agent_id: flight.pilot_agent_id.clone(),
        kind: DeliveryKind::Direct,
        sender_kind: delivery_sender_kind,
        sender_agent_id: Some(sender_agent_id.clone()),
        payload: Value::String(text.clone()),
        ttl_ms: Some(DELIVERY_MS),
        expect_report: None,
    };
    let deliv = match create_delivery_with_message_op(
        &state,
        deliv_req,
        true,
        Some(DirectMessageRecord {
            sender_kind: msg_sender_kind,
            sender_agent_id: Some(&sender_agent_id),
            recipient_agent_id: &flight.pilot_agent_id,
            text: &text,
        }),
    )
    .await
    {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    if let Err(msg) = wait_outcome_error(deliv.outcome, flight.callsign.as_str(), from_flight) {
        return conflict(msg);
    }
    (
        StatusCode::OK,
        Json(SendMessageResponse {
            delivery_id: Some(deliv.delivery.id),
            outcome: deliv.outcome,
            text: format!("sent to {}", flight.callsign),
        }),
    )
        .into_response()
}
