//! Unit tests guarding coordinator recovery, Herdr terminal lookup, and external
//! POST /api/v1/deliveries refusal for DeliveryKind::PlanCheck.

use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;

use airport_machine::{CoreInfo, Snapshot, StreamEvent, Terminal, TerminalState};
use airport_protocol::{
    Callsign, DeliveryKind, FlightEffort, PlaceRef, PlanState, PlanText, UpsertFlightRequest,
    WorkingCopyKind, WorkingCopyRecord,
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
use crate::machine::test_support::{build_test_app_state, recorded_tree};
use crate::machine::{HerdrFeed, MachineRuntime};
use crate::plans::checks::record_check_tree;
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
                folder: Some(wt_str.clone()),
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
    let flight = flights_store::upsert_flight(
        &store,
        &events_tx,
        &tower.id,
        "bird-1",
        UpsertFlightRequest {
            callsign: Callsign::new("bird-1"),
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
        flight_id: Some(flight.id.clone()),
        callsign: Some("bird-1".into()),
    };
    let req = CreateFlightPlanRequest {
        flight_id: flight.id.clone(),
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
                end_flight_step(&p, "build", "done".into(), at + 1)?
            else {
                panic!("expected StartCheck");
            };
            let p = record_check_tree(&p, "build", String::new(), recorded_tree(&wt))?;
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
    let delivs = list_deliveries(&store, &flight.pilot_agent_id, Some(&tower.id), None).unwrap();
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
                folder: Some(wt_str.clone()),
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
    store
        .with_conn(|c| {
            c.execute(
                "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, created_at)
                 VALUES ('fl_00000000000000b1', ?1, 'bird-1', 'T', 'C', '{}', 1)",
                rusqlite::params![&tower.id],
            )
            .map_err(crate::store::internal)?;
            c.execute(
                "INSERT INTO flight_state (flight_id, launched, copy_json, status) VALUES ('fl_00000000000000b1', 1, '{}', 'open')",
                [],
            )
            .map_err(crate::store::internal)?;
            Ok(())
        })
        .unwrap();
    let owner = PlanOwner {
        tower_id: Some(tower.id),
        flight_id: Some(airport_protocol::FlightId::new("fl_00000000000000b1")),
        callsign: Some("bird-1".into()),
    };
    let created = create_flight_plan(
        &store,
        &events_tx,
        CreateFlightPlanRequest {
            flight_id: airport_protocol::FlightId::new("fl_00000000000000b1"),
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
                end_flight_step(&p, "build", "done".into(), at + 1)?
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
            Some(&stale_dir),
            false,
        )
        .await;
    let after = get_plan(&store, created.id).unwrap().unwrap().plan;
    assert_eq!(after.state, PlanState::Active);
    assert_eq!(after.steps[0].check_state.as_ref().unwrap().attempt, 2);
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
    let mut machine = MachineRuntime::for_tests();
    machine.server_home = home.clone();
    let coord = PlanCheckCoordinator::new(store, events_tx, shutdown_tx, herdr, Arc::new(machine));
    let key = CheckKey::new(7, "build", 1, 1);
    // Labelled alike but without its folder, it is the checker of an earlier run of the same try.
    assert_eq!(coord.find_herdr_checker(&key), None);
    fs::create_dir_all(key.run_dir(&home).join("check-chk-42")).unwrap();
    assert_eq!(
        coord.find_herdr_checker(&key),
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
                folder: Some("/tmp/repo".into()),
                label: None,
                reports_enabled: None,
                workspace_id: None,
                space_folder: None,
                repo: None,
                controller: None,
            },
            &state.events_tx,
        )
        .unwrap();
    let ctrl_resp = auth_store::mint_token(
        &state.store,
        MintTokenRequest {
            role: TokenRole::Controller,
            agent_id: None,
            tower_id: Some(tower.id.clone()),
            flight_id: None,
        },
    )
    .unwrap();
    let ctrl_token = fs::read_to_string(&ctrl_resp.token_file)
        .unwrap()
        .trim()
        .to_string();
    let seeded = flights_store::upsert_flight(
        &state.store,
        &state.events_tx,
        &tower.id,
        "bird-1",
        UpsertFlightRequest {
            callsign: Callsign::new("bird-1"),
            title: "Check bird".into(),
            charter: "Work".into(),
            effort: None,
            terminal: "term-1".into(),
            launched: 1000,
            repo: PlaceRef {
                key: "/repo".into(),
                label: "repo".into(),
                main: "/repo".into(),
                folder: None,
            },
            copy: WorkingCopyRecord {
                kind: WorkingCopyKind::Full,
                path: "/repo".into(),
                branch: "wt/bird-1".into(),
                base: "main".into(),
                subfolder: None,
            },
        },
        None,
    )
    .unwrap();
    let pilot_resp = auth_store::mint_token(
        &state.store,
        MintTokenRequest {
            role: TokenRole::Pilot,
            agent_id: None,
            tower_id: Some(tower.id.clone()),
            flight_id: Some(seeded.id),
        },
    )
    .unwrap();
    let pilot_token = fs::read_to_string(&pilot_resp.token_file)
        .unwrap()
        .trim()
        .to_string();

    let ctrl_agent = state
        .store
        .with_conn(|conn| {
            crate::agents::identities::store::controller_agent_id_conn(conn, &tower.id)
        })
        .unwrap()
        .unwrap();
    let pilot_agent_id = seeded.pilot_agent_id;
    let app = build_router(state);
    for (role, token, sender_kind, sender_agent_id) in [
        ("human", human_token, "human", None),
        (
            "controller",
            ctrl_token,
            "controller",
            Some(ctrl_agent.as_str()),
        ),
        ("pilot", pilot_token, "pilot", Some(pilot_agent_id.as_str())),
    ] {
        let mut body = json!({
            "tower_id": tower.id,
            "recipient_agent_id": pilot_agent_id.as_str(),
            "kind": "plan_check",
            "sender_kind": sender_kind,
            "payload": {"step_id": "build"}
        });
        if let Some(sid) = sender_agent_id {
            body["sender_agent_id"] = json!(sid);
        }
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

#[tokio::test]
async fn checker_agent_creation_error_is_propagated_not_swallowed() {
    let home = std::env::temp_dir().join(format!(
        "airport-plan-checker-agent-err-{}-{}",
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
    let coord = PlanCheckCoordinator::new(
        Arc::clone(&store),
        events_tx.clone(),
        shutdown_tx,
        HerdrFeed::new(),
        Arc::new(MachineRuntime::for_tests()),
    );

    // Missing plan returns an error rather than None.
    let missing = coord.create_checker_agent(999_999, "t-check");
    assert!(
        missing.is_err(),
        "missing plan must fail checker agent creation"
    );

    // Valid tower + flight + plan, then a trigger blocking checker agent inserts simulates a store failure.
    let wt_str = wt.to_string_lossy().into_owned();
    let tower = store
        .create_tower(
            CreateTowerRequest {
                place_key: wt_str.clone(),
                folder: Some(wt_str.clone()),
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
    let flight = flights_store::upsert_flight(
        &store,
        &events_tx,
        &tower.id,
        "wren-9",
        UpsertFlightRequest {
            callsign: Callsign::new("wren-9"),
            title: "Test".into(),
            charter: "Test".into(),
            repo: PlaceRef {
                key: wt_str.clone(),
                label: "wt".into(),
                main: wt_str.clone(),
                folder: None,
            },
            effort: Some(FlightEffort::Med),
            terminal: "t1".into(),
            launched: 1_000,
            copy: WorkingCopyRecord {
                kind: WorkingCopyKind::Full,
                path: wt_str.clone(),
                branch: "feat/wren".into(),
                base: "main".into(),
                subfolder: None,
            },
        },
        None,
    )
    .unwrap();
    let plan = create_flight_plan(
        &store,
        &events_tx,
        CreateFlightPlanRequest {
            flight_id: flight.id.clone(),
            objectives: vec![PlanText("o".into())],
            tickets: vec![],
            steps: vec![build_step("build", None)],
            base: "main".into(),
        },
        PlanOwner {
            tower_id: Some(tower.id.clone()),
            flight_id: Some(flight.id.clone()),
            callsign: Some("wren-9".into()),
        },
        false,
        |_| true,
    )
    .unwrap();
    store
        .with_conn(|conn| {
            conn.execute_batch(
                "CREATE TRIGGER fail_checker_agent_insert BEFORE INSERT ON agents
                 WHEN NEW.kind = 'checker'
                 BEGIN SELECT RAISE(ABORT, 'simulated checker insert failure'); END;",
            )
            .map_err(crate::store::internal)
        })
        .unwrap();
    let err = coord
        .create_checker_agent(plan.id, "t-check")
        .expect_err("checker agent creation failure must not be swallowed");
    assert!(
        err.contains("could not create checker agent"),
        "unexpected error: {err}"
    );
    let _ = fs::remove_dir_all(&home);
}
