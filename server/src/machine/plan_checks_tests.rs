//! Unit tests guarding coordinator recovery, Herdr terminal lookup, and external
//! POST /api/v1/deliveries refusal for DeliveryKind::PlanCheck.

use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;

use airport_machine::{CoreInfo, Snapshot, StreamEvent, Terminal, TerminalState};
use airport_protocol::{
    DeliveryKind, FlightEffort, FlightRecord, PlaceRef, PlanState, PlanText, WorkingCopyKind,
    WorkingCopyRecord,
};
use axum::body::Body;
use axum::http::{Request, StatusCode};
use serde_json::json;
use tokio::sync::{broadcast, watch};
use tower::ServiceExt;

use crate::agents::flights::store as flights_store;
use crate::agents::towers::contract::CreateTowerRequest;
use crate::auth::{MintTokenRequest, TokenRole, store as auth_store};
use crate::deliveries::store::list_deliveries;
use crate::machine::checker::{CHECKER_ID_KEY, CHECKER_ROLE_KEY, CHECKER_ROLE_VAL};
use crate::machine::plan_checks::{
    CheckKey, LABEL_PLAN_ATTEMPT, LABEL_PLAN_ID, LABEL_PLAN_LOOK, LABEL_PLAN_STEP,
    PlanCheckCoordinator,
};
use crate::machine::test_support::build_test_app_state;
use crate::machine::{HerdrFeed, MachineRuntime};
use crate::plans::contract::CreateFlightPlanRequest;
use crate::plans::flight_store::{create_flight_plan, update_flight_plan};
use crate::plans::rules::{end_flight_step, start_flight_step};
use crate::plans::seams::EndStepDecision;
use crate::plans::store::{PlanOwner, get_plan};
use crate::plans::test_helpers::build_step;
use crate::routes::build_router;
use crate::store::{Store, StoreConfig, now_ms};

