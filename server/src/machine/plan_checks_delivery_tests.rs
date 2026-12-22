//! Unit tests for atomic PlanCheck delivery rollback, dropped-waiter settlement,
//! preserved check start timestamps, and plain StoreError messages.

use std::fs;
use std::sync::Arc;

use airport_protocol::{DeliveryKind, PlanState, PlanText};
use serde_json::json;
use tokio::sync::{broadcast, watch};

use crate::agents::towers::contract::CreateTowerRequest;
use crate::deliveries::store::list_deliveries;
use crate::machine::plan_checks::{CheckKey, PlanCheckCoordinator};
use crate::machine::{HerdrFeed, MachineRuntime};
use crate::plans::contract::CreateFlightPlanRequest;
use crate::plans::flight_store::{create_flight_plan, update_flight_plan};
use crate::plans::rules::{end_flight_step, start_flight_step};
use crate::plans::seams::EndStepDecision;
use crate::plans::store::{PlanOwner, get_plan};
use crate::plans::test_helpers::build_step;
use crate::store::{Store, StoreConfig, now_ms};

#[test]
fn record_check_started_preserves_original_started_at_and_store_error_message_is_plain() {
    let p = start_flight_step(
        &crate::plans::test_helpers::single_build_plan(None),
        "build",
        None,
        100,
    )
    .unwrap()
    .plan;
    let EndStepDecision::StartCheck { plan: p, .. } =
        end_flight_step(&p, "build", "done".into(), vec![], 1_000).unwrap()
    else {
        panic!("expected StartCheck");
    };
    let started = crate::plans::checks::record_check_started(
        &p,
        "build",
        "t1".into(),
        "/tmp/r.json".into(),
        "pid".into(),
        "tree".into(),
        9_999,
    )
    .unwrap();
    assert_eq!(
        started.steps[0].check_state.as_ref().unwrap().started_at,
        1_000
    );
    assert_eq!(
        crate::store::StoreError::Internal("disk full".into()).message(),
        "disk full"
    );
}

#[tokio::test]
async fn delivery_insert_failure_rolls_back_plan_update_atomically() {
    let home = std::env::temp_dir().join(format!(
        "airport-plan-tx-rollback-{}-{}",
        std::process::id(),
        now_ms()
    ));
    let wt = home.join("wt");
    fs::create_dir_all(&wt).unwrap();
    let store = Arc::new(
        Store::open_for_test(&home.join("airport.db"), &home, StoreConfig::default()).unwrap(),
    );
    let (events_tx, _) = broadcast::channel(16);
    let (shutdown_tx, _) = watch::channel(false);
    let mut machine = MachineRuntime::for_tests();
    machine.server_home = home.clone();
    let coord = PlanCheckCoordinator::new(
        Arc::clone(&store),
        events_tx.clone(),
        shutdown_tx,
        HerdrFeed::new(),
        Arc::new(machine),
    );
    let wt_str = wt.to_string_lossy().into_owned();
    let tower = store
        .create_tower(
            CreateTowerRequest {
                place_key: wt_str.clone(),
                place_path: wt_str.clone(),
                repo_label: None,
                controller_terminal_key: Some("controller:tw".into()),
                workspace_id: None,
            },
            &events_tx,
        )
        .unwrap();
    let owner = PlanOwner {
        tower_id: Some(tower.id),
        flight_id: Some("bird-1".into()),
        terminal_key: Some("term-1".into()),
    };
    let created = create_flight_plan(
        &store,
        &events_tx,
        CreateFlightPlanRequest {
            flight_id: "bird-1".into(),
            base: "main".into(),
            objectives: vec![PlanText("Ship".into())],
            tickets: vec![],
            steps: vec![build_step("build", None)],
        },
        owner,
        true,
        |_| true,
    )
    .unwrap();
    update_flight_plan(
        &store,
        &events_tx,
        created.id,
        |_| Ok(()),
        |p, at| {
            let p = start_flight_step(p, "build", None, at)?.plan;
            let EndStepDecision::StartCheck { plan: p, .. } =
                end_flight_step(&p, "build", "done".into(), vec![], at + 1)?
            else {
                panic!("expected StartCheck");
            };
            Ok((Some(p), ()))
        },
    )
    .unwrap();

    store
        .with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_deliv BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT, 'forced delivery error'); END;",
            )
            .unwrap();
            Ok::<_, crate::store::StoreError>(())
        })
        .unwrap();
    let key = CheckKey::new(created.id, "build", 1, 1);
    let run_dir = key.run_dir(&home);
    fs::create_dir_all(&run_dir).unwrap();
    coord
        .apply_collected_report(
            &key,
            &wt,
            json!({ "summary": "would pass", "items": [] }),
            &run_dir,
            false,
        )
        .await;
    let after = get_plan(&store, created.id).unwrap().unwrap().plan;
    assert_eq!(after.state, PlanState::Active);
    assert_eq!(
        after.steps[0].state,
        airport_protocol::PlanStepState::Checking
    );
    let _ = fs::remove_dir_all(&home);
}

