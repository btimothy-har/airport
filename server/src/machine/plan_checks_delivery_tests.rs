//! Unit tests for how a check's result is stored: atomically with its message, with the events of both
//! in order, and as a message when the waiting call went away.

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use airport_protocol::{DeliveryKind, DeliveryState, EndStepOutcome, PlanState, PlanText};
use serde_json::json;
use tokio::sync::{broadcast, watch};

use crate::agents::towers::contract::CreateTowerRequest;
use crate::contract::{EventType, ServerEvent};
use crate::deliveries::store::list_deliveries;
use crate::machine::plan_checks::{CheckKey, PlanCheckCoordinator};
use crate::machine::plan_notices::{build_end_response, plan_check_delivery};
use crate::machine::test_support::{recorded_tree, unique_temp_dir};
use crate::machine::{HerdrFeed, MachineRuntime};
use crate::plans::checks::record_check_tree;
use crate::plans::contract::{CreateFlightPlanRequest, Plan};
use crate::plans::flight_store::{
    create_flight_plan, update_flight_plan, update_flight_plan_with_delivery,
};
use crate::plans::rules::{end_flight_step, start_flight_step};
use crate::plans::seams::EndStepDecision;
use crate::plans::store::{PlanOwner, get_plan};
use crate::plans::test_helpers::build_step;
use crate::store::{Store, StoreConfig};

/// A plan of one build whose first check is under way, with nobody waiting for it.
struct Checking {
    home: PathBuf,
    wt: PathBuf,
    store: Arc<Store>,
    events_tx: broadcast::Sender<ServerEvent>,
    shutdown_tx: watch::Sender<bool>,
    coord: Arc<PlanCheckCoordinator>,
    plan: Plan,
    key: CheckKey,
}

impl Checking {
    fn start(name: &str) -> Self {
        let home = unique_temp_dir(name);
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
            shutdown_tx.clone(),
            HerdrFeed::new(),
            Arc::new(machine),
        );
        let place = wt.to_string_lossy().into_owned();
        let tower = store
            .create_tower(
                CreateTowerRequest {
                    place_key: place.clone(),
                    place_path: place,
                    repo_label: None,
                    controller_terminal_key: Some("controller:tw".into()),
                    workspace_id: None,
                },
                &events_tx,
            )
            .unwrap();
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
            PlanOwner {
                tower_id: Some(tower.id),
                flight_id: Some("bird-1".into()),
                terminal_key: Some("term-1".into()),
            },
            true,
            |_| true,
        )
        .unwrap();
        let (plan, ()) = update_flight_plan(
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
                let p = record_check_tree(&p, "build", String::new(), recorded_tree(&wt))?;
                Ok((Some(p), ()))
            },
        )
        .unwrap();
        Self {
            key: CheckKey::new(plan.id, "build", 1, 1),
            home,
            wt,
            store,
            events_tx,
            shutdown_tx,
            coord,
            plan,
        }
    }

    fn pending_messages(&self) -> usize {
        list_deliveries(&self.store, "term-1", None, Some(DeliveryState::Pending))
            .unwrap()
            .into_iter()
            .filter(|d| d.kind == DeliveryKind::PlanCheck)
            .count()
    }
}

impl Drop for Checking {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.home);
    }
}

#[tokio::test]
async fn a_result_whose_message_cannot_be_stored_leaves_the_plan_as_it_was() {
    let checking = Checking::start("chk-rollback");
    checking
        .store
        .with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_deliv BEFORE INSERT ON deliveries BEGIN SELECT RAISE(ABORT, 'forced delivery error'); END;",
            )
            .unwrap();
            Ok::<_, crate::store::StoreError>(())
        })
        .unwrap();
    let run_dir = checking.key.run_dir(&checking.home);
    fs::create_dir_all(&run_dir).unwrap();

    checking
        .coord
        .apply_collected_report(
            &checking.key,
            &checking.wt,
            json!({ "summary": "would pass", "items": [] }),
            &run_dir,
            false,
        )
        .await;

    let after = get_plan(&checking.store, checking.plan.id)
        .unwrap()
        .unwrap()
        .plan;
    assert_eq!(after.state, PlanState::Active);
    assert_eq!(
        after.steps[0].state,
        airport_protocol::PlanStepState::Checking
    );
}

#[test]
fn a_call_that_goes_away_before_the_hand_over_gets_the_result_as_one_message() {
    let checking = Checking::start("chk-gone");
    let rx = checking.coord.register_waiter(&checking.key);
    assert!(checking.coord.has_waiter(&checking.key));
    drop(rx);
    let resp = build_end_response(
        checking.plan.clone(),
        "build",
        EndStepOutcome::Completed,
        None,
        None,
    );

    let mut events = checking.events_tx.subscribe();

    checking.coord.hand_over(&checking.key, resp, false);

    assert_eq!(checking.pending_messages(), 1);
    // The plan did not change, so the message's is the only event.
    assert_eq!(
        events.try_recv().unwrap().event_type,
        EventType::DeliveryCreated
    );
}

#[tokio::test]
async fn a_result_handed_over_as_the_server_stops_is_still_returned_to_the_waiting_call() {
    let checking = Checking::start("chk-stop");
    let rx = checking.coord.register_waiter(&checking.key);
    let resp = build_end_response(
        checking.plan.clone(),
        "build",
        EndStepOutcome::Completed,
        None,
        None,
    );
    checking.coord.hand_over(&checking.key, resp, false);
    checking.shutdown_tx.send_replace(true);

    let returned = checking.coord.await_waiter(rx).await.unwrap();

    assert_eq!(returned.outcome, EndStepOutcome::Completed);
}

#[tokio::test]
async fn a_clean_up_that_waits_for_herdr_does_not_outlast_the_server() {
    let checking = Checking::start("chk-sweep-stop");
    checking.shutdown_tx.send_replace(true);

    let swept = tokio::time::timeout(
        Duration::from_secs(2),
        Arc::clone(&checking.coord).sweep_closed_plans(),
    );

    assert!(swept.await.is_ok());
}

#[test]
fn the_events_of_a_result_and_its_message_are_sent_in_order_when_the_result_is_stored() {
    let checking = Checking::start("chk-order");
    let mut events = checking.events_tx.subscribe();
    let resp = build_end_response(
        checking.plan.clone(),
        "build",
        EndStepOutcome::Completed,
        None,
        None,
    );

    update_flight_plan_with_delivery(
        &checking.store,
        &checking.events_tx,
        checking.plan.id,
        |_| Ok(()),
        |p, _| {
            let message = plan_check_delivery("build", &resp);
            Ok((Some(p.clone()), (), Some(message)))
        },
    )
    .unwrap();

    let plan = events.try_recv().unwrap();
    let message = events.try_recv().unwrap();
    assert_eq!(
        (plan.event_type, message.event_type),
        (EventType::PlanUpdated, EventType::DeliveryCreated)
    );
    assert_eq!(message.id, plan.id + 1);
}
