use crate::auth::{AuthUser, TokenRole};
use crate::contract::{ServerEvent, ServerEventData, api_error};
use crate::deliveries::contract::{
    AckDeliveryRequest, AckMode, CreateDeliveryRequest, CreateDeliveryResponse, Delivery,
    DeliveryKind, DeliveryListResponse, DeliveryState, WaitOutcome,
};
use crate::deliveries::store::{self, CreateDeliveryInput, DeliveryRow, DirectMessageRecord};
use crate::routes::AppState;
use crate::store::{Store, StoreError, now_ms};
use axum::{
    Json,
    extract::{Path, Query, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde::Deserialize;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast;

pub type AckHook = Arc<dyn Fn(&Store, &Delivery) + Send + Sync>;

const DEFAULT_TTL_MS: i64 = 5_000;
const MAX_TTL_MS: i64 = 86_400_000;
pub(crate) const MAX_WAIT_TTL_MS: i64 = 60_000;
pub(crate) const MAX_GRACE_MS: i64 = 5_000;

fn map_store_err(err: StoreError) -> Response {
    crate::routes::map_err(err)
}

fn bad_request(msg: &str) -> Response {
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

pub async fn create_delivery_op(
    state: &AppState,
    sender_token_id: Option<&str>,
    req: CreateDeliveryRequest,
    wait: bool,
) -> Result<CreateDeliveryResponse, Response> {
    create_delivery_with_message_op(state, sender_token_id, req, wait, None).await
}

pub async fn create_delivery_with_message_op(
    state: &AppState,
    sender_token_id: Option<&str>,
    req: CreateDeliveryRequest,
    wait: bool,
    message: Option<DirectMessageRecord<'_>>,
) -> Result<CreateDeliveryResponse, Response> {
    let tower_id = req.tower_id.trim().to_string();
    let terminal_key = req.terminal_key.trim().to_string();
    let sender = req.sender.trim().to_string();
    if tower_id.is_empty() || terminal_key.is_empty() || sender.is_empty() {
        return Err(bad_request(
            "tower_id, terminal_key, and sender must be non-empty",
        ));
    }
    let ttl_ms = req.ttl_ms.unwrap_or(DEFAULT_TTL_MS);
    let max_ttl = if wait { MAX_WAIT_TTL_MS } else { MAX_TTL_MS };
    if ttl_ms <= 0 || ttl_ms > max_ttl {
        return Err(bad_request("ttl_ms out of allowed range"));
    }
    let now = now_ms();
    let expires_at = now
        .checked_add(ttl_ms)
        .ok_or_else(|| bad_request("ttl_ms overflow"))?;
    let expect_report = req.expect_report.unwrap_or(false);

    // Subscribe before committing so fast claim/ack events are never missed.
    let rx = wait.then(|| state.events_tx.subscribe());

    let delivery = store::create_delivery_with_message(
        &state.store,
        &state.events_tx,
        CreateDeliveryInput {
            tower_id,
            terminal_key,
            kind: req.kind,
            sender,
            sender_token_id,
            payload: req.payload,
            expect_report,
            now,
            expires_at,
        },
        message,
    )
    .map_err(map_store_err)?;

    if let Some(rx) = rx {
        let mut guard = WithdrawOnDrop {
            state,
            id: delivery.id,
            armed: true,
        };
        let (final_delivery, outcome) =
            wait_for_delivery(state, rx, delivery.id, expires_at, ttl_ms.min(MAX_GRACE_MS)).await?;
        guard.armed = false;
        Ok(CreateDeliveryResponse {
            delivery: final_delivery,
            outcome: Some(outcome),
        })
    } else {
        Ok(CreateDeliveryResponse {
            delivery,
            outcome: None,
        })
    }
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
pub struct CreateDeliveryQuery {
    wait: Option<bool>,
}

pub async fn create_delivery(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<CreateDeliveryQuery>,
    payload: Result<Json<CreateDeliveryRequest>, JsonRejection>,
) -> Response {
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return bad_request(&err.body_text()),
    };
    let tower_trim = req.tower_id.trim();
    let sender_trim = req.sender.trim();
    if tower_trim.is_empty() || req.terminal_key.trim().is_empty() || sender_trim.is_empty() {
        return bad_request("tower_id, terminal_key, and sender must be non-empty");
    }
    let allowed = match auth.identity.role {
        TokenRole::Human => req.kind == DeliveryKind::WorkspaceSendNow && sender_trim == "human",
        TokenRole::Controller => {
            matches!(
                req.kind,
                DeliveryKind::Assignment | DeliveryKind::Direct | DeliveryKind::PlanHold
            ) && auth.identity.tower_id.as_deref() == Some(tower_trim)
                && sender_trim == "controller"
        }
        TokenRole::Pilot => {
            let expected_sender = auth
                .identity
                .flight_id
                .as_deref()
                .or(auth.identity.terminal_key.as_deref());
            req.kind == DeliveryKind::Direct
                && auth.identity.tower_id.as_deref() == Some(tower_trim)
                && expected_sender == Some(sender_trim)
        }
    };
    if !allowed {
        return forbidden("caller role, tower, kind, or sender not permitted");
    }
    let wait = query.wait.unwrap_or(false);
    match create_delivery_op(&state, Some(&auth.token_id), req, wait).await {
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
pub struct ListDeliveriesQuery {
    terminal_key: String,
    state: Option<DeliveryState>,
}

pub async fn list_deliveries(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<ListDeliveriesQuery>,
) -> Response {
    let tk = query.terminal_key.trim();
    if tk.is_empty() {
        return bad_request("terminal_key must be non-empty");
    }
    if auth.identity.role == TokenRole::Pilot && auth.identity.terminal_key.as_deref() != Some(tk) {
        return forbidden("pilots may list only their own terminal_key");
    }
    let tower_filter = match auth.identity.role {
        TokenRole::Controller | TokenRole::Pilot => auth.identity.tower_id.as_deref(),
        TokenRole::Human => None,
    };
    match store::list_deliveries(&state.store, tk, tower_filter, query.state) {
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
            auth.identity.tower_id.as_deref() == Some(row.delivery.tower_id.as_str())
                && auth.identity.terminal_key.as_deref() == Some(row.delivery.terminal_key.as_str())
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
    if auth.identity.role == TokenRole::Human
        || auth.identity.tower_id.as_deref() != Some(row.delivery.tower_id.as_str())
        || auth.identity.terminal_key.as_deref() != Some(row.delivery.terminal_key.as_str())
    {
        return forbidden("only the target terminal may claim this delivery");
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
    if auth.identity.role == TokenRole::Human
        || auth.identity.tower_id.as_deref() != Some(row.delivery.tower_id.as_str())
        || auth.identity.terminal_key.as_deref() != Some(row.delivery.terminal_key.as_str())
    {
        return forbidden("only the target terminal may ack this delivery");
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
        TokenRole::Pilot => row.sender_token_id.as_deref() == Some(auth.token_id.as_str()),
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
mod tests {
    use super::*;
    use crate::auth::AuthIdentity;
    use crate::store::StoreConfig;
    use std::sync::Mutex;
    use tokio::sync::watch;

    #[tokio::test]
    async fn post_ack_hook_fires_once_on_delivered_modes_and_not_on_failed_or_409() {
        let dir = std::env::temp_dir().join(format!("airport-ack-hook-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("airport.db");
        let store = Arc::new(Store::open_for_test(&db_path, &dir, StoreConfig::default()).unwrap());
        let (events_tx, _) = broadcast::channel(32);
        let (shutdown_tx, _) = watch::channel(false);
        let calls = Arc::new(Mutex::new(Vec::<(i64, Option<AckMode>)>::new()));
        let calls_ref = Arc::clone(&calls);
        let inbox_notifier = Arc::new(crate::agents::towers::InboxNotifier::new(
            Arc::clone(&store),
            events_tx.clone(),
            crate::agents::towers::store::ClockConfig::default(),
            crate::machine::HerdrFeed::new(),
        ));
        let state = AppState {
            store: Arc::clone(&store),
            events_tx: events_tx.clone(),
            shutdown_tx: shutdown_tx.clone(),
            on_delivery_acked: Some(Arc::new(move |_store, d| {
                calls_ref.lock().unwrap().push((d.id, d.ack_mode));
            })),
            request_log: crate::log::RequestLog::noop(),
            in_flight: crate::restart::InFlightTracker::new(),
            connections: crate::connections::ConnectionRegistry::new(),
            inbox_notifier,
            clock: crate::agents::towers::store::ClockConfig::default(),
            herdr: crate::machine::HerdrFeed::new(),
            machine: Arc::new(crate::machine::MachineRuntime::for_tests()),
            plan_checks: crate::machine::plan_checks::PlanCheckCoordinator::new(
                Arc::clone(&store),
                events_tx.clone(),
                shutdown_tx.clone(),
                crate::machine::HerdrFeed::new(),
                Arc::new(crate::machine::MachineRuntime::for_tests()),
            ),
        };
        let ctrl = AuthUser {
            token_id: "tok_ctrl".into(),
            identity: AuthIdentity {
                role: TokenRole::Controller,
                tower_id: Some("t1".into()),
                flight_id: None,
                terminal_key: Some("controller:t1".into()),
            },
        };

        for mode in [AckMode::IdleStarted, AckMode::QueuedAside, AckMode::Failed] {
            let created = create_delivery_op(
                &state,
                None,
                CreateDeliveryRequest {
                    tower_id: "t1".into(),
                    terminal_key: "controller:t1".into(),
                    kind: DeliveryKind::WorkspaceSendNow,
                    sender: "human".into(),
                    payload: serde_json::json!({ "channel_id": 1, "message_ids": [10] }),
                    ttl_ms: Some(5000),
                    expect_report: Some(false),
                },
                false,
            )
            .await
            .unwrap();
            let id = created.delivery.id;
            assert_eq!(
                ack_delivery(
                    State(state.clone()),
                    ctrl.clone(),
                    Path(id),
                    Ok(Json(AckDeliveryRequest { mode })),
                )
                .await
                .status(),
                StatusCode::CONFLICT
            );
            assert_eq!(
                claim_delivery(State(state.clone()), ctrl.clone(), Path(id))
                    .await
                    .status(),
                StatusCode::OK
            );
            assert_eq!(
                ack_delivery(
                    State(state.clone()),
                    ctrl.clone(),
                    Path(id),
                    Ok(Json(AckDeliveryRequest { mode })),
                )
                .await
                .status(),
                StatusCode::OK
            );
            assert_eq!(
                ack_delivery(
                    State(state.clone()),
                    ctrl.clone(),
                    Path(id),
                    Ok(Json(AckDeliveryRequest { mode })),
                )
                .await
                .status(),
                StatusCode::CONFLICT
            );
        }

        let recorded = calls.lock().unwrap().clone();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(
            recorded,
            vec![
                (1, Some(AckMode::IdleStarted)),
                (2, Some(AckMode::QueuedAside)),
            ]
        );
    }
}