#[test]
fn dropped_waiter_leaves_plan_check_delivery_pending() {
    let home = std::env::temp_dir().join(format!(
        "airport-plan-drop-waiter-{}-{}",
        std::process::id(),
        now_ms()
    ));
    fs::create_dir_all(&home).unwrap();
    let store = Arc::new(
        Store::open_for_test(&home.join("airport.db"), &home, StoreConfig::default()).unwrap(),
    );
    let (events_tx, _) = broadcast::channel(16);
    let (shutdown_tx, _) = watch::channel(false);
    let coord = PlanCheckCoordinator::new(
        Arc::clone(&store),
        events_tx.clone(),
        shutdown_tx,
        HerdrFeed::new(),
        Arc::new(MachineRuntime::for_tests()),
    );
    let tower = store
        .create_tower(
            CreateTowerRequest {
                place_key: "/tmp/r".into(),
                place_path: "/tmp/r".into(),
                repo_label: None,
                controller_terminal_key: Some("controller:tw".into()),
                workspace_id: None,
            },
            &events_tx,
        )
        .unwrap();
    let now = now_ms();
    let deliv = crate::deliveries::store::create_delivery(
        &store,
        &events_tx,
        crate::deliveries::store::CreateDeliveryInput {
            tower_id: tower.id.clone(),
            terminal_key: "t1".into(),
            kind: DeliveryKind::PlanCheck,
            sender: "airport".into(),
            sender_token_id: None,
            payload: json!({"step_id":"build","outcome":"completed"}),
            expect_report: false,
            now,
            expires_at: now + 60_000,
        },
    )
    .unwrap();
    let key = CheckKey::new(1, "build", 1, 1);
    let rx = coord.register_waiter_for_test(&key);
    drop(rx);
    let resp = crate::machine::plan_notices::build_end_response(
        crate::plans::test_helpers::single_build_plan(None),
        "build",
        airport_protocol::EndStepOutcome::Completed,
        None,
        None,
    );
    let ev = crate::contract::ServerEvent {
        id: 1,
        event_type: crate::contract::EventType::DeliveryCreated,
        tower_id: Some(tower.id.clone()),
        at: now,
        data: crate::contract::ServerEventData::DeliveryCreated(
            crate::deliveries::DeliveryCreatedData {
                delivery_id: deliv.id,
                terminal_key: "t1".into(),
                kind: DeliveryKind::PlanCheck,
            },
        ),
    };
    coord.settle_or_broadcast_delivery(&key, resp, Some((deliv.id, ev)));
    let pending = list_deliveries(
        &store,
        "t1",
        Some(&tower.id),
        Some(airport_protocol::DeliveryState::Pending),
    )
    .unwrap();
    assert_eq!(pending.len(), 1);
    let _ = fs::remove_dir_all(&home);
}
