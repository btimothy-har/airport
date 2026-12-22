//! Unit tests for flight-keyed store persistence, patch size notices, and whole-change marking.

use crate::contract::{EventType, ServerEvent};
use crate::plans::checks::{apply_check_report, check_start_info};
use crate::plans::contract::{
    CreateFlightPlanRequest, PlanItemKind, PlanItemState, PlanStepPatch, PlanText,
};
use crate::plans::items::record_step_patch;
use crate::plans::rules::{new_flight_plan, start_flight_step};
use crate::plans::store::{
    PlanOwner, create_flight_plan, get_plan_by_flight, get_plan_item, update_flight_plan,
};
use crate::plans::test_helpers::{build_step, first_look, item, single_build_plan, start_check};
use crate::store::{Store, StoreConfig, StoreError};
use std::collections::BTreeMap;
use tokio::sync::broadcast;

#[test]
fn last_build_marks_whole_change() {
    let req = CreateFlightPlanRequest {
        flight_id: "bird-3".into(),
        base: "main".into(),
        objectives: vec![PlanText("Two builds".into())],
        tickets: vec![],
        steps: vec![
            build_step("first", Some(100)),
            build_step("second", Some(200)),
        ],
    };
    let p = new_flight_plan(req, 100).unwrap();
    let p = start_flight_step(&p, "first", None, 110).unwrap().plan;
    let p = start_check(&p, "first", 120);
    assert!(!check_start_info(&p, "first").unwrap().whole_change);

    let p = apply_check_report(
        &p,
        "first",
        1,
        first_look("ok", vec![], BTreeMap::new()),
        130,
    )
    .unwrap()
    .plan;
    let p = start_flight_step(&p, "second", None, 140).unwrap().plan;
    let p = start_check(&p, "second", 150);
    assert!(check_start_info(&p, "second").unwrap().whole_change);
}

#[test]
fn size_notice_respects_ratio_and_floor_table() {
    let cases = [
        ("below 200 floor despite 1.9x", Some(100), 100, 90, false),
        ("at 200 floor over 1.5x", Some(100), 150, 50, true),
        (
            "exact 1.5x boundary does not fire",
            Some(200),
            200,
            100,
            false,
        ),
        ("one line over 1.5x fires", Some(200), 201, 100, true),
        ("no estimate never fires", None, 500, 500, false),
    ];
    for (label, est, added, deleted, expect_notice) in cases {
        let plan = single_build_plan(est);
        let (_, notice) = record_step_patch(
            &plan,
            "build",
            PlanStepPatch {
                patch_id: "p1".into(),
                tree: None,
                added,
                deleted,
                file: Some("/tmp/x.patch".into()),
            },
        )
        .unwrap();
        assert_eq!(notice.is_some(), expect_notice, "case: {label}");
    }
}

#[test]
fn flight_keyed_store_enforces_ownership_writes_updates_and_skips_noop_events() {
    let home = std::env::temp_dir().join(format!(
        "airport-plan-flight-store-{}-{}",
        std::process::id(),
        crate::store::now_ms()
    ));
    std::fs::create_dir_all(&home).unwrap();
    let store =
        Store::open_for_test(&home.join("airport.db"), &home, StoreConfig::default()).unwrap();
    let (tx, mut rx) = broadcast::channel::<ServerEvent>(16);

    let owner = PlanOwner {
        tower_id: Some("tw_1".into()),
        flight_id: Some("bird-5".into()),
        terminal_key: Some("t1".into()),
    };
    let req = |fid: &str| CreateFlightPlanRequest {
        flight_id: fid.into(),
        base: "main".into(),
        objectives: vec![PlanText("Obj".into())],
        tickets: vec![],
        steps: vec![build_step("build", None)],
    };

    assert!(matches!(
        create_flight_plan(
            &store,
            &tx,
            req("other-flight"),
            owner.clone(),
            true,
            |_| true
        ),
        Err(StoreError::Forbidden(_))
    ));

    let created =
        create_flight_plan(&store, &tx, req("bird-5"), owner.clone(), true, |_| true).unwrap();
    let ev = rx.try_recv().unwrap();
    assert_eq!(ev.event_type, EventType::PlanUpdated);

    assert!(matches!(
        create_flight_plan(&store, &tx, req("bird-5"), owner.clone(), true, |_| true),
        Err(StoreError::Conflict(_))
    ));

    // A no-op mutation (None) writes nothing and emits no event.
    let (unchanged, tag) = update_flight_plan(
        &store,
        &tx,
        created.id,
        |_| Ok(()),
        |_p, _at| Ok((None, "noop")),
    )
    .unwrap();
    assert_eq!(tag, "noop");
    assert_eq!(unchanged.id, created.id);
    assert!(rx.try_recv().is_err(), "no-op must emit no event");

    // Mutate to add item B1, verify persistence and get_plan_item retrieval.
    let (updated, _) = update_flight_plan(
        &store,
        &tx,
        created.id,
        |_| Ok(()),
        |p, at| {
            let started = start_flight_step(p, "build", None, at)?.plan;
            let checking = start_check(&started, "build", at + 1);
            let out = apply_check_report(
                &checking,
                "build",
                1,
                first_look(
                    "Found bug",
                    vec![item(PlanItemKind::Blocking, "Bug", "line 42")],
                    BTreeMap::new(),
                ),
                at + 2,
            )?;
            Ok((Some(out.plan), ()))
        },
    )
    .unwrap();
    assert_eq!(rx.try_recv().unwrap().event_type, EventType::PlanUpdated);

    let fetched = get_plan_by_flight(&store, Some("tw_1"), "bird-5")
        .unwrap()
        .unwrap();
    assert_eq!(fetched.plan.id, updated.id);
    let (_, fetched_item) = get_plan_item(&store, updated.id, "build", "B1")
        .unwrap()
        .unwrap();
    assert_eq!(fetched_item.kind, PlanItemKind::Blocking);
    assert_eq!(fetched_item.state, PlanItemState::Open);
    assert!(
        get_plan_item(&store, updated.id, "build", "B99")
            .unwrap()
            .is_none()
    );
    let _ = std::fs::remove_dir_all(&home);
}
