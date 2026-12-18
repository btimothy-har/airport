pub mod routes;
pub mod store;
pub mod text;

use crate::contract::{AckMode, Delivery, DeliveryKind, ServerEvent, WorkspaceAuthor};
use crate::store::{Store, StoreError};
use tokio::sync::broadcast;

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
    use crate::contract::{CreateTowerRequest, DeliveryState, EventType};
    use crate::store::StoreConfig;
    use std::sync::Arc;

    fn temp_store(
        tag: &str,
    ) -> (
        Arc<Store>,
        broadcast::Sender<ServerEvent>,
        std::path::PathBuf,
    ) {
        let dir = std::env::temp_dir().join(format!("airport-ws-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store =
            Arc::new(Store::open(&dir.join("airport.db"), &dir, StoreConfig::default()).unwrap());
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
        (store, tx, dir)
    }

    #[test]
    fn monotonic_timestamps_never_go_backwards_when_clock_steps_back() {
        let (store, tx, dir) = temp_store("clock");
        let (m1, _) = store
            .workspace_write_at(
                "t1",
                None,
                Some("Clock".into()),
                None,
                WorkspaceAuthor::Controller,
                "first".into(),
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
                "second".into(),
                false,
                false,
                1_500,
                &tx,
            )
            .unwrap();
        assert_eq!((m1.at, m2.at), (2_000, 2_000));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn send_now_plan_slices_unread_human_messages_to_8000_chars() {
        let (store, tx, dir) = temp_store("plan");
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
        let m3_text = "c".repeat(3_000);
        let (m3, plan) = store
            .workspace_write_at(
                "t1",
                Some(m1.channel_id),
                None,
                None,
                WorkspaceAuthor::Human,
                m3_text.clone(),
                false,
                true,
                300,
                &tx,
            )
            .unwrap();
        let p = plan.expect("send_now plan");
        assert_eq!(p.terminal_key, "controller:t1");
        assert_eq!(p.message_ids, vec![m2.id, m3.id]);
        assert_eq!(
            p.payload,
            serde_json::json!({
                "channel_id": m1.channel_id,
                "subject": "Topic",
                "message_ids": [m2.id, m3.id],
                "earlier_unread_count": 1,
                "messages": [
                    { "id": m2.id, "at": m2.at, "text": m2.text },
                    { "id": m3.id, "at": m3.at, "text": m3_text },
                ],
            })
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn mark_seen_from_delivery_handles_both_ack_modes_idempotently() {
        let (store, tx, dir) = temp_store("ackhook");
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
