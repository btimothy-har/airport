use super::*;
use crate::agents::identities::store::controller_agent_id_conn;
use crate::agents::towers::contract::CreateTowerRequest;
use crate::auth::{AuthIdentity, MintTokenRequest};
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
    let tower = store
        .create_tower(
            CreateTowerRequest {
                place_key: "/tmp/repo".into(),
                label: None,
                workspace_id: None,
                reports_enabled: None,
                space_folder: None,
                repo: None,
                controller: None,
            },
            &events_tx,
        )
        .unwrap();
    let ctrl_agent = store
        .with_conn(|conn| controller_agent_id_conn(conn, &tower.id))
        .unwrap()
        .expect("ctrl agent");
    let minted = crate::auth::store::mint_token(
        &store,
        MintTokenRequest {
            role: TokenRole::Controller,
            tower_id: Some(tower.id.clone()),
            flight_id: None,
            agent_id: None,
        },
    )
    .unwrap();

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
        checkout_watcher: crate::machine::CheckoutWatcher::for_tests(
            Arc::clone(&store),
            events_tx.clone(),
        ),
    };
    let ctrl = AuthUser {
        token_id: minted.token_id,
        identity: AuthIdentity {
            role: TokenRole::Controller,
            agent_id: Some(ctrl_agent.clone()),
            tower_id: Some(tower.id.clone()),
            flight_id: None,
            flight_callsign: None,
            terminal_key: Some("controller:t1".into()),
        },
    };

    for mode in [AckMode::IdleStarted, AckMode::QueuedAside, AckMode::Failed] {
        let created = create_delivery_op(
            &state,
            CreateDeliveryRequest {
                tower_id: tower.id.clone(),
                recipient_agent_id: ctrl_agent.clone(),
                kind: DeliveryKind::WorkspaceSendNow,
                sender_kind: DeliverySenderKind::Human,
                sender_agent_id: None,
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
