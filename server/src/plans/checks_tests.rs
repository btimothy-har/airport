//! Unit tests for check lifecycle, report validation, retries, size notices, and flight store.

use crate::contract::{EventType, ServerEvent};
use crate::plans::checks::{
    apply_check_failure, apply_check_report, check_start_info, record_check_started,
};
use crate::plans::contract::{
    CheckerItemStatus, CheckerLaterStatus, CheckerNewBlocking, CreateFlightPlanRequest,
    PlanHoldReason, PlanItemDisposition, PlanItemKind, PlanItemState, PlanState, PlanStepPatch,
    PlanStepState, PlanText,
};
use crate::plans::items::record_step_patch;
use crate::plans::rules::{MAX_TEXT, end_flight_step, new_flight_plan, start_flight_step};
use crate::plans::seams::{CheckFailureKind, CheckNextAction, EndStepDecision};
use crate::plans::store::{
    PlanOwner, create_flight_plan, get_plan_by_flight, get_plan_item, update_flight_plan,
};
use crate::plans::test_helpers::{
    ans, build_step, design_step, first_look, item, later_look, single_build_plan, start_check,
};
use crate::store::{Store, StoreConfig, StoreError};
use std::collections::BTreeMap;
use tokio::sync::broadcast;

#[test]
fn first_look_report_refuses_invalid_shapes_and_text_limits() {
    let req = CreateFlightPlanRequest {
        flight_id: "bird-1".into(),
        base: "main".into(),
        objectives: vec![PlanText("Obj".into())],
        tickets: vec![],
        steps: vec![
            build_step("early", None),
            design_step("design"),
            build_step("later", None),
        ],
    };
    let mut plan = new_flight_plan(req, 100).unwrap();
    plan.steps[0].state = PlanStepState::Completed;
    let plan = start_flight_step(&plan, "design", None, 110).unwrap().plan;
    let plan = start_check(&plan, "design", 120);

    let six_suggestions: Vec<_> = (0..6)
        .map(|i| item(PlanItemKind::Suggestion, &format!("s{i}"), "ev"))
        .collect();
    let over_limit = "x".repeat(MAX_TEXT + 1);

    let cases = vec![
        (
            "sixth suggestion",
            first_look("too many", six_suggestions, BTreeMap::new()),
        ),
        (
            "blank title",
            first_look(
                "blank",
                vec![item(PlanItemKind::Blocking, "   ", "ev")],
                BTreeMap::new(),
            ),
        ),
        (
            "summary over limit",
            first_look(&over_limit, vec![], BTreeMap::new()),
        ),
        (
            "title over limit",
            first_look(
                "ok",
                vec![item(PlanItemKind::Blocking, &over_limit, "ev")],
                BTreeMap::new(),
            ),
        ),
        (
            "evidence over limit",
            first_look(
                "ok",
                vec![item(PlanItemKind::Blocking, "ok", &over_limit)],
                BTreeMap::new(),
            ),
        ),
        (
            "estimate for preceding build",
            first_look("ok", vec![], BTreeMap::from([("early".into(), 100)])),
        ),
        (
            "estimate for design itself",
            first_look("ok", vec![], BTreeMap::from([("design".into(), 100)])),
        ),
        (
            "estimate for unknown step",
            first_look("ok", vec![], BTreeMap::from([("ghost".into(), 100)])),
        ),
        (
            "non-positive estimate",
            first_look("ok", vec![], BTreeMap::from([("later".into(), 0)])),
        ),
    ];

    for (label, report) in cases {
        let err = apply_check_report(&plan, "design", 1, report, 130).unwrap_err();
        assert!(
            matches!(err, StoreError::BadRequest(_)),
            "case {label} should be BadRequest, got {err:?}"
        );
    }
}

