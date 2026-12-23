//! Unit tests for how a check is settled: its result stored atomically with its message, the events of
//! both in order, a message when the waiting call went away, and what stays of a try without Herdr.

use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, mpsc};
use std::task::{Context, Wake, Waker};
use std::thread::JoinHandle;
use std::time::Duration;

use airport_protocol::{DeliveryKind, DeliveryState, EndStepOutcome, PlanState, PlanText};
use serde_json::json;
use tokio::sync::{broadcast, watch};

use crate::agents::towers::contract::CreateTowerRequest;
use crate::contract::{EventType, ServerEvent};
use crate::deliveries::store::list_deliveries;
use crate::machine::plan_checks::{CheckKey, PlanCheckCoordinator};
use crate::machine::plan_notices::{build_end_response, plan_check_delivery, post_size_notice};
use crate::machine::test_support::{recorded_tree, unique_temp_dir};
use crate::machine::{HerdrFeed, MachineRuntime};
use crate::plans::checks::record_check_tree;
use crate::plans::contract::{CreateFlightPlanRequest, Plan};
use crate::plans::flight_store::{
    create_flight_plan, update_flight_plan, update_flight_plan_with_delivery,
};
use crate::plans::rules::{end_flight_step, start_flight_step};
use crate::plans::seams::{EndStepDecision, SizeNotice};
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
    pilot_agent_id: airport_protocol::AgentId,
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
                    folder: Some(place),
                    label: None,
                    reports_enabled: None,
                    controller_terminal_key: Some("controller:tw".into()),
                    workspace_id: None,
                    space_folder: None,
                    repo: None,
                    controller: None,
                },
                &events_tx,
            )
            .unwrap();
        let flight = crate::agents::flights::store::upsert_flight(
            &store,
            &events_tx,
            &tower.id,
            "bird-1",
            crate::agents::flights::contract::UpsertFlightRequest {
                callsign: airport_protocol::Callsign::new("bird-1"),
                title: "Test".into(),
                charter: "Test".into(),
                repo: crate::agents::flights::contract::PlaceRef {
                    key: wt.to_string_lossy().into_owned(),
                    label: "wt".into(),
                    main: wt.to_string_lossy().into_owned(),
                    folder: None,
                },
                effort: Some(airport_protocol::FlightEffort::Med),
                terminal: "term-1".into(),
                launched: 1,
                copy: crate::agents::flights::contract::WorkingCopyRecord {
                    kind: airport_protocol::WorkingCopyKind::Full,
                    path: wt.to_string_lossy().into_owned(),
                    branch: "feat/test".into(),
                    base: "main".into(),
                    subfolder: None,
                },
            },
            None,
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
                    end_flight_step(&p, "build", "done".into(), at + 1)?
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
            pilot_agent_id: flight.pilot_agent_id,
        }
    }

    fn pending_messages(&self) -> usize {
        list_deliveries(
            &self.store,
            &self.pilot_agent_id,
            None,
            Some(DeliveryState::Pending),
        )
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
            Some(&run_dir),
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
        Arc::clone(&checking.coord).sweep_leftovers(),
    );

    assert!(swept.await.is_ok());
}

/// Another writer that writes the moment an event is sent, with time to finish if nothing holds it.
struct CutIn {
    store: Arc<Store>,
    events_tx: broadcast::Sender<ServerEvent>,
    owner: PlanOwner,
    writer: Mutex<Option<JoinHandle<()>>>,
}

impl Wake for CutIn {
    fn wake(self: Arc<Self>) {
        let (done_tx, done_rx) = mpsc::channel();
        let cut_in = Arc::clone(&self);
        let writer = std::thread::spawn(move || {
            let notice = SizeNotice {
                step_id: "build".into(),
                estimate_lines: 1,
                actual_lines: 2,
            };
            post_size_notice(&cut_in.store, &cut_in.events_tx, &cut_in.owner, &notice);
            let _ = done_tx.send(());
        });
        *self.writer.lock().unwrap() = Some(writer);
        let _ = done_rx.recv_timeout(Duration::from_millis(300));
    }
}

#[test]
fn another_writers_events_never_come_between_those_of_a_result_and_its_message() {
    let checking = Checking::start("chk-order");
    let cut_in = Arc::new(CutIn {
        store: Arc::clone(&checking.store),
        events_tx: checking.events_tx.clone(),
        owner: get_plan(&checking.store, checking.plan.id)
            .unwrap()
            .unwrap()
            .owner,
        writer: Mutex::new(None),
    });
    let mut events = checking.events_tx.subscribe();
    let mut stream = checking.events_tx.subscribe();
    let mut next = Box::pin(stream.recv());
    let waker = Waker::from(Arc::clone(&cut_in));
    assert!(
        next.as_mut()
            .poll(&mut Context::from_waker(&waker))
            .is_pending()
    );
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

    let writer = cut_in.writer.lock().unwrap().take();
    writer.expect("woken by the plan's event").join().unwrap();
    let seen: Vec<ServerEvent> = std::iter::from_fn(|| events.try_recv().ok()).collect();
    assert_eq!(
        [seen[0].event_type, seen[1].event_type],
        [EventType::PlanUpdated, EventType::DeliveryCreated]
    );
    assert!(seen.len() > 2, "the other writer wrote nothing");
    assert!(seen.windows(2).all(|pair| pair[0].id < pair[1].id));
}

#[tokio::test]
async fn a_checker_that_may_still_run_keeps_its_folder_when_the_plan_is_held_without_herdr() {
    let checking = Checking::start("chk-no-herdr");
    let run_dir = checking.key.run_dir(&checking.home);
    fs::create_dir_all(run_dir.join("check-abc")).unwrap();

    checking
        .coord
        .settle_without_herdr(&checking.key, &run_dir, false, false)
        .await;

    let plan = get_plan(&checking.store, checking.plan.id)
        .unwrap()
        .unwrap()
        .plan;
    assert_eq!(plan.state, PlanState::Held);
    // Under another name: a later run of the same try must not find it.
    assert!(!run_dir.exists());
    let kept: Vec<PathBuf> = fs::read_dir(checking.home.join("plan-checks"))
        .unwrap()
        .map(|entry| entry.unwrap().path().join("check-abc"))
        .collect();
    assert_eq!(kept.len(), 1);
    assert!(kept[0].is_dir());
}
