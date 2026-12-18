use crate::contract::{
    CreateTowerRequest, EventType, HealthResponse, ResyncData, ResyncReason, ServerEvent,
    ServerEventData, TowerListResponse, api_error,
};
use crate::store::{Store, StoreError, now_ms};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::{
        IntoResponse, Response,
        sse::{Event, KeepAlive, Sse},
    },
    routing::get,
};
use futures_util::stream;
use serde::Deserialize;
use std::collections::HashSet;
use std::convert::Infallible;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{broadcast, mpsc, watch};

#[derive(Clone)]
pub struct AppState {
    pub store: Arc<Store>,
    pub events_tx: broadcast::Sender<ServerEvent>,
    pub shutdown_tx: watch::Sender<bool>,
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/api/v1/health", get(health))
        .route("/api/v1/towers", get(list_towers).post(create_tower))
        .route("/api/v1/towers/{tower_id}", get(get_tower))
        .route("/api/v1/events", get(stream_events))
        .merge(crate::openapi::stub_routes())
        .with_state(state)
}

fn map_err(err: StoreError) -> Response {
    match err {
        StoreError::BadRequest(m) => api_error(StatusCode::BAD_REQUEST, "bad_request", m),
        StoreError::Conflict(m) => api_error(StatusCode::CONFLICT, "conflict", m),
        StoreError::Internal(m) => {
            api_error(StatusCode::INTERNAL_SERVER_ERROR, "internal_error", m)
        }
    }
}

async fn health() -> Json<HealthResponse> {
    Json(HealthResponse {
        status: "ok".into(),
    })
}

async fn list_towers(State(state): State<AppState>) -> Response {
    match state.store.list_towers() {
        Ok(towers) => (StatusCode::OK, Json(TowerListResponse { towers })).into_response(),
        Err(e) => map_err(e),
    }
}

async fn create_tower(
    State(state): State<AppState>,
    Json(req): Json<CreateTowerRequest>,
) -> Response {
    match state.store.create_tower(req, &state.events_tx) {
        Ok(tower) => (StatusCode::CREATED, Json(tower)).into_response(),
        Err(e) => map_err(e),
    }
}

async fn get_tower(State(state): State<AppState>, Path(tower_id): Path<String>) -> Response {
    match state.store.get_tower(&tower_id) {
        Ok(Some(tower)) => (StatusCode::OK, Json(tower)).into_response(),
        Ok(None) => api_error(
            StatusCode::NOT_FOUND,
            "not_found",
            format!("tower '{tower_id}' not found"),
        ),
        Err(e) => map_err(e),
    }
}

#[derive(Deserialize)]
struct EventsQuery {
    tower_id: Option<String>,
    scope: Option<String>,
}

fn matches_filter(
    ev: &ServerEvent,
    tower_id: Option<&str>,
    scope: Option<&HashSet<String>>,
) -> bool {
    if ev.event_type == EventType::Resync {
        return true;
    }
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

fn sse_frame(ev: &ServerEvent) -> Event {
    let data = serde_json::to_string(ev).unwrap_or_default();
    Event::default()
        .id(ev.id.to_string())
        .event(ev.event_type.as_str())
        .data(data)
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

async fn stream_events(
    State(state): State<AppState>,
    Query(query): Query<EventsQuery>,
    headers: HeaderMap,
) -> Response {
    // Subscribe BEFORE reading replay rows so no event committed between replay and live is missed.
    let mut rx = state.events_tx.subscribe();
    let mut shutdown_rx = state.shutdown_tx.subscribe();
    let last_id = headers.get("last-event-id").and_then(|v| v.to_str().ok());
    let plan = match state.store.read_replay(last_id) {
        Ok(plan) => plan,
        Err(e) => return map_err(e),
    };
    let scope: Option<HashSet<String>> = query.scope.map(|s| {
        s.split(',')
            .map(|p| p.trim().to_string())
            .filter(|p| !p.is_empty())
            .collect()
    });
    let tower_id = query.tower_id;
    let store = Arc::clone(&state.store);
    let (tx, mpsc_rx) = mpsc::channel::<Result<Event, Infallible>>(64);

    tokio::spawn(async move {
        let mut last_sent_id = plan.latest_id;
        if let Some(reason) = plan.resync {
            if tx
                .send(Ok(sse_frame(&resync_event(reason, plan.latest_id))))
                .await
                .is_err()
            {
                return;
            }
        } else {
            for ev in plan.rows {
                last_sent_id = last_sent_id.max(ev.id);
                if matches_filter(&ev, tower_id.as_deref(), scope.as_ref())
                    && tx.send(Ok(sse_frame(&ev))).await.is_err()
                {
                    return;
                }
            }
        }

        loop {
            if *shutdown_rx.borrow() {
                break;
            }
            tokio::select! {
                _ = shutdown_rx.changed() => break,
                _ = tx.closed() => break,
                msg = rx.recv() => match msg {
                    Ok(ev) => {
                        if ev.id <= last_sent_id {
                            continue;
                        }
                        last_sent_id = ev.id;
                        if matches_filter(&ev, tower_id.as_deref(), scope.as_ref())
                            && tx.send(Ok(sse_frame(&ev))).await.is_err()
                        {
                            break;
                        }
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        let latest = store.latest_event_id().unwrap_or(last_sent_id);
                        last_sent_id = latest;
                        if tx.send(Ok(sse_frame(&resync_event(ResyncReason::Lagged, latest)))).await.is_err() {
                            break;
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
    resp
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::StoreConfig;
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    #[tokio::test]
    async fn lagged_sse_subscriber_receives_resync_with_reason_lagged() {
        let dir = std::env::temp_dir().join(format!("airport-lag-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("airport.db");
        let _ = std::fs::remove_file(&db_path);
        let store = Arc::new(Store::open(&db_path, StoreConfig::default()).unwrap());
        let (events_tx, _) = broadcast::channel(1);
        let (shutdown_tx, _) = watch::channel(false);
        let app = build_router(AppState {
            store: Arc::clone(&store),
            events_tx: events_tx.clone(),
            shutdown_tx: shutdown_tx.clone(),
        });

        let req = Request::builder()
            .uri("/api/v1/events")
            .body(Body::empty())
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // Overrun broadcast(1) before the spawned task polls rx.recv() to force RecvError::Lagged.
        for i in 1..=5 {
            store
                .create_tower(
                    CreateTowerRequest {
                        id: format!("t-{i}"),
                        place_key: "repo".into(),
                        place_path: "/tmp/repo".into(),
                        repo_label: None,
                        controller_terminal_key: None,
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
}