#[test]
fn design_first_look_estimates_are_kept_when_design_passes_on_later_look() {
    let req = CreateFlightPlanRequest {
        flight_id: "bird-1".into(),
        base: "main".into(),
        objectives: vec![PlanText("Obj".into())],
        tickets: vec![],
        steps: vec![design_step("design"), build_step("impl", None)],
    };
    let plan = new_flight_plan(req, 100).unwrap();
    let plan = start_flight_step(&plan, "design", None, 110).unwrap().plan;
    let plan = start_check(&plan, "design", 120);

    let out1 = apply_check_report(
        &plan,
        "design",
        1,
        first_look(
            "Clarify edge case",
            vec![item(
                PlanItemKind::Blocking,
                "Missing failure mode",
                "sec 2",
            )],
            BTreeMap::from([("build:impl".into(), 320)]),
        ),
        130,
    )
    .unwrap();
    assert_eq!(out1.next_action, CheckNextAction::HoldForPilot);
    assert_eq!(out1.plan.steps[1].estimate_lines, Some(320));

    let EndStepDecision::StartCheck { plan: p2, .. } = end_flight_step(
        &out1.plan,
        "design",
        "clarified".into(),
        vec![ans("B1", PlanItemDisposition::Fixed, None, None)],
        140,
    )
    .unwrap() else {
        panic!("expected look 2");
    };
    let out2 = apply_check_report(
        &p2,
        "design",
        1,
        later_look(
            "Looks good",
            vec![CheckerLaterStatus {
                id: "B1".into(),
                status: CheckerItemStatus::Resolved,
                evidence: "covered".into(),
            }],
            vec![],
        ),
        150,
    )
    .unwrap();
    assert_eq!(out2.next_action, CheckNextAction::Completed);
    assert_eq!(out2.plan.steps[1].estimate_lines, Some(320));
}

#[test]
fn mixed_check_failure_retries_once_then_holds_with_truthful_text() {
    let plan = start_check(&single_build_plan(None), "build", 120);
    let plan = record_check_started(
        &plan,
        "build",
        "t1".into(),
        "/tmp/res.json".into(),
        "p1".into(),
        "tree-abc".into(),
        125,
    )
    .unwrap();
    assert_eq!(
        plan.steps[0].check_state.as_ref().unwrap().tree.as_deref(),
        Some("tree-abc")
    );

    let out1 = apply_check_failure(
        &plan,
        "build",
        1,
        CheckFailureKind::Crashed,
        "exit 137".into(),
        130,
    )
    .unwrap();
    assert_eq!(out1.next_action, CheckNextAction::RetryCheck { attempt: 2 });
    assert_eq!(out1.plan.steps[0].check_state.as_ref().unwrap().attempt, 2);

    let out2 = apply_check_failure(
        &out1.plan,
        "build",
        2,
        CheckFailureKind::PatchChanged,
        "working tree edited".into(),
        140,
    )
    .unwrap();
    assert_eq!(
        out2.next_action,
        CheckNextAction::HoldForController {
            reason: PlanHoldReason::CheckerFailed,
        }
    );
    let text = &out2.plan.hold.as_ref().unwrap().text;
    assert!(text.contains("checker crashed"), "hold text: {text}");
    assert!(
        text.contains("working copy changed during check"),
        "hold text: {text}"
    );
    assert!(
        !text.contains("twice"),
        "hold text must not say twice: {text}"
    );
}

#[test]
fn stale_attempt_result_or_failure_is_rejected_with_conflict() {
    let plan = start_check(&single_build_plan(None), "build", 120);
    let retried = apply_check_failure(
        &plan,
        "build",
        1,
        CheckFailureKind::Crashed,
        "exit 1".into(),
        130,
    )
    .unwrap()
    .plan;

    let report_err = apply_check_report(
        &retried,
        "build",
        1,
        first_look("late", vec![], BTreeMap::new()),
        140,
    )
    .unwrap_err();
    assert!(matches!(report_err, StoreError::Conflict(_)));

    let fail_err = apply_check_failure(
        &retried,
        "build",
        1,
        CheckFailureKind::PatchChanged,
        "stale".into(),
        140,
    )
    .unwrap_err();
    assert!(matches!(fail_err, StoreError::Conflict(_)));
}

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
                file: "/tmp/p1.patch".into(),
            },
        )
        .unwrap();
        assert_eq!(notice.is_some(), expect_notice, "case: {label}");
    }
}

