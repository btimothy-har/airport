pub mod routes;
pub mod store;
pub mod text;

use crate::contract::{
    AckMode, CreateDeliveryRequest, Delivery, DeliveryKind, ServerEvent, WaitOutcome,
    WorkspaceAuthor,
};
use crate::store::{Store, StoreError};
use std::pin::Pin;
use tokio::sync::broadcast;

pub type SendNowFuture<'a> =
    Pin<Box<dyn Future<Output = Result<(i64, Option<WaitOutcome>), ()>> + Send + 'a>>;

pub trait SendNowSink: Send + Sync {
    fn send_now(&self, req: CreateDeliveryRequest) -> SendNowFuture<'_>;
}

/// Idempotent post-ack hook called by the deliveries ack path when a `WorkspaceSendNow` delivery is acked.
pub fn mark_seen_from_delivery(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    delivery: &Delivery,
) -> Result<(), StoreError> {
    if delivery.kind != DeliveryKind::WorkspaceSendNow
        || !matches!(
            delivery.ack_mode,
            Some(AckMode::IdleStarted | AckMode::QueuedAside)
        )
    {
        return Ok(());
    }
    let ids: Vec<i64> = delivery
        .payload
        .get("message_ids")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|v| v.as_i64()).collect())
        .unwrap_or_default();
    if ids.is_empty() {
        return Ok(());
    }
    store.workspace_mark_seen(
        &delivery.tower_id,
        WorkspaceAuthor::Controller,
        &ids,
        events_tx,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::contract::{
        CreateTowerRequest, DeliveryState, EventType, WriteWorkspaceMessageResponse,
    };
    use crate::routes::{AppState, build_router};
    use crate::store::StoreConfig;
    use axum::body::Body;
    use axum::http::{Method, Request, StatusCode};
    use http_body_util::BodyExt;
    use std::sync::{Arc, Mutex};
    use tokio::sync::watch;
    use tower::ServiceExt;

    struct MockSink {
        outcome: Result<(i64, Option<WaitOutcome>), ()>,
        captured: Mutex<Vec<CreateDeliveryRequest>>,
    }

    impl SendNowSink for MockSink {
        fn send_now(&self, req: CreateDeliveryRequest) -> SendNowFuture<'_> {
            self.captured.lock().unwrap().push(req);
            let res = self.outcome;
            Box::pin(async move { res })
        }
    }

    fn temp_store(
        tag: &str,
    ) -> (
        Arc<Store>,
        broadcast::Sender<ServerEvent>,
        String,
        std::path::PathBuf,
    ) {
        let dir = std::env::temp_dir().join(format!("airport-ws-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store =
            Arc::new(Store::open(&dir.join("airport.db"), &dir, StoreConfig::default()).unwrap());
        let token = std::fs::read_to_string(dir.join("human-token"))
            .unwrap()
            .trim()
            .to_string();
        let (tx, _) = broadcast::channel(64);
        store
            .create_tower(
                CreateTowerRequest {
                    id: "t1".into(),
                    place_key: "repo".into(),
                    place_path: "/tmp/repo".into(),
                    repo_label: None,
                    controller_terminal_key: Some("controller:t1".into()),
                },
                &tx,
            )
            .unwrap();
        (store, tx, token, dir)
    }

    async fn post_human(
        store: &Arc<Store>,
        tx: &broadcast::Sender<ServerEvent>,
        token: &str,
        cid: i64,
        text: String,
        sink: Arc<MockSink>,
    ) -> WriteWorkspaceMessageResponse {
        let (shutdown_tx, _) = watch::channel(false);
        let app = build_router(AppState {
            store: Arc::clone(store),
            events_tx: tx.clone(),
            shutdown_tx,
            send_now: Some(sink),
        });
        let req = Request::builder()
            .method(Method::POST)
            .uri(format!(
                "/api/v1/towers/t1/workspace/channels/{cid}/messages"
            ))
            .header("content-type", "application/json")
            .header("authorization", format!("Bearer {token}"))
            .body(Body::from(
                serde_json::json!({ "text": text, "sent_now": true }).to_string(),
            ))
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::CREATED);
        serde_json::from_slice(&resp.into_body().collect().await.unwrap().to_bytes()).unwrap()
    }

    #[test]
    fn monotonic_timestamps_never_go_backwards_when_clock_steps_back() {
        let (store, tx, _tok, dir) = temp_store("clock");
        let (m1, _) = store
            .workspace_write_at(
                "t1",
                None,
                Some("Clock".into()),
                None,
                WorkspaceAuthor::Controller,
                "a".into(),
                false,
                false,
                2_000,
                &tx,
            )
            .unwrap();
        let (m2, _) = store
            .workspace_write_at(
                "t1",
                Some(m1.channel_id),
                None,
                None,
                WorkspaceAuthor::Human,
                "b".into(),
                false,
                false,
                1_500,
                &tx,
            )
            .unwrap();
        assert_eq!((m1.at, m2.at), (2_000, 2_000));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn send_now_sink_slices_to_8000_chars_marks_seen_only_on_start_and_survives_error() {
        let (store, tx, token, dir) = temp_store("sendnow");
        let (m1, _) = store
            .workspace_write_at(
                "t1",
                None,
                Some("Topic".into()),
                None,
                WorkspaceAuthor::Human,
                "a".repeat(5_000),
                false,
                false,
                100,
                &tx,
            )
            .unwrap();
        let (m2, _) = store
            .workspace_write_at(
                "t1",
                Some(m1.channel_id),
                None,
                None,
                WorkspaceAuthor::Human,
                "b".repeat(5_000),
                false,
                false,
                200,
                &tx,
            )
            .unwrap();

        let ok_sink = Arc::new(MockSink {
            outcome: Ok((99, Some(WaitOutcome::IdleStarted))),
            captured: Mutex::new(Vec::new()),
        });
        let m3_text = "c".repeat(3_000);
        let body = post_human(
            &store,
            &tx,
            &token,
            m1.channel_id,
            m3_text.clone(),
            ok_sink.clone(),
        )
        .await;
        assert_eq!(
            (body.delivery_id, body.delivery_outcome, body.message.seen),
            (Some(99), Some(WaitOutcome::IdleStarted), true)
        );
        {
            let sent = ok_sink.captured.lock().unwrap();
            assert_eq!(sent[0].tower_id, "t1");
            assert_eq!(sent[0].terminal_key, "controller:t1");
            assert_eq!(sent[0].kind, DeliveryKind::WorkspaceSendNow);
            assert_eq!(sent[0].sender, "human");
            assert_eq!(sent[0].ttl_ms, Some(5_000));
            assert_eq!(sent[0].expect_report, Some(false));
            assert_eq!(
                sent[0].payload,
                serde_json::json!({
                    "channel_id": m1.channel_id,
                    "subject": "Topic",
                    "message_ids": [m2.id, body.message.id],
                    "earlier_unread_count": 1,
                    "messages": [
                        { "id": m2.id, "at": m2.at, "text": m2.text },
                        { "id": body.message.id, "at": body.message.at, "text": m3_text },
                    ],
                })
            );
        }
        let unread_ids: Vec<i64> = store
            .workspace_unread("t1", WorkspaceAuthor::Controller)
            .unwrap()
            .items
            .into_iter()
            .map(|i| i.id)
            .collect();
        assert_eq!(unread_ids, vec![m1.id]);

        for (outcome, exp_id, exp_out, exp_seen) in [
            (
                Ok((9, Some(WaitOutcome::QueuedAside))),
                Some(9),
                Some(WaitOutcome::QueuedAside),
                true,
            ),
            (
                Ok((7, Some(WaitOutcome::Unconfirmed))),
                Some(7),
                Some(WaitOutcome::Unconfirmed),
                false,
            ),
            (Ok((8, None)), Some(8), None, false),
            (Err(()), None, Some(WaitOutcome::Failed), false),
        ] {
            let sink = Arc::new(MockSink {
                outcome,
                captured: Mutex::new(Vec::new()),
            });
            let b = post_human(&store, &tx, &token, m1.channel_id, "probe".into(), sink).await;
            assert_eq!(
                (b.delivery_id, b.delivery_outcome, b.message.seen),
                (exp_id, exp_out, exp_seen)
            );
            let is_unread = store
                .workspace_unread("t1", WorkspaceAuthor::Controller)
                .unwrap()
                .items
                .iter()
                .any(|i| i.id == b.message.id);
            assert_eq!(is_unread, !exp_seen);
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mark_seen_from_delivery_handles_both_ack_modes_idempotently() {
        let (store, tx, _tok, dir) = temp_store("ackhook");
        let (m1, _) = store
            .workspace_write_at(
                "t1",
                None,
                Some("Ack".into()),
                None,
                WorkspaceAuthor::Human,
                "hi".into(),
                false,
                true,
                100,
                &tx,
            )
            .unwrap();
        let make = |kind, ack_mode, ids: Vec<i64>| Delivery {
            id: 1,
            tower_id: "t1".into(),
            terminal_key: "controller:t1".into(),
            kind,
            sender: "human".into(),
            nonce: "0123456789ab".into(),
            payload: serde_json::json!({ "message_ids": ids }),
            state: DeliveryState::Delivered,
            ack_mode,
            expect_report: false,
            created_at: 100,
            expires_at: 5_100,
        };
        mark_seen_from_delivery(
            &store,
            &tx,
            &make(
                DeliveryKind::Direct,
                Some(AckMode::IdleStarted),
                vec![m1.id],
            ),
        )
        .unwrap();
        mark_seen_from_delivery(
            &store,
            &tx,
            &make(
                DeliveryKind::WorkspaceSendNow,
                Some(AckMode::Failed),
                vec![m1.id],
            ),
        )
        .unwrap();
        assert_eq!(
            store
                .workspace_unread("t1", WorkspaceAuthor::Controller)
                .unwrap()
                .unread_messages,
            1
        );

        for mode in [AckMode::IdleStarted, AckMode::QueuedAside] {
            let (m, _) = store
                .workspace_write_at(
                    "t1",
                    Some(m1.channel_id),
                    None,
                    None,
                    WorkspaceAuthor::Human,
                    "ack".into(),
                    false,
                    true,
                    200,
                    &tx,
                )
                .unwrap();
            let mut rx = tx.subscribe();
            let ok = make(DeliveryKind::WorkspaceSendNow, Some(mode), vec![m.id]);
            mark_seen_from_delivery(&store, &tx, &ok).unwrap();
            assert_eq!(
                rx.try_recv().unwrap().event_type,
                EventType::WorkspaceChannelUpdated
            );
            assert_eq!(
                rx.try_recv().unwrap().event_type,
                EventType::WorkspaceUnread
            );
            mark_seen_from_delivery(&store, &tx, &ok).unwrap();
            assert!(rx.try_recv().is_err());
        }
        assert_eq!(
            store
                .workspace_unread("t1", WorkspaceAuthor::Controller)
                .unwrap()
                .unread_messages,
            1
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
