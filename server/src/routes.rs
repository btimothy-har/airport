use crate::agents;
use crate::auth::{self, AuthUser, TokenRole};
use crate::checkpoints;
use crate::connections::ConnectionRegistry;
use crate::contract::{
    EventType, HealthResponse, ResyncData, ResyncReason, ServerEvent, ServerEventData, api_error,
};
use crate::deliveries::{self, AckHook};
use crate::extract::ApiQuery;
use crate::log::{CallerSlot, RequestLog, ServerErrorReason, SseLogged};
use crate::machine;
use crate::places;
use crate::plans;
use crate::restart::InFlightTracker;
use crate::scratchpad;
use crate::store::{Store, StoreError, now_ms};
use crate::tickets;
use crate::workspace;
use airport_protocol::ConnectionListResponse;
use axum::{
    Json, Router,
    extract::{Path, Request, State},
    http::{HeaderMap, StatusCode},
    middleware::{self, Next},
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::{delete, get, post},
};
use futures_util::stream;
use serde::Deserialize;
use std::collections::HashSet;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::{broadcast, mpsc, watch};

#[derive(Clone)]
pub struct AppState {
    pub store: Arc<Store>,
    pub events_tx: broadcast::Sender<ServerEvent>,
    pub shutdown_tx: watch::Sender<bool>,
    pub on_delivery_acked: Option<AckHook>,
    pub request_log: RequestLog,
    pub in_flight: InFlightTracker,
    pub connections: Arc<ConnectionRegistry>,
    pub inbox_notifier: Arc<crate::agents::towers::InboxNotifier>,
    pub clock: crate::agents::towers::store::ClockConfig,
    pub herdr: Arc<crate::machine::HerdrFeed>,
    pub machine: Arc<crate::machine::MachineRuntime>,
    pub plan_checks: Arc<crate::machine::plan_checks::PlanCheckCoordinator>,
    pub checkout_watcher: crate::machine::CheckoutWatcher,
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.trim();
    if let Some(rest) = h.strip_prefix('[') {
        return rest
            .split_once(']')
            .is_some_and(|(ip, tail)| ip == "::1" && (tail.is_empty() || tail.starts_with(':')));
    }
    let name = h.split(':').next().unwrap_or("");
    name.eq_ignore_ascii_case("localhost") || name == "127.0.0.1"
}

async fn check_host(req: Request, next: Next) -> Response {
    if let Some(host) = req.headers().get("host") {
        let ok = host.to_str().is_ok_and(is_loopback_host);
        if !ok {
            return api_error(
                StatusCode::FORBIDDEN,
                "forbidden",
                "non-loopback Host header refused",
            );
        }
    }
    next.run(req).await
}
async fn log_requests(State(state): State<AppState>, mut req: Request, next: Next) -> Response {
    let method = req.method().as_str().to_string();
    let path = req.uri().path().to_string();
    let caller_slot = CallerSlot::default();
    req.extensions_mut().insert(caller_slot.clone());
    let started = Instant::now();

    let resp = next.run(req).await;

    if resp.extensions().get::<SseLogged>().is_none() {
        let status = resp.status();
        let reason = resp.extensions().get::<ServerErrorReason>().map(|r| r.0);
        state.request_log.log_request(
            &method,
            &path,
            status.as_u16(),
            started.elapsed().as_millis(),
            caller_slot.0.get(),
            reason,
        );
    }
    resp
}

