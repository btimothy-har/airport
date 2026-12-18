use crate::auth::{AuthUser, random_hex};
use crate::contract::{
    AckDeliveryRequest, AckMode, CreateDeliveryRequest, CreateDeliveryResponse, Delivery,
    DeliveryCreatedData, DeliveryKind, DeliveryListResponse, DeliveryState, DeliveryUpdatedData,
    EventType, ServerEvent, ServerEventData, TokenRole, WaitOutcome, api_error,
};
use crate::routes::AppState;
use crate::store::{Store, insert_event_tx, now_ms};
use axum::{
    Json,
    extract::{Path, Query, State, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use rusqlite::{OptionalExtension, params};
use serde::Deserialize;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast;

pub const DELIVERIES_DDL: &str = "
CREATE TABLE IF NOT EXISTS deliveries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tower_id TEXT NOT NULL,
    terminal_key TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('assignment', 'direct', 'board', 'workspace_send_now', 'plan_hold')),
    sender TEXT NOT NULL,
    sender_token_id TEXT,
    nonce TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'delivered', 'failed', 'withdrawn')),
    ack_mode TEXT CHECK (ack_mode IN ('idle_started', 'queued_aside', 'failed')),
    expect_report INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    claimed_at INTEGER,
    settled_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_deliveries_terminal_state ON deliveries (terminal_key, state, id);";

pub type AckHook = Arc<dyn Fn(&Store, &Delivery) + Send + Sync>;

const DEFAULT_TTL_MS: i64 = 5_000;
const MAX_TTL_MS: i64 = 86_400_000;
const MAX_WAIT_TTL_MS: i64 = 60_000;
const MAX_GRACE_MS: i64 = 5_000;

struct DeliveryRow {
    delivery: Delivery,
    sender_token_id: Option<String>,
    claimed_at: Option<i64>,
}

fn internal_err(e: impl std::fmt::Display) -> Response {
    api_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "internal_error",
        e.to_string(),
    )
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

fn kind_to_str(k: DeliveryKind) -> &'static str {
    match k {
        DeliveryKind::Assignment => "assignment",
        DeliveryKind::Direct => "direct",
        DeliveryKind::Board => "board",
        DeliveryKind::WorkspaceSendNow => "workspace_send_now",
        DeliveryKind::PlanHold => "plan_hold",
    }
}

