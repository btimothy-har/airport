//! Unit tests for step item dispositions, duplicate soundness, and recheck invariants.

use crate::plans::checks::apply_check_report;
use crate::plans::contract::{
    CheckerItemStatus, CheckerLaterStatus, PlanActor, PlanAnswerAction, PlanItemDisposition,
    PlanItemKind, PlanItemState, PlanStepState,
};
use crate::plans::rules::{answer_flight_hold, end_flight_step};
use crate::plans::seams::{EndStepDecision, HoldAnswerDecision};
use crate::plans::test_helpers::{
    ans, first_look, item, later_look, single_build_plan, start_check,
};
use crate::store::StoreError;
use std::collections::BTreeMap;

#[test]
fn blocking_and_suggestion_dispositions_reject_mismatched_kinds() {
    let plan = start_check(&single_build_plan(None), "build", 120);
    let out = apply_check_report(
        &plan,
        "build",
        1,
        first_look(
            "Mixed",
            vec![
                item(PlanItemKind::Blocking, "Bug", "ev"),
                item(PlanItemKind::Suggestion, "Style", "ev"),
            ],
            BTreeMap::new(),
        ),
        130,
    )
    .unwrap();

    for disp in [PlanItemDisposition::Actioned, PlanItemDisposition::Ignored] {
        let err = end_flight_step(
            &out.plan,
            "build",
            "done".into(),
            vec![
                ans("B1", disp, None, None),
                ans("S1", PlanItemDisposition::Ignored, None, None),
            ],
            140,
        )
        .unwrap_err();
        assert!(matches!(err, StoreError::BadRequest(_)));
    }

    for disp in [PlanItemDisposition::Fixed, PlanItemDisposition::Declined] {
        let err = end_flight_step(
            &out.plan,
            "build",
            "done".into(),
            vec![
                ans("B1", PlanItemDisposition::Fixed, None, None),
                ans("S1", disp, Some("reason"), None),
            ],
            140,
        )
        .unwrap_err();
        assert!(matches!(err, StoreError::BadRequest(_)));
    }
}

#[test]
fn duplicate_answer_refuses_cross_kind_cycles_and_declined_targets() {
    let plan = start_check(&single_build_plan(None), "build", 120);
    let out = apply_check_report(
        &plan,
        "build",
        1,
        first_look(
            "Items",
            vec![
                item(PlanItemKind::Blocking, "Bug 1", "e1"),
                item(PlanItemKind::Blocking, "Bug 2", "e2"),
                item(PlanItemKind::Suggestion, "Note", "e3"),
            ],
            BTreeMap::new(),
        ),
        130,
    )
    .unwrap();

    let cases = vec![
        (
            "cross-kind duplicate",
            vec![
                ans("B1", PlanItemDisposition::Duplicate, None, Some("S1")),
                ans("B2", PlanItemDisposition::Fixed, None, None),
                ans("S1", PlanItemDisposition::Actioned, None, None),
            ],
        ),
        (
            "mutual cycle",
            vec![
                ans("B1", PlanItemDisposition::Duplicate, None, Some("B2")),
                ans("B2", PlanItemDisposition::Duplicate, None, Some("B1")),
                ans("S1", PlanItemDisposition::Ignored, None, None),
            ],
        ),
        (
            "duplicate of declined",
            vec![
                ans("B1", PlanItemDisposition::Declined, Some("nope"), None),
                ans("B2", PlanItemDisposition::Duplicate, None, Some("B1")),
                ans("S1", PlanItemDisposition::Ignored, None, None),
            ],
        ),
    ];

    for (label, answers) in cases {
        let err = end_flight_step(&out.plan, "build", "done".into(), answers, 140).unwrap_err();
        assert!(
            matches!(err, StoreError::BadRequest(_)),
            "case {label} should be BadRequest, got {err:?}"
        );
    }
}

#[test]
fn refused_decline_then_duplicate_still_triggers_recheck_for_prior_fixed_item() {
    let plan = start_check(&single_build_plan(None), "build", 120);
    let out = apply_check_report(
        &plan,
        "build",
        1,
        first_look(
            "Two bugs",
            vec![
                item(PlanItemKind::Blocking, "Bug 1", "e1"),
                item(PlanItemKind::Blocking, "Bug 2", "e2"),
            ],
            BTreeMap::new(),
        ),
        130,
    )
    .unwrap();

    let EndStepDecision::HeldForController { plan: held, .. } = end_flight_step(
        &out.plan,
        "build",
        "mixed".into(),
        vec![
            ans("B1", PlanItemDisposition::Fixed, None, None),
            ans("B2", PlanItemDisposition::Declined, Some("disagree"), None),
        ],
        140,
    )
    .unwrap() else {
        panic!("expected HeldForController");
    };

    let HoldAnswerDecision::ReturnToPilot { plan: refused } = answer_flight_hold(
        &held,
        PlanActor::Controller,
        PlanAnswerAction::Refuse,
        "fix B2".into(),
        1,
        150,
    )
    .unwrap() else {
        panic!("expected Active on Refuse");
    };

    let EndStepDecision::StartCheck { plan: checking, .. } = end_flight_step(
        &refused,
        "build",
        "B2 is dup of B1".into(),
        vec![ans("B2", PlanItemDisposition::Duplicate, None, Some("B1"))],
        160,
    )
    .unwrap() else {
        panic!("expected StartCheck so unverified B1 is checked");
    };
    assert_eq!(checking.steps[0].state, PlanStepState::Checking);
    assert_eq!(checking.steps[0].items[0].state, PlanItemState::Fixed);
    assert_eq!(checking.steps[0].items[1].state, PlanItemState::Duplicate);
}

#[test]
fn blocking_duplicate_of_already_resolved_item_is_refused() {
    let plan = start_check(&single_build_plan(None), "build", 120);
    let out1 = apply_check_report(
        &plan,
        "build",
        1,
        first_look(
            "Two bugs",
            vec![
                item(PlanItemKind::Blocking, "Bug 1", "e1"),
                item(PlanItemKind::Blocking, "Bug 2", "e2"),
            ],
            BTreeMap::new(),
        ),
        130,
    )
    .unwrap();

    let EndStepDecision::StartCheck { plan: p2, .. } = end_flight_step(
        &out1.plan,
        "build",
        "fixed both".into(),
        vec![
            ans("B1", PlanItemDisposition::Fixed, None, None),
            ans("B2", PlanItemDisposition::Fixed, None, None),
        ],
        140,
    )
    .unwrap() else {
        panic!("expected StartCheck");
    };

    let out2 = apply_check_report(
        &p2,
        "build",
        1,
        later_look(
            "B1 resolved, B2 still standing",
            vec![
                CheckerLaterStatus {
                    id: "B1".into(),
                    status: CheckerItemStatus::Resolved,
                    evidence: "ok".into(),
                },
                CheckerLaterStatus {
                    id: "B2".into(),
                    status: CheckerItemStatus::StillStanding,
                    evidence: "broken".into(),
                },
            ],
            vec![],
        ),
        150,
    )
    .unwrap();

    let err = end_flight_step(
        &out2.plan,
        "build",
        "B2 dup of B1".into(),
        vec![ans("B2", PlanItemDisposition::Duplicate, None, Some("B1"))],
        160,
    )
    .unwrap_err();
    assert!(matches!(err, StoreError::BadRequest(_)));
}