// Guard drops when the handler returns its response head; accurate because /api/v1/events is the
// only long-lived streamed body and is registered outside this layer in build_router.
async fn track_in_flight(
    State(tracker): State<InFlightTracker>,
    req: Request,
    next: Next,
) -> Response {
    let path = req.uri().path();
    if path.starts_with("/api/v1/plans/") && path.ends_with("/end") {
        return next.run(req).await;
    }
    let _guard = tracker.track();
    next.run(req).await
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/health", get(health))
        .route("/auth", get(auth::auth_cookie))
        .route("/api/v1/auth/me", get(auth::auth_me))
        .route("/api/v1/auth/logout", post(auth::auth_logout))
        .route(
            "/api/v1/tokens",
            get(auth::list_tokens).post(auth::mint_token),
        )
        .route("/api/v1/tokens/{token_id}", delete(auth::revoke_token))
        .route(
            "/api/v1/deliveries",
            get(deliveries::list_deliveries).post(deliveries::create_delivery),
        )
        .route(
            "/api/v1/deliveries/{delivery_id}",
            get(deliveries::get_delivery),
        )
        .route(
            "/api/v1/deliveries/{delivery_id}/claim",
            post(deliveries::claim_delivery),
        )
        .route(
            "/api/v1/deliveries/{delivery_id}/ack",
            post(deliveries::ack_delivery),
        )
        .route(
            "/api/v1/deliveries/{delivery_id}/withdraw",
            post(deliveries::withdraw_delivery),
        )
        .merge(agents::towers::routes::routes())
        .merge(agents::flights::routes::routes())
        .merge(agents::identities::routes::routes())
        .merge(agents::sessions::routes::routes())
        .merge(tickets::routes::routes())
        .merge(scratchpad::routes::routes())
        .merge(checkpoints::routes::routes())
        .merge(plans::routes::routes())
        .merge(places::routes::routes())
        .merge(workspace::routes::router())
        .merge(machine::routes::routes())
        .route(
            "/api/v1/towers/{tower_id}/connections",
            get(list_connections),
        )
        .layer(middleware::from_fn_with_state(
            state.in_flight.clone(),
            track_in_flight,
        ))
        .route("/api/v1/events", get(stream_events))
        .layer(middleware::from_fn(check_host))
        .layer(middleware::from_fn_with_state(state.clone(), log_requests))
        .with_state(state)
}

