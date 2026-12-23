use crate::agents::identities::store::agent_by_token_id_conn;
use crate::auth::{AuthUser, TokenRole};
use crate::contract::{ServerEvent, ServerEventData, api_error};
use crate::deliveries::contract::{
    AckDeliveryRequest, AckMode, CreateDeliveryRequest, CreateDeliveryResponse, Delivery,
    DeliveryKind, DeliveryListResponse, DeliverySenderKind, DeliveryState, WaitOutcome,
};
use crate::deliveries::store::{self, DeliveryRow};
use crate::routes::AppState;
use crate::store::{Store, StoreError, internal, now_ms};
use airport_protocol::AgentId;
use axum::{
    Json,
    extract::{
        Path, Query, State,
        rejection::{JsonRejection, QueryRejection},
    },
    http::StatusCode,
    response::{IntoResponse, Response},
};
use rusqlite::OptionalExtension;
use serde::Deserialize;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast;

pub type AckHook = Arc<dyn Fn(&Store, &Delivery) + Send + Sync>;

pub(super) const DEFAULT_TTL_MS: i64 = 5_000;
pub(super) const MAX_TTL_MS: i64 = 86_400_000;
pub(crate) const MAX_WAIT_TTL_MS: i64 = 60_000;
pub(crate) const MAX_GRACE_MS: i64 = 5_000;

pub(super) fn map_store_err(err: StoreError) -> Response {
    crate::routes::map_err(err)
}

pub(super) fn bad_request(msg: &str) -> Response {
    api_error(StatusCode::BAD_REQUEST, "bad_request", msg)
}

fn forbidden(msg: &str) -> Response {
    api_error(StatusCode::FORBIDDEN, "forbidden", msg)
}

fn conflict(msg: &str) -> Response {
    api_error(StatusCode::CONFLICT, "conflict", msg)
}

fn fetch_or_404(store: &Store, id: i64) -> Result<DeliveryRow, Response> {
    store::fetch_delivery(store, id)
        .map_err(map_store_err)?
        .ok_or_else(|| api_error(StatusCode::NOT_FOUND, "not_found", "delivery not found"))
}

pub(crate) fn resolve_caller_agent_id(
    store: &Store,
    auth: &AuthUser,
) -> Result<Option<AgentId>, Response> {
    if auth.identity.role == TokenRole::Human {
        return Ok(None);
    }
    store
        .with_conn(|conn| {
            let Some(agent_id) = agent_by_token_id_conn(conn, &auth.token_id)? else {
                return Ok(None);
            };
            // Transitional guard until tokens carry agent_id directly: ensure a closed flight's
            // old pilot token (carrying its old terminal_key) cannot impersonate a new open flight
            // that reused the same callsign on a different terminal.
            if auth.identity.role == TokenRole::Pilot
                && let Some(tk) = auth.identity.terminal_key.as_deref()
            {
                let live_term: Option<Option<String>> = conn
                    .query_row(
                        "SELECT terminal FROM agent_state WHERE agent_id = ?1",
                        rusqlite::params![agent_id.as_str()],
                        |r| r.get(0),
                    )
                    .optional()
                    .map_err(internal)?;
                if let Some(Some(cur)) = live_term
                    && cur != tk
                {
                    return Ok(None);
                }
            }
            Ok(Some(agent_id))
        })
        .map_err(map_store_err)
}

pub async fn create_delivery_op(
    state: &AppState,
    req: CreateDeliveryRequest,
    wait: bool,
) -> Result<CreateDeliveryResponse, Response> {
    super::with_message::create_delivery_with_message_op(state, req, wait, None).await
}

pub(super) async fn wait_or_return_delivery(
    state: &AppState,
    delivery: Delivery,
    ttl_ms: i64,
    rx: Option<broadcast::Receiver<ServerEvent>>,
) -> Result<CreateDeliveryResponse, Response> {
    let Some(rx) = rx else {
        return Ok(CreateDeliveryResponse {
            delivery,
            outcome: None,
        });
    };
    let mut guard = WithdrawOnDrop {
        state,
        id: delivery.id,
        armed: true,
    };
    let (final_delivery, outcome) = wait_for_delivery(
        state,
        rx,
        delivery.id,
        delivery.expires_at,
        ttl_ms.min(MAX_GRACE_MS),
    )
    .await?;
    guard.armed = false;
    Ok(CreateDeliveryResponse {
        delivery: final_delivery,
        outcome: Some(outcome),
    })
}

struct WithdrawOnDrop<'a> {
    state: &'a AppState,
    id: i64,
    armed: bool,
}

impl Drop for WithdrawOnDrop<'_> {
    fn drop(&mut self) {
        if self.armed {
            let _ = store::try_withdraw(&self.state.store, &self.state.events_tx, self.id);
        }
    }
}