fn str_to_kind(s: &str) -> rusqlite::Result<DeliveryKind> {
    match s {
        "assignment" => Ok(DeliveryKind::Assignment),
        "direct" => Ok(DeliveryKind::Direct),
        "board" => Ok(DeliveryKind::Board),
        "workspace_send_now" => Ok(DeliveryKind::WorkspaceSendNow),
        "plan_hold" => Ok(DeliveryKind::PlanHold),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "kind".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn state_to_str(s: DeliveryState) -> &'static str {
    match s {
        DeliveryState::Pending => "pending",
        DeliveryState::Claimed => "claimed",
        DeliveryState::Delivered => "delivered",
        DeliveryState::Failed => "failed",
        DeliveryState::Withdrawn => "withdrawn",
    }
}

fn str_to_state(s: &str) -> rusqlite::Result<DeliveryState> {
    match s {
        "pending" => Ok(DeliveryState::Pending),
        "claimed" => Ok(DeliveryState::Claimed),
        "delivered" => Ok(DeliveryState::Delivered),
        "failed" => Ok(DeliveryState::Failed),
        "withdrawn" => Ok(DeliveryState::Withdrawn),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "state".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn ack_to_str(m: AckMode) -> &'static str {
    match m {
        AckMode::IdleStarted => "idle_started",
        AckMode::QueuedAside => "queued_aside",
        AckMode::Failed => "failed",
    }
}

fn str_to_ack(s: &str) -> rusqlite::Result<AckMode> {
    match s {
        "idle_started" => Ok(AckMode::IdleStarted),
        "queued_aside" => Ok(AckMode::QueuedAside),
        "failed" => Ok(AckMode::Failed),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "ack_mode".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

const SELECT_COLS: &str = "id, tower_id, terminal_key, kind, sender, nonce, payload_json, state, ack_mode, expect_report, created_at, expires_at, sender_token_id, claimed_at";

fn row_to_delivery_row(r: &rusqlite::Row<'_>) -> rusqlite::Result<DeliveryRow> {
    let payload_s: String = r.get(6)?;
    let payload = serde_json::from_str(&payload_s).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(6, rusqlite::types::Type::Text, Box::new(e))
    })?;
    let ack_mode = r
        .get::<_, Option<String>>(8)?
        .map(|s| str_to_ack(&s))
        .transpose()?;
    Ok(DeliveryRow {
        delivery: Delivery {
            id: r.get(0)?,
            tower_id: r.get(1)?,
            terminal_key: r.get(2)?,
            kind: str_to_kind(&r.get::<_, String>(3)?)?,
            sender: r.get(4)?,
            nonce: r.get(5)?,
            payload,
            state: str_to_state(&r.get::<_, String>(7)?)?,
            ack_mode,
            expect_report: r.get::<_, i64>(9)? != 0,
            created_at: r.get(10)?,
            expires_at: r.get(11)?,
        },
        sender_token_id: r.get(12)?,
        claimed_at: r.get(13)?,
    })
}

fn fetch_delivery_row(store: &Store, id: i64) -> Result<DeliveryRow, Response> {
    let conn = store.conn.lock().map_err(internal_err)?;
    conn.query_row(
        &format!("SELECT {SELECT_COLS} FROM deliveries WHERE id = ?1"),
        params![id],
        row_to_delivery_row,
    )
    .optional()
    .map_err(internal_err)?
    .ok_or_else(|| api_error(StatusCode::NOT_FOUND, "not_found", "delivery not found"))
}

fn try_withdraw_tx(state: &AppState, id: i64) -> Result<Option<Delivery>, Response> {
    let now = now_ms();
    let mut conn = state.store.conn.lock().map_err(internal_err)?;
    let tx = conn.transaction().map_err(internal_err)?;
    let changed = tx
        .execute(
            "UPDATE deliveries SET state = 'withdrawn', settled_at = ?1 WHERE id = ?2 AND state = 'pending'",
            params![now, id],
        )
        .map_err(internal_err)?;
    if changed != 1 {
        return Ok(None);
    }
    let row = tx
        .query_row(
            &format!("SELECT {SELECT_COLS} FROM deliveries WHERE id = ?1"),
            params![id],
            row_to_delivery_row,
        )
        .map_err(internal_err)?;
    let event = insert_event_tx(
        &tx,
        state.store.cfg,
        EventType::DeliveryUpdated,
        Some(row.delivery.tower_id.clone()),
        now,
        ServerEventData::DeliveryUpdated(DeliveryUpdatedData {
            delivery_id: id,
            state: DeliveryState::Withdrawn,
            ack_mode: None,
        }),
    )
    .map_err(|e| internal_err(format!("{e:?}")))?;
    tx.commit().map_err(internal_err)?;
    let _ = state.events_tx.send(event);
    Ok(Some(row.delivery))
}

pub async fn create_delivery_op(
    state: &AppState,
    sender_token_id: Option<&str>,
    req: CreateDeliveryRequest,
    wait: bool,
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
    let nonce = random_hex(6).map_err(internal_err)?;
    let payload_json = serde_json::to_string(&req.payload).map_err(internal_err)?;

    // Subscribe before committing so fast claim/ack events are never missed.
    let rx = wait.then(|| state.events_tx.subscribe());

    let delivery = {
        let mut conn = state.store.conn.lock().map_err(internal_err)?;
        let tx = conn.transaction().map_err(internal_err)?;
        tx.execute(
            "INSERT INTO deliveries (tower_id, terminal_key, kind, sender, sender_token_id, nonce, payload_json, state, expect_report, created_at, expires_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending', ?8, ?9, ?10)",
            params![
                tower_id,
                terminal_key,
                kind_to_str(req.kind),
                sender,
                sender_token_id,
                nonce,
                payload_json,
                i64::from(expect_report),
                now,
                expires_at
            ],
        )
        .map_err(internal_err)?;
        let id = tx.last_insert_rowid();
        let event = insert_event_tx(
            &tx,
            state.store.cfg,
            EventType::DeliveryCreated,
            Some(tower_id.clone()),
            now,
            ServerEventData::DeliveryCreated(DeliveryCreatedData {
                delivery_id: id,
                terminal_key: terminal_key.clone(),
                kind: req.kind,
            }),
        )
        .map_err(|e| internal_err(format!("{e:?}")))?;
        tx.commit().map_err(internal_err)?;
        let _ = state.events_tx.send(event);
        Delivery {
            id,
            tower_id,
            terminal_key,
            kind: req.kind,
            sender,
            nonce,
            payload: req.payload,
            state: DeliveryState::Pending,
            ack_mode: None,
            expect_report,
            created_at: now,
            expires_at,
        }
    };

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
            let _ = try_withdraw_tx(self.state, self.id);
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
        let row = fetch_delivery_row(&state.store, id)?;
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
                    if let Some(withdrawn) = try_withdraw_tx(state, id)? {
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
                DeliveryKind::Assignment
                    | DeliveryKind::Direct
                    | DeliveryKind::Board
                    | DeliveryKind::PlanHold
            ) && auth.identity.tower_id.as_deref() == Some(tower_trim)
                && sender_trim == "controller"
        }
        TokenRole::Pilot => {
            let expected_sender = auth
                .identity
                .flight_id
                .as_deref()
                .or(auth.identity.terminal_key.as_deref());
            matches!(req.kind, DeliveryKind::Direct | DeliveryKind::Board)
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
    list_deliveries_inner(&state, &auth, query).unwrap_or_else(|r| r)
}

fn list_deliveries_inner(
    state: &AppState,
    auth: &AuthUser,
    query: ListDeliveriesQuery,
) -> Result<Response, Response> {
    let tk = query.terminal_key.trim();
    if tk.is_empty() {
        return Err(bad_request("terminal_key must be non-empty"));
    }
    if auth.identity.role == TokenRole::Pilot && auth.identity.terminal_key.as_deref() != Some(tk) {
        return Err(forbidden("pilots may list only their own terminal_key"));
    }
    let conn = state.store.conn.lock().map_err(internal_err)?;
    let tower_filter = match auth.identity.role {
        TokenRole::Controller | TokenRole::Pilot => auth.identity.tower_id.as_deref(),
        TokenRole::Human => None,
    };
    let state_filter = query.state.map(state_to_str);
    let now = now_ms();
    let mut stmt = conn
        .prepare(&format!(
            "SELECT {SELECT_COLS} FROM deliveries
             WHERE terminal_key = ?1
               AND (?2 IS NULL OR tower_id = ?2)
               AND (?3 IS NULL OR state = ?3)
              AND (?3 IS NOT 'pending' OR expires_at > ?4)
             ORDER BY id ASC"
        ))
        .map_err(internal_err)?;
    let deliveries = stmt
        .query_map(params![tk, tower_filter, state_filter, now], |r| {
            Ok(row_to_delivery_row(r)?.delivery)
        })
        .map_err(internal_err)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal_err)?;
    Ok((StatusCode::OK, Json(DeliveryListResponse { deliveries })).into_response())
}

pub async fn get_delivery(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Response {
    let row = match fetch_delivery_row(&state.store, id) {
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
    claim_delivery_inner(&state, &auth, id).unwrap_or_else(|r| r)
}

fn claim_delivery_inner(state: &AppState, auth: &AuthUser, id: i64) -> Result<Response, Response> {
    let row = fetch_delivery_row(&state.store, id)?;
    if auth.identity.role == TokenRole::Human
        || auth.identity.tower_id.as_deref() != Some(row.delivery.tower_id.as_str())
        || auth.identity.terminal_key.as_deref() != Some(row.delivery.terminal_key.as_str())
    {
        return Err(forbidden(
            "only the target terminal may claim this delivery",
        ));
    }
    let now = now_ms();
    let mut conn = state.store.conn.lock().map_err(internal_err)?;
    let tx = conn.transaction().map_err(internal_err)?;
    let changed = tx
        .execute(
            "UPDATE deliveries SET state = 'claimed', claimed_at = ?1
             WHERE id = ?2 AND state = 'pending' AND expires_at > ?1",
            params![now, id],
        )
        .map_err(internal_err)?;
    if changed != 1 {
        return Err(conflict(
            "delivery cannot be claimed (already claimed, settled, or expired)",
        ));
    }
    let updated = tx
        .query_row(
            &format!("SELECT {SELECT_COLS} FROM deliveries WHERE id = ?1"),
            params![id],
            row_to_delivery_row,
        )
        .map_err(internal_err)?
        .delivery;
    let event = insert_event_tx(
        &tx,
        state.store.cfg,
        EventType::DeliveryUpdated,
        Some(updated.tower_id.clone()),
        now,
        ServerEventData::DeliveryUpdated(DeliveryUpdatedData {
            delivery_id: id,
            state: DeliveryState::Claimed,
            ack_mode: None,
        }),
    )
    .map_err(|e| internal_err(format!("{e:?}")))?;
    tx.commit().map_err(internal_err)?;
    let _ = state.events_tx.send(event);
    Ok((StatusCode::OK, Json(updated)).into_response())
}

pub async fn ack_delivery(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
    payload: Result<Json<AckDeliveryRequest>, JsonRejection>,
) -> Response {
    ack_delivery_inner(&state, &auth, id, payload).unwrap_or_else(|r| r)
}

fn ack_delivery_inner(
    state: &AppState,
    auth: &AuthUser,
    id: i64,
    payload: Result<Json<AckDeliveryRequest>, JsonRejection>,
) -> Result<Response, Response> {
    let Json(req) = payload.map_err(|err| bad_request(&err.body_text()))?;
    let row = fetch_delivery_row(&state.store, id)?;
    if auth.identity.role == TokenRole::Human
        || auth.identity.tower_id.as_deref() != Some(row.delivery.tower_id.as_str())
        || auth.identity.terminal_key.as_deref() != Some(row.delivery.terminal_key.as_str())
    {
        return Err(forbidden("only the target terminal may ack this delivery"));
    }
    let next_state = match req.mode {
        AckMode::IdleStarted | AckMode::QueuedAside => DeliveryState::Delivered,
        AckMode::Failed => DeliveryState::Failed,
    };
    let now = now_ms();
    let updated = {
        let mut conn = state.store.conn.lock().map_err(internal_err)?;
        let tx = conn.transaction().map_err(internal_err)?;
        let changed = tx
            .execute(
                "UPDATE deliveries SET state = ?1, ack_mode = ?2, settled_at = ?3
                 WHERE id = ?4 AND state = 'claimed'",
                params![state_to_str(next_state), ack_to_str(req.mode), now, id],
            )
            .map_err(internal_err)?;
        if changed != 1 {
            return Err(conflict("delivery must be claimed before ack"));
        }
        let updated = tx
            .query_row(
                &format!("SELECT {SELECT_COLS} FROM deliveries WHERE id = ?1"),
                params![id],
                row_to_delivery_row,
            )
            .map_err(internal_err)?
            .delivery;
        let event = insert_event_tx(
            &tx,
            state.store.cfg,
            EventType::DeliveryUpdated,
            Some(updated.tower_id.clone()),
            now,
            ServerEventData::DeliveryUpdated(DeliveryUpdatedData {
                delivery_id: id,
                state: next_state,
                ack_mode: Some(req.mode),
            }),
        )
        .map_err(|e| internal_err(format!("{e:?}")))?;
        tx.commit().map_err(internal_err)?;
        let _ = state.events_tx.send(event);
        updated
    };
    if next_state == DeliveryState::Delivered
        && let Some(hook) = &state.on_delivery_acked
    {
        hook(&state.store, &updated);
    }
    Ok((StatusCode::OK, Json(updated)).into_response())
}

pub async fn withdraw_delivery(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<i64>,
) -> Response {
    withdraw_delivery_inner(&state, &auth, id).unwrap_or_else(|r| r)
}

fn withdraw_delivery_inner(
    state: &AppState,
    auth: &AuthUser,
    id: i64,
) -> Result<Response, Response> {
    let row = fetch_delivery_row(&state.store, id)?;
    let allowed = match auth.identity.role {
        TokenRole::Human => row.delivery.kind == DeliveryKind::WorkspaceSendNow,
        TokenRole::Controller => {
            auth.identity.tower_id.as_deref() == Some(row.delivery.tower_id.as_str())
        }
        TokenRole::Pilot => row.sender_token_id.as_deref() == Some(auth.token_id.as_str()),
    };
    if !allowed {
        return Err(forbidden("not permitted to withdraw this delivery"));
    }
    let Some(withdrawn) = try_withdraw_tx(state, id)? else {
        return Err(conflict("only pending deliveries can be withdrawn"));
    };
    Ok((StatusCode::OK, Json(withdrawn)).into_response())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::AuthIdentity;
    use crate::store::StoreConfig;
    use std::sync::Mutex;
    use tokio::sync::watch;

    #[tokio::test]
    async fn post_ack_hook_fires_once_on_delivered_modes_and_not_on_failed_or_409() {
        let dir = std::env::temp_dir().join(format!("airport-ack-hook-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("airport.db");
        let store = Arc::new(Store::open(&db_path, &dir, StoreConfig::default()).unwrap());
        let (events_tx, _) = broadcast::channel(32);
        let (shutdown_tx, _) = watch::channel(false);
        let calls = Arc::new(Mutex::new(Vec::<(i64, Option<AckMode>)>::new()));
        let calls_ref = Arc::clone(&calls);
        let state = AppState {
            store,
            events_tx,
            shutdown_tx,
            on_delivery_acked: Some(Arc::new(move |_store, d| {
                calls_ref.lock().unwrap().push((d.id, d.ack_mode));
            })),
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
            // Ack before claim -> 409, hook must not fire.
            let early =
                ack_delivery_inner(&state, &ctrl, id, Ok(Json(AckDeliveryRequest { mode })));
            assert!(early.is_err());
            assert!(claim_delivery_inner(&state, &ctrl, id).is_ok());
            assert!(
                ack_delivery_inner(&state, &ctrl, id, Ok(Json(AckDeliveryRequest { mode })))
                    .is_ok()
            );
            // Double ack -> 409, hook must not fire again.
            assert!(
                ack_delivery_inner(&state, &ctrl, id, Ok(Json(AckDeliveryRequest { mode })))
                    .is_err()
            );
        }

        let recorded = calls.lock().unwrap().clone();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(
            recorded,
            vec![
                (1, Some(AckMode::IdleStarted)),
                (2, Some(AckMode::QueuedAside))
            ]
        );
    }
}