pub(crate) fn map_err(err: StoreError) -> Response {
    match err {
        StoreError::BadRequest(m) => api_error(StatusCode::BAD_REQUEST, "bad_request", m),
        StoreError::Forbidden(m) => api_error(StatusCode::FORBIDDEN, "forbidden", m),
        StoreError::NotFound(m) => api_error(StatusCode::NOT_FOUND, "not_found", m),
        StoreError::Conflict(m) => api_error(StatusCode::CONFLICT, "conflict", m),
        StoreError::Internal(m) => {
            api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", m)
        }
    }
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok".into(),
        commit: env!("AIRPORT_SERVER_COMMIT").into(),
        api_version: crate::contract::API_VERSION,
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EventsQuery {
    tower_id: Option<String>,
    scope: Option<String>,
    run_id: Option<String>,
}

async fn list_connections(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(tower_id): Path<String>,
) -> Response {
    if let Err(resp) = agents::require_tower_access(&auth, &tower_id, false) {
        return resp;
    }
    if let Err(e) = state
        .store
        .with_conn(|c| agents::towers::store::require_tower(c, &tower_id))
    {
        return map_err(e);
    }
    let connections = state.connections.list_for_tower(&tower_id);
    (StatusCode::OK, Json(ConnectionListResponse { connections })).into_response()
}
fn matches_filter(
    ev: &ServerEvent,
    tower_id: Option<&str>,
    scope: Option<&HashSet<String>>,
) -> bool {
    // Resync frames bypass matches_filter and are emitted directly.
    if let Some(tid) = tower_id
        && ev.tower_id.as_deref() != Some(tid)
    {
        return false;
    }
    if let Some(allowed) = scope
        && !allowed.contains(ev.event_type.as_str())
    {
        return false;
    }
    true
}

fn matches_event_for_caller(
    store: &Store,
    ev: &ServerEvent,
    id: &crate::auth::AuthIdentity,
    caller_agent_id: Option<&airport_protocol::AgentId>,
    own_place: Option<&str>,
    tower_id: Option<&str>,
    scope: Option<&HashSet<String>>,
) -> bool {
    let visible = auth::event_visible_to(ev, id, caller_agent_id)
        || (own_place.is_some()
            && crate::tickets::ticket_place_for_event(store, ev)
                .ok()
                .flatten()
                .as_deref()
                == own_place);
    if !visible {
        return false;
    }
    let effective_tower = if id.role == TokenRole::Human {
        tower_id
    } else {
        None
    };
    matches_filter(ev, effective_tower, scope)
}

fn sse_frame(ev: &ServerEvent) -> Event {
    let data = serde_json::to_string(ev).unwrap_or_default();
    let frame = Event::default().event(ev.event_type.as_str()).data(data);
    if ev.id > 0 {
        frame.id(ev.id.to_string())
    } else {
        frame
    }
}

fn resync_event(reason: ResyncReason, latest_id: i64) -> ServerEvent {
    ServerEvent {
        id: latest_id,
        event_type: EventType::Resync,
        tower_id: None,
        at: now_ms(),
        data: ServerEventData::Resync(ResyncData { reason, latest_id }),
    }
}

struct SseCloseGuard {
    log: RequestLog,
    identity: crate::auth::AuthIdentity,
    started: Instant,
}

impl Drop for SseCloseGuard {
    fn drop(&mut self) {
        self.log.log_sse_close(
            "/api/v1/events",
            self.started.elapsed().as_millis(),
            Some(&self.identity),
        );
    }
}

async fn stream_events(
    State(state): State<AppState>,
    auth: AuthUser,
    method: axum::http::Method,
    ApiQuery(query): ApiQuery<EventsQuery>,
    headers: HeaderMap,
) -> Response {
    let started = Instant::now();
    if auth.identity.role != TokenRole::Human
        && let Some(tid) = &query.tower_id
        && Some(tid.as_str()) != auth.identity.tower_id.as_deref()
    {
        return api_error(
            StatusCode::FORBIDDEN,
            "forbidden",
            "cannot subscribe to another tower's events",
        );
    }
    let (display_session_key, bound_agent) = match auth.identity.role {
        TokenRole::Human => {
            if query.run_id.is_some() {
                return api_error(
                    StatusCode::BAD_REQUEST,
                    "bad_request",
                    "human connections cannot bind a run_id",
                );
            }
            (None, None)
        }
        TokenRole::Pilot => {
            let display = match (
                auth.identity.tower_id.as_deref(),
                auth.identity.callsign(),
                auth.identity.terminal_key.as_deref(),
            ) {
                (Some(t), Some(f), Some(k)) => Some(format!("{t}/{f}@{k}")),
                _ => None,
            };
            (display, auth.identity.agent_id.clone())
        }
        TokenRole::Controller => (
            auth.identity.terminal_key.clone(),
            auth.identity.agent_id.clone(),
        ),
    };
    let req_run_id = match agents::sessions::store::validate_run_id(query.run_id) {
        Ok(v) => v,
        Err(e) => return map_err(e),
    };
    // Register BEFORE verifying token active and session run state in SQLite so a concurrent
    // revoke or end either closes this registered stream or is observed here.
    let (conn_guard, mut close_rx) = state.connections.register(
        &auth.token_id,
        &auth.identity,
        display_session_key,
        req_run_id.clone(),
    );
    match auth::store::token_is_active(&state.store, &auth.token_id) {
        Ok(true) => {}
        Ok(false) => {
            return api_error(
                StatusCode::UNAUTHORIZED,
                "unauthorized",
                "token has been revoked",
            );
        }
        Err(e) => {
            return map_err(e);
        }
    }
    if let Some(agent_id) = &bound_agent {
        match agents::sessions::store::check_sse_session_run(
            &state.store,
            agent_id,
            req_run_id.as_deref(),
        ) {
            Ok(Some(run_id)) => conn_guard.set_run_id(run_id),
            Ok(None) => {}
            Err(e) => return map_err(e),
        }
    }
    // Subscribe BEFORE reading replay rows so no event committed between replay and live is missed.
    let mut rx = state.events_tx.subscribe();
    let mut shutdown_rx = state.shutdown_tx.subscribe();
    let last_id = headers
        .get("last-event-id")
        .map(|v| v.to_str().unwrap_or(""));
    let plan = match state.store.read_replay(last_id) {
        Ok(plan) => plan,
        Err(e) => {
            return map_err(e);
        }
    };
    let scope: Option<HashSet<String>> = query.scope.and_then(|s| {
        let set: HashSet<String> = s
            .split(',')
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect();
        (!set.is_empty()).then_some(set)
    });
    let tower_id = query.tower_id;
    let caller_agent_id = (auth.identity.role == TokenRole::Pilot)
        .then(|| auth.identity.agent_id.clone())
        .flatten();
    let identity = auth.identity;
    let own_place = if identity.role == TokenRole::Controller {
        identity.tower_id.as_deref().and_then(|tid| {
            state
                .store
                .with_conn(|c| crate::tickets::tower_place(c, tid))
                .ok()
                .flatten()
        })
    } else {
        None
    };
    let store = Arc::clone(&state.store);
    let (tx, mpsc_rx) = mpsc::channel::<Result<Event, Infallible>>(64);

    async fn send_or_shutdown(
        tx: &mpsc::Sender<Result<Event, Infallible>>,
        shutdown_rx: &mut watch::Receiver<bool>,
        close_rx: &mut watch::Receiver<bool>,
        frame: Event,
    ) -> bool {
        if *shutdown_rx.borrow() || *close_rx.borrow() {
            return false;
        }
        tokio::select! {
            _ = shutdown_rx.changed() => false,
            _ = close_rx.changed() => false,
            res = tx.send(Ok(frame)) => res.is_ok(),
        }
    }

    state.request_log.log_sse_open(
        method.as_str(),
        "/api/v1/events",
        StatusCode::OK.as_u16(),
        started.elapsed().as_millis(),
        Some(&identity),
    );
    let close_guard = SseCloseGuard {
        log: state.request_log.clone(),
        identity: identity.clone(),
        started,
    };
    let clock = state.clock;
    let herdr = Arc::clone(&state.herdr);
    let checkout_watcher = state.checkout_watcher.clone();

    tokio::spawn(async move {
        let _close_guard = close_guard;
        let _conn_guard = conn_guard;
        if identity.role == TokenRole::Controller {
            checkout_watcher.wake();
        }
        let mut last_sent_id = plan.latest_id;
        let mut last_checkout_seq: u64 = 0;
        let matches = |ev: &ServerEvent| {
            matches_event_for_caller(
                &store,
                ev,
                &identity,
                caller_agent_id.as_ref(),
                own_place.as_deref(),
                tower_id.as_deref(),
                scope.as_ref(),
            )
        };
        if let Some(reason) = plan.resync {
            if !send_or_shutdown(
                &tx,
                &mut shutdown_rx,
                &mut close_rx,
                sse_frame(&resync_event(reason, plan.latest_id)),
            )
            .await
            {
                return;
            }
        } else {
            for ev in plan.rows {
                if matches(&ev)
                    && !send_or_shutdown(&tx, &mut shutdown_rx, &mut close_rx, sse_frame(&ev)).await
                {
                    return;
                }
            }
        }
        if identity.role == TokenRole::Controller
            && let Some(ctrl_tower) = identity.tower_id.as_deref()
            && let Some(ev) =
                crate::agents::towers::notifier::InboxNotifier::initial_inbox_unread_event(
                    &store, ctrl_tower, clock, &herdr,
                )
            && matches(&ev)
            && !send_or_shutdown(&tx, &mut shutdown_rx, &mut close_rx, sse_frame(&ev)).await
        {
            return;
        }
        if identity.role == TokenRole::Controller
            && let Some(ctrl_tower) = identity.tower_id.as_deref()
            && let Some(ev) = checkout_watcher.initial_event(ctrl_tower)
            && matches(&ev)
        {
            if let ServerEventData::ControllerCheckoutUpdated(d) = &ev.data {
                last_checkout_seq = last_checkout_seq.max(d.seq);
            }
            if !send_or_shutdown(&tx, &mut shutdown_rx, &mut close_rx, sse_frame(&ev)).await {
                return;
            }
        }

        loop {
            if *shutdown_rx.borrow() || *close_rx.borrow() {
                break;
            }
            tokio::select! {
                _ = shutdown_rx.changed() => break,
                _ = close_rx.changed() => break,
                _ = tx.closed() => break,
                msg = rx.recv() => match msg {
                    Ok(ev) => {
                        if ev.id != 0 {
                            if ev.id <= last_sent_id {
                                continue;
                            }
                            last_sent_id = ev.id;
                        }
                        if !matches(&ev) {
                            continue;
                        }
                        if identity.role == TokenRole::Controller
                            && let ServerEventData::ControllerCheckoutUpdated(d) = &ev.data
                        {
                            if d.seq <= last_checkout_seq {
                                continue;
                            }
                            last_checkout_seq = d.seq;
                        }
                        if !send_or_shutdown(&tx, &mut shutdown_rx, &mut close_rx, sse_frame(&ev))
                            .await
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let latest = match store.latest_event_id() {
                            Ok(id) => id,
                            Err(e) => {
                                _close_guard.log.log_job_error(
                                    "sse_fanout",
                                    crate::log::classify_store_error(&e),
                                );
                                last_sent_id
                            }
                        };
                        last_sent_id = latest;
                        if !send_or_shutdown(&tx, &mut shutdown_rx, &mut close_rx, sse_frame(&resync_event(ResyncReason::Lagged, latest))).await {
                            break;
                        }
                        if identity.role == TokenRole::Controller
                            && let Some(ctrl_tower) = identity.tower_id.as_deref()
                            && let Some(ev) = checkout_watcher.initial_event(ctrl_tower)
                            && matches(&ev)
                        {
                            if let ServerEventData::ControllerCheckoutUpdated(d) = &ev.data {
                                last_checkout_seq = last_checkout_seq.max(d.seq);
                            }
                            if !send_or_shutdown(&tx, &mut shutdown_rx, &mut close_rx, sse_frame(&ev)).await {
                                break;
                            }
                        }
                    }
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        }
    });

    let body = stream::unfold(mpsc_rx, |mut rx| async move {
        rx.recv().await.map(|item| (item, rx))
    });
    let mut resp = Sse::new(body)
        .keep_alive(
            KeepAlive::new()
                .interval(Duration::from_secs(15))
                .text("keepalive"),
        )
        .into_response();
    resp.headers_mut().insert(
        "x-accel-buffering",
        axum::http::HeaderValue::from_static("no"),
    );
    resp.extensions_mut().insert(SseLogged);
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::towers::CreateTowerRequest;
    use crate::store::StoreConfig;
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    #[tokio::test]
    async fn health_returns_compile_time_commit() {
        let Json(body) = health().await;
        assert_eq!(body.status, "ok");
        assert_eq!(body.commit, env!("AIRPORT_SERVER_COMMIT"));
    }

    #[tokio::test]
    async fn lagged_sse_subscriber_receives_resync_with_reason_lagged() {
        let dir = std::env::temp_dir().join(format!("airport-lag-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("airport.db");
        let _ = std::fs::remove_file(&db_path);
        let store = Arc::new(Store::open_for_test(&db_path, &dir, StoreConfig::default()).unwrap());
        let token = std::fs::read_to_string(dir.join("human-token"))
            .unwrap()
            .trim()
            .to_string();
        let (events_tx, _) = broadcast::channel(1);
        let (shutdown_tx, _) = watch::channel(false);
        let app = build_router(AppState {
            store: Arc::clone(&store),
            events_tx: events_tx.clone(),
            shutdown_tx: shutdown_tx.clone(),
            on_delivery_acked: None,
            request_log: RequestLog::noop(),
            in_flight: InFlightTracker::new(),
            connections: ConnectionRegistry::new(),
            inbox_notifier: Arc::new(crate::agents::towers::InboxNotifier::new(
                Arc::clone(&store),
                events_tx.clone(),
                crate::agents::towers::store::ClockConfig::default(),
                crate::machine::HerdrFeed::new(),
            )),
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
            checkout_watcher: crate::machine::CheckoutWatcher::for_tests(
                Arc::clone(&store),
                events_tx.clone(),
            ),
        });
        let req = Request::builder()
            .uri("/api/v1/events")
            .header("authorization", format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // Overrun broadcast(1) before the spawned task polls rx.recv() to force RecvError::Lagged.
        for i in 1..=5 {
            store
                .create_tower(
                    CreateTowerRequest {
                        place_key: format!("/tmp/repo-{i}"),
                        label: None,
                        reports_enabled: None,
                        workspace_id: None,
                        space_folder: None,
                        repo: None,
                        controller: None,
                    },
                    &events_tx,
                )
                .unwrap();
        }
        tokio::task::yield_now().await;
        let _ = shutdown_tx.send(true);

        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8_lossy(&bytes);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(
            text.contains("event: resync")
                && text.contains("\"reason\":\"lagged\"")
                && text.contains("\"latest_id\":5"),
            "expected lagged resync frame in SSE output, got:\n{text}"
        );
    }

    #[tokio::test]
    async fn controller_stream_ignores_other_tower_checkout_seq() {
        let dir = crate::machine::test_support::unique_temp_dir("sse-seq");
        let store = Arc::new(
            Store::open_for_test(&dir.join("airport.db"), &dir, StoreConfig::default()).unwrap(),
        );
        let (events_tx, _) = broadcast::channel(16);
        let (shutdown_tx, _) = watch::channel(false);
        let make_tower = |place: &str| {
            store
                .create_tower(
                    CreateTowerRequest {
                        place_key: place.into(),
                        label: None,
                        reports_enabled: None,
                        workspace_id: None,
                        space_folder: None,
                        repo: None,
                        controller: None,
                    },
                    &events_tx,
                )
                .unwrap()
                .id
        };
        let tower_a = make_tower("/tmp/seq-a");
        let tower_b = make_tower("/tmp/seq-b");
        let minted = crate::auth::store::mint_token(
            &store,
            crate::auth::MintTokenRequest {
                role: crate::auth::TokenRole::Controller,
                agent_id: None,
                tower_id: Some(tower_a.clone()),
                flight_id: None,
            },
        )
        .unwrap();
        let token = std::fs::read_to_string(&minted.token_file)
            .unwrap()
            .trim()
            .to_string();
        let app = build_router(AppState {
            store: Arc::clone(&store),
            events_tx: events_tx.clone(),
            shutdown_tx: shutdown_tx.clone(),
            on_delivery_acked: None,
            request_log: RequestLog::noop(),
            in_flight: InFlightTracker::new(),
            connections: ConnectionRegistry::new(),
            inbox_notifier: Arc::new(crate::agents::towers::InboxNotifier::new(
                Arc::clone(&store),
                events_tx.clone(),
                crate::agents::towers::store::ClockConfig::default(),
                crate::machine::HerdrFeed::new(),
            )),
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
            checkout_watcher: crate::machine::CheckoutWatcher::for_tests(
                Arc::clone(&store),
                events_tx.clone(),
            ),
        });
        let req = Request::builder()
            .uri(format!("/api/v1/events?tower_id={tower_a}"))
            .header("authorization", format!("Bearer {token}"))
            .body(Body::empty())
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        let checkout_ev = |tid: &str, seq: u64| ServerEvent {
            id: 0,
            event_type: EventType::ControllerCheckoutUpdated,
            tower_id: Some(tid.into()),
            at: now_ms(),
            data: ServerEventData::ControllerCheckoutUpdated(
                crate::contract::ControllerCheckoutUpdatedData {
                    tower_id: tid.into(),
                    checkout_path: "/wt/ctrl".into(),
                    branch: Some("main".into()),
                    head: Some("a".repeat(40)),
                    target: Some("b".repeat(40)),
                    ahead: 0,
                    behind: 1,
                    error_kind: None,
                    seq,
                },
            ),
        };
        // Tower B's higher seq arrives before Tower A's lower seq.
        let _ = events_tx.send(checkout_ev(&tower_b, 6));
        let _ = events_tx.send(checkout_ev(&tower_a, 5));
        tokio::task::yield_now().await;
        let _ = shutdown_tx.send(true);

        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let text = String::from_utf8_lossy(&bytes);
        let _ = std::fs::remove_dir_all(&dir);
        assert!(
            text.contains(&tower_a) && text.contains("\"seq\":5") && !text.contains(&tower_b),
            "expected tower A seq 5 without tower B in SSE output, got:\n{text}"
        );
    }
}