async fn wait_for_delivery(
    state: &AppState,
    mut rx: broadcast::Receiver<ServerEvent>,
    id: i64,
    expires_at: i64,
    grace_ms: i64,
) -> Result<(Delivery, WaitOutcome), Response> {
    let mut shutdown_rx = state.shutdown_tx.subscribe();
    loop {
        let row = fetch_or_404(&state.store, id)?;
        match row.delivery.state {
            DeliveryState::Delivered => {
                let outcome = match row.delivery.ack_mode {
                    Some(AckMode::QueuedAside) => WaitOutcome::QueuedAside,
                    _ => WaitOutcome::IdleStarted,
                };
                return Ok((row.delivery, outcome));
            }
            DeliveryState::Failed => return Ok((row.delivery, WaitOutcome::Failed)),
            DeliveryState::Withdrawn => return Ok((row.delivery, WaitOutcome::Withdrawn)),
            DeliveryState::Pending => {
                let remaining = expires_at - now_ms();
                if remaining <= 0 || *shutdown_rx.borrow() {
                    if let Some(withdrawn) = store::try_withdraw(&state.store, &state.events_tx, id)
                        .map_err(map_store_err)?
                    {
                        return Ok((withdrawn, WaitOutcome::Withdrawn));
                    }
                    // Withdraw lost to a concurrent transition; re-read actual state on next loop.
                    continue;
                }
                wait_tick(&mut rx, &mut shutdown_rx, id, remaining as u64).await;
            }
            DeliveryState::Claimed => {
                let base = row.claimed_at.unwrap_or(expires_at);
                let remaining = base.saturating_add(grace_ms) - now_ms();
                if remaining <= 0 || *shutdown_rx.borrow() {
                    return Ok((row.delivery, WaitOutcome::Unconfirmed));
                }
                wait_tick(&mut rx, &mut shutdown_rx, id, remaining as u64).await;
            }
        }
    }
}