#[test]
fn later_look_validation_refuses_missing_extra_unknown_unfixed_and_undeclared_items() {
    let plan = start_check(&single_build_plan(None), "build", 120);
    let out1 = apply_check_report(
        &plan,
        "build",
        1,
        first_look(
            "One blocking and one suggestion",
            vec![
                item(PlanItemKind::Blocking, "Bug", "ev"),
                item(PlanItemKind::Suggestion, "Style", "ev"),
            ],
            BTreeMap::new(),
        ),
        130,
    )
    .unwrap();
    let EndStepDecision::StartCheck { plan: p2, .. } = end_flight_step(
        &out1.plan,
        "build",
        "fixed".into(),
        vec![
            ans("B1", PlanItemDisposition::Fixed, None, None),
            ans("S1", PlanItemDisposition::Ignored, None, None),
        ],
        140,
    )
    .unwrap() else {
        panic!("expected look 2");
    };

    let cases = vec![
        ("omitted fixed status", later_look("ok", vec![], vec![])),
        (
            "duplicate status",
            later_look(
                "ok",
                vec![
                    CheckerLaterStatus {
                        id: "B1".into(),
                        status: CheckerItemStatus::Resolved,
                        evidence: "a".into(),
                    },
                    CheckerLaterStatus {
                        id: "B1".into(),
                        status: CheckerItemStatus::Resolved,
                        evidence: "b".into(),
                    },
                ],
                vec![],
            ),
        ),
        (
            "status for non-fixed suggestion",
            later_look(
                "ok",
                vec![
                    CheckerLaterStatus {
                        id: "B1".into(),
                        status: CheckerItemStatus::Resolved,
                        evidence: "a".into(),
                    },
                    CheckerLaterStatus {
                        id: "S1".into(),
                        status: CheckerItemStatus::Resolved,
                        evidence: "b".into(),
                    },
                ],
                vec![],
            ),
        ),
        (
            "status for unknown id",
            later_look(
                "ok",
                vec![
                    CheckerLaterStatus {
                        id: "B1".into(),
                        status: CheckerItemStatus::Resolved,
                        evidence: "a".into(),
                    },
                    CheckerLaterStatus {
                        id: "B99".into(),
                        status: CheckerItemStatus::Resolved,
                        evidence: "b".into(),
                    },
                ],
                vec![],
            ),
        ),
        (
            "new blocking without declared_new",
            later_look(
                "ok",
                vec![CheckerLaterStatus {
                    id: "B1".into(),
                    status: CheckerItemStatus::Resolved,
                    evidence: "ok".into(),
                }],
                vec![CheckerNewBlocking {
                    title: "New bug".into(),
                    evidence: "ev".into(),
                    declared_new: false,
                }],
            ),
        ),
        (
            "new blocking with blank title",
            later_look(
                "ok",
                vec![CheckerLaterStatus {
                    id: "B1".into(),
                    status: CheckerItemStatus::Resolved,
                    evidence: "ok".into(),
                }],
                vec![CheckerNewBlocking {
                    title: "   ".into(),
                    evidence: "ev".into(),
                    declared_new: true,
                }],
            ),
        ),
    ];

    for (label, report) in cases {
        let err = apply_check_report(&p2, "build", 1, report, 150).unwrap_err();
        assert!(
            matches!(err, StoreError::BadRequest(_)),
            "case {label} should be BadRequest, got {err:?}"
        );
    }
}

#[test]
fn ended_plan_rejects_check_report_and_failure() {
    let mut plan = start_check(&single_build_plan(None), "build", 120);
    plan.state = PlanState::Ended;
    assert!(matches!(
        apply_check_report(
            &plan,
            "build",
            1,
            first_look("ok", vec![], BTreeMap::new()),
            130
        ),
        Err(StoreError::Conflict(_))
    ));
    assert!(matches!(
        apply_check_failure(
            &plan,
            "build",
            1,
            CheckFailureKind::Crashed,
            "boom".into(),
            130
        ),
        Err(StoreError::Conflict(_))
    ));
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