#[tokio::test]
async fn recover_disk_result_applies_valid_report_and_enqueues_plan_check_without_herdr_terminal() {
    let home = std::env::temp_dir().join(format!(
        "airport-plan-disk-rec-{}-{}",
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
    let herdr = HerdrFeed::new();
    let mut machine = MachineRuntime::for_tests();
    machine.server_home = home.clone();
    let coord = PlanCheckCoordinator::new(
        Arc::clone(&store),
        events_tx.clone(),
        shutdown_tx,
        herdr,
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
    flights_store::upsert_flight(
        &store,
        &events_tx,
        &tower.id,
        "bird-1",
        FlightRecord {
            id: "bird-1".into(),
            title: "Test".into(),
            charter: "Test".into(),
            repo: PlaceRef {
                key: wt_str.clone(),
                label: "wt".into(),
                main: wt_str.clone(),
                folder: None,
            },
            effort: Some(FlightEffort::Med),
            terminal: "term-1".into(),
            launched: now_ms(),
            copy: WorkingCopyRecord {
                kind: WorkingCopyKind::Full,
                path: wt_str,
                branch: "feat/test".into(),
                base: "main".into(),
                subfolder: None,
            },
        },
        None,
    )
    .unwrap();

    let owner = PlanOwner {
        tower_id: Some(tower.id.clone()),
        flight_id: Some("bird-1".into()),
        terminal_key: Some("term-1".into()),
    };
    let req = CreateFlightPlanRequest {
        flight_id: "bird-1".into(),
        base: "main".into(),
        objectives: vec![PlanText("Ship".into())],
        tickets: vec![],
        steps: vec![build_step("build", None)],
    };
    let created =
        create_flight_plan(&store, &events_tx, req, owner.clone(), true, |_| true).unwrap();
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

    let key = CheckKey::new(created.id, "build", 1, 1);
    let run_dir = key.run_dir(&home);
    let check_dir = run_dir.join("check-abc");
    fs::create_dir_all(&check_dir).unwrap();
    let result_file = check_dir.join("result.json");
    fs::write(
        &result_file,
        serde_json::to_string(&json!({ "summary": "All good", "items": [] })).unwrap(),
    )
    .unwrap();

    coord
        .recover_disk_result(&key, &wt, &result_file, &run_dir)
        .await;

    let after = get_plan(&store, created.id).unwrap().unwrap().plan;
    assert_eq!(after.state, PlanState::Complete);
    assert!(!run_dir.exists(), "run_dir must be removed after commit");
    let delivs = list_deliveries(&store, "term-1", Some(&tower.id), None).unwrap();
    assert_eq!(delivs.len(), 1);
    assert_eq!(delivs[0].kind, DeliveryKind::PlanCheck);
    assert_eq!(delivs[0].payload["outcome"], "completed");

    let _ = fs::remove_dir_all(&home);
}
#[tokio::test]
async fn stale_try_one_report_is_rejected_once_try_two_is_active() {
    let home = std::env::temp_dir().join(format!(
        "airport-plan-stale-try-{}-{}",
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
            let out = crate::plans::checks::apply_check_failure(
                &p,
                "build",
                1,
                crate::plans::seams::CheckFailureKind::Crashed,
                "try 1 crashed".into(),
                at + 2,
            )?;
            Ok((Some(out.plan), ()))
        },
    )
    .unwrap();

    let stale_key = CheckKey::new(created.id, "build", 1, 1);
    let stale_dir = stale_key.run_dir(&home);
    fs::create_dir_all(&stale_dir).unwrap();
    coord
        .apply_collected_report(
            &stale_key,
            &wt,
            json!({ "summary": "stale pass", "items": [] }),
            &stale_dir,
            false,
        )
        .await;
    let after = get_plan(&store, created.id).unwrap().unwrap().plan;
    assert_eq!(after.state, PlanState::Active);
    assert_eq!(after.steps[0].check_state.as_ref().unwrap().attempt, 2);
    let _ = fs::remove_dir_all(&home);
}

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

#[test]
fn find_herdr_checker_matches_finished_terminal_so_unrecorded_checkers_are_collected_and_removed() {
    let home = std::env::temp_dir().join(format!(
        "airport-plan-herdr-find-{}-{}",
        std::process::id(),
        now_ms()
    ));
    fs::create_dir_all(&home).unwrap();
    let store = Arc::new(
        Store::open_for_test(&home.join("airport.db"), &home, StoreConfig::default()).unwrap(),
    );
    let (events_tx, _) = broadcast::channel(16);
    let (shutdown_tx, _) = watch::channel(false);
    let herdr = HerdrFeed::new();
    let mut labels = BTreeMap::new();
    labels.insert(CHECKER_ROLE_KEY.into(), CHECKER_ROLE_VAL.into());
    labels.insert(CHECKER_ID_KEY.into(), "chk-42".into());
    labels.insert(LABEL_PLAN_ID.into(), "7".into());
    labels.insert(LABEL_PLAN_STEP.into(), "build".into());
    labels.insert(LABEL_PLAN_LOOK.into(), "1".into());
    labels.insert(LABEL_PLAN_ATTEMPT.into(), "1".into());
    herdr.apply_for_test(StreamEvent::Connected(Snapshot {
        core: CoreInfo {
            id: "core-1".into(),
            name: "test".into(),
        },
        seq: 1,
        terminals: vec![Terminal {
            address: "t-finished".into(),
            name: None,
            state: TerminalState::Finished,
            labels,
            parent: None,
            foreground: None,
            status: None,
            status_present: true,
            status_ms: None,
            pid: Some(1),
            argv: vec![],
            cwd: "/w".into(),
            keep: false,
            end: None,
        }],
    }));
    let coord = PlanCheckCoordinator::new(
        store,
        events_tx,
        shutdown_tx,
        herdr,
        Arc::new(MachineRuntime::for_tests()),
    );
    assert_eq!(
        coord.find_herdr_checker(&CheckKey::new(7, "build", 1, 1)),
        Some(("t-finished".into(), "chk-42".into()))
    );
    assert_eq!(
        coord.find_herdr_checker(&CheckKey::new(7, "build", 2, 1)),
        None
    );
    assert_eq!(
        coord.find_herdr_checker(&CheckKey::new(7, "build", 1, 2)),
        None
    );
    let _ = fs::remove_dir_all(&home);
}

#[tokio::test]
async fn external_post_deliveries_refuses_plan_check_for_all_roles() {
    let home = std::env::temp_dir().join(format!(
        "airport-plan-check-auth-{}-{}",
        std::process::id(),
        now_ms()
    ));
    fs::create_dir_all(&home).unwrap();
    let state = build_test_app_state(&home, Arc::new(MachineRuntime::for_tests()), true);
    let human_token = fs::read_to_string(home.join("human-token"))
        .unwrap()
        .trim()
        .to_string();
    let tower = state
        .store
        .create_tower(
            CreateTowerRequest {
                place_key: "/tmp/repo".into(),
                place_path: "/tmp/repo".into(),
                repo_label: None,
                controller_terminal_key: Some("controller:tw".into()),
                workspace_id: None,
            },
            &state.events_tx,
        )
        .unwrap();
    let ctrl_resp = auth_store::mint_token(
        &state.store,
        MintTokenRequest {
            role: TokenRole::Controller,
            tower_id: Some(tower.id.clone()),
            flight_id: None,
            terminal_key: Some("controller:tw".into()),
        },
    )
    .unwrap();
    let ctrl_token = fs::read_to_string(&ctrl_resp.token_file)
        .unwrap()
        .trim()
        .to_string();
    let pilot_resp = auth_store::mint_token(
        &state.store,
        MintTokenRequest {
            role: TokenRole::Pilot,
            tower_id: Some(tower.id.clone()),
            flight_id: Some("bird-1".into()),
            terminal_key: Some("term-1".into()),
        },
    )
    .unwrap();
    let pilot_token = fs::read_to_string(&pilot_resp.token_file)
        .unwrap()
        .trim()
        .to_string();

    let app = build_router(state);
    for (role, token, sender) in [
        ("human", human_token, "human"),
        ("controller", ctrl_token, "controller"),
        ("pilot", pilot_token, "bird-1"),
    ] {
        let body = json!({
            "tower_id": tower.id,
            "terminal_key": "term-1",
            "kind": "plan_check",
            "sender": sender,
            "payload": {"step_id": "build"}
        });
        let req = Request::builder()
            .method("POST")
            .uri("/api/v1/deliveries")
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "role {role} must be refused plan_check"
        );
    }
    let _ = fs::remove_dir_all(&home);
}