async fn wait_tick(
    rx: &mut broadcast::Receiver<ServerEvent>,
    shutdown_rx: &mut tokio::sync::watch::Receiver<bool>,
    id: i64,
    remaining_ms: u64,
) {
    let sleep = tokio::time::sleep(Duration::from_millis(remaining_ms));
    tokio::pin!(sleep);
    loop {
        tokio::select! {
            _ = &mut sleep => return,
            _ = shutdown_rx.changed() => return,
            msg = rx.recv() => match msg {
                Ok(ev) => {
                    if let ServerEventData::DeliveryUpdated(d) = ev.data
                        && d.delivery_id == id
                    {
                        return;
                    }
                }
                // On lag or close, return immediately so the caller re-reads SQLite state.
                Err(_) => return,
            }
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateDeliveryQuery {
    wait: Option<bool>,
}

pub async fn create_delivery(
    State(state): State<AppState>,
    auth: AuthUser,
    query: Result<Query<CreateDeliveryQuery>, QueryRejection>,
    payload: Result<Json<CreateDeliveryRequest>, JsonRejection>,
) -> Response {
    let Query(query) = match query {
        Ok(q) => q,
        Err(err) => return bad_request(&err.body_text()),
    };
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return bad_request(&err.body_text()),
    };
    let tower_trim = req.tower_id.trim();
    if tower_trim.is_empty() || req.recipient_agent_id.as_str().trim().is_empty() {
        return bad_request("tower_id and recipient_agent_id must be non-empty");
    }
    let caller_agent = match resolve_caller_agent_id(&state.store, &auth) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    let allowed = match auth.identity.role {
        TokenRole::Human => {
            req.kind == DeliveryKind::WorkspaceSendNow
                && req.sender_kind == DeliverySenderKind::Human
                && req.sender_agent_id.is_none()
        }
        TokenRole::Controller => {
            matches!(
                req.kind,
                DeliveryKind::Assignment | DeliveryKind::Direct | DeliveryKind::PlanHold
            ) && auth.identity.tower_id.as_deref() == Some(tower_trim)
                && req.sender_kind == DeliverySenderKind::Controller
                && caller_agent.is_some()
                && req.sender_agent_id.as_ref() == caller_agent.as_ref()
        }
        TokenRole::Pilot => {
            req.kind == DeliveryKind::Direct
                && auth.identity.tower_id.as_deref() == Some(tower_trim)
                && req.sender_kind == DeliverySenderKind::Pilot
                && caller_agent.is_some()
                && req.sender_agent_id.as_ref() == caller_agent.as_ref()
        }
    };
    if !allowed {
        return forbidden("caller role, tower, kind, or sender not permitted");
    }
    let wait = query.wait.unwrap_or(false);
    match create_delivery_op(&state, req, wait).await {
        Ok(body) => {
            let status = if wait {
                StatusCode::OK
            } else {
                StatusCode::CREATED
            };
            (status, Json(body)).into_response()
        }
        Err(resp) => resp,
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ListDeliveriesQuery {
    recipient_agent_id: AgentId,
    state: Option<DeliveryState>,
}

pub async fn list_deliveries(
    State(state): State<AppState>,
    auth: AuthUser,
    query: Result<Query<ListDeliveriesQuery>, QueryRejection>,
) -> Response {
    let Query(query) = match query {
        Ok(q) => q,
        Err(err) => return bad_request(&err.body_text()),
    };
    let trimmed = query.recipient_agent_id.as_str().trim();
    if trimmed.is_empty() {
        return bad_request("recipient_agent_id must be non-empty");
    }
    let recipient_agent_id = AgentId::new(trimmed);
    if auth.identity.role == TokenRole::Pilot {
        let caller_agent = match resolve_caller_agent_id(&state.store, &auth) {
            Ok(a) => a,
            Err(resp) => return resp,
        };
        if caller_agent.as_ref() != Some(&recipient_agent_id) {
            return forbidden("pilots may list only their own recipient_agent_id");
        }
    }
    let tower_filter = match auth.identity.role {
        TokenRole::Controller | TokenRole::Pilot => auth.identity.tower_id.as_deref(),
        TokenRole::Human => None,
    };
    match store::list_deliveries(&state.store, &recipient_agent_id, tower_filter, query.state) {
        Ok(deliveries) => {
            (StatusCode::OK, Json(DeliveryListResponse { deliveries })).into_response()
        }
        Err(err) => map_store_err(err),
    }
}

pub async fn get_delivery(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Response {
    let row = match fetch_or_404(&state.store, id) {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let allowed = match auth.identity.role {
        TokenRole::Human => true,
        TokenRole::Controller => {
            auth.identity.tower_id.as_deref() == Some(row.delivery.tower_id.as_str())
        }
        TokenRole::Pilot => {
            let caller_agent = match resolve_caller_agent_id(&state.store, &auth) {
                Ok(a) => a,
                Err(resp) => return resp,
            };
            auth.identity.tower_id.as_deref() == Some(row.delivery.tower_id.as_str())
                && caller_agent.as_ref() == Some(&row.delivery.recipient_agent_id)
        }
    };
    if !allowed {
        return forbidden("not permitted to read this delivery");
    }
    (StatusCode::OK, Json(row.delivery)).into_response()
}

pub async fn claim_delivery(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Response {
    let row = match fetch_or_404(&state.store, id) {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let caller_agent = match resolve_caller_agent_id(&state.store, &auth) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    if auth.identity.role == TokenRole::Human
        || auth.identity.tower_id.as_deref() != Some(row.delivery.tower_id.as_str())
        || caller_agent.as_ref() != Some(&row.delivery.recipient_agent_id)
    {
        return forbidden("only the target agent may claim this delivery");
    }
    match store::claim_delivery(&state.store, &state.events_tx, id) {
        Ok(Some(updated)) => (StatusCode::OK, Json(updated)).into_response(),
        Ok(None) => conflict("delivery cannot be claimed (already claimed, settled, or expired)"),
        Err(err) => map_store_err(err),
    }
}

pub async fn ack_delivery(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    payload: Result<Json<AckDeliveryRequest>, JsonRejection>,
) -> Response {
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return bad_request(&err.body_text()),
    };
    let row = match fetch_or_404(&state.store, id) {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let caller_agent = match resolve_caller_agent_id(&state.store, &auth) {
        Ok(a) => a,
        Err(resp) => return resp,
    };
    if auth.identity.role == TokenRole::Human
        || auth.identity.tower_id.as_deref() != Some(row.delivery.tower_id.as_str())
        || caller_agent.as_ref() != Some(&row.delivery.recipient_agent_id)
    {
        return forbidden("only the target agent may ack this delivery");
    }
    let updated = match store::ack_delivery(&state.store, &state.events_tx, id, req.mode) {
        Ok(Some(d)) => d,
        Ok(None) => return conflict("delivery must be claimed before ack"),
        Err(err) => return map_store_err(err),
    };
    if updated.state == DeliveryState::Delivered
        && let Some(hook) = &state.on_delivery_acked
    {
        hook(&state.store, &updated);
    }
    (StatusCode::OK, Json(updated)).into_response()
}

pub async fn withdraw_delivery(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Response {
    let row = match fetch_or_404(&state.store, id) {
        Ok(r) => r,
        Err(resp) => return resp,
    };
    let allowed = match auth.identity.role {
        TokenRole::Human => row.delivery.kind == DeliveryKind::WorkspaceSendNow,
        TokenRole::Controller => {
            auth.identity.tower_id.as_deref() == Some(row.delivery.tower_id.as_str())
        }
        TokenRole::Pilot => {
            let caller_agent = match resolve_caller_agent_id(&state.store, &auth) {
                Ok(a) => a,
                Err(resp) => return resp,
            };
            caller_agent.is_some() && row.delivery.sender_agent_id.as_ref() == caller_agent.as_ref()
        }
    };
    if !allowed {
        return forbidden("not permitted to withdraw this delivery");
    }
    match store::try_withdraw(&state.store, &state.events_tx, id) {
        Ok(Some(withdrawn)) => (StatusCode::OK, Json(withdrawn)).into_response(),
        Ok(None) => conflict("only pending deliveries can be withdrawn"),
        Err(err) => map_store_err(err),
    }
}
#[cfg(test)]
#[path = "routes_tests.rs"]
mod tests;
