//! Unit tests for flight plan controller holds and hold-answer transitions.

use super::*;
use crate::plans::checks::{apply_check_failure, apply_check_report};
use crate::plans::contract::{
    CheckerItemStatus, CheckerLaterStatus, PlanActor, PlanAnswerAction, PlanHoldReason,
    PlanItemDisposition, PlanItemKind, PlanItemState, PlanState, PlanStepState,
};
use crate::plans::seams::{CheckFailureKind, CheckNextAction, EndStepDecision, HoldAnswerDecision};
use crate::plans::test_helpers::{
    ans, first_look, item, later_look, single_build_plan, start_check,
};
use crate::store::StoreError;
use std::collections::BTreeMap;

#[test]
fn looks_one_and_two_return_blocking_to_pilot_and_look_three_holds_for_controller() {
    let plan = start_check(&single_build_plan(None), "build", 120);

    let out1 = apply_check_report(
        &plan,
        "build",
        1,
        first_look(
            "Blocking bug",
            vec![item(
                PlanItemKind::Blocking,
                "Missing null guard",
                "foo.rs:5",
            )],
            BTreeMap::new(),
        ),
        130,
    )
    .unwrap();
    assert_eq!(out1.next_action, CheckNextAction::HoldForPilot);
    assert_eq!(out1.plan.state, PlanState::Active);
    assert_eq!(out1.plan.steps[0].state, PlanStepState::Held);

    let p1_ans = answer_flight_items(
        &out1.plan,
        "build",
        vec![ans(
            "B1",
            PlanItemDisposition::Fixed,
            &["foo.rs:1"],
            None,
            None,
        )],
        135,
    )
    .unwrap();
    let EndStepDecision::StartCheck { plan: p2, .. } =
        end_flight_step(&p1_ans, "build", "fixed".into(), 140).unwrap()
    else {
        panic!("expected StartCheck for look 2");
    };
    let out2 = apply_check_report(
        &p2,
        "build",
        1,
        later_look(
            "Still broken",
            vec![CheckerLaterStatus {
                id: "B1".into(),
                status: CheckerItemStatus::StillStanding,
                evidence: "still panics".into(),
            }],
            vec![],
        ),
        150,
    )
    .unwrap();
    assert_eq!(out2.next_action, CheckNextAction::HoldForPilot);
    assert_eq!(out2.plan.state, PlanState::Active);

    let p2_ans = answer_flight_items(
        &out2.plan,
        "build",
        vec![ans(
            "B1",
            PlanItemDisposition::Fixed,
            &["foo.rs:2"],
            None,
            None,
        )],
        155,
    )
    .unwrap();
    let EndStepDecision::StartCheck { plan: p3, .. } =
        end_flight_step(&p2_ans, "build", "fixed again".into(), 160).unwrap()
    else {
        panic!("expected StartCheck for look 3");
    };
    let out3 = apply_check_report(
        &p3,
        "build",
        1,
        later_look(
            "Still broken on look 3",
            vec![CheckerLaterStatus {
                id: "B1".into(),
                status: CheckerItemStatus::StillStanding,
                evidence: "still panics on look 3".into(),
            }],
            vec![],
        ),
        170,
    )
    .unwrap();
    assert_eq!(
        out3.next_action,
        CheckNextAction::HoldForController {
            reason: PlanHoldReason::BlockingStanding,
        }
    );
    assert_eq!(out3.plan.state, PlanState::Held);
    assert_eq!(out3.plan.holds, 1);

    let approved = answer_flight_hold(
        &out3.plan,
        PlanActor::Controller,
        PlanAnswerAction::Approve,
        "Ship as is; tracked separately".into(),
        1,
        180,
    )
    .unwrap();
    let HoldAnswerDecision::Completed { plan: done } = approved else {
        panic!("expected Completed after approving blocking_standing");
    };
    assert_eq!(done.state, PlanState::Complete);
    assert_eq!(done.steps[0].items[0].state, PlanItemState::Accepted);
    assert_eq!(
        done.steps[0].items[0]
            .history
            .last()
            .unwrap()
            .text
            .as_deref(),
        Some("Ship as is; tracked separately")
    );

    assert!(matches!(
        answer_flight_hold(
            &out3.plan,
            PlanActor::Controller,
            PlanAnswerAction::Approve,
            "  ".into(),
            1,
            180,
        ),
        Err(StoreError::BadRequest(_))
    ));

    let continued = answer_flight_hold(
        &out3.plan,
        PlanActor::Controller,
        PlanAnswerAction::Continue,
        "One more try".into(),
        1,
        180,
    )
    .unwrap();
    let HoldAnswerDecision::ReturnToPilot { plan: resumed } = continued else {
        panic!("expected ReturnToPilot after continuing blocking_standing");
    };
    assert_eq!(resumed.state, PlanState::Active);
    assert_eq!(resumed.steps[0].state, PlanStepState::Held);

    assert!(matches!(
        answer_flight_hold(
            &out3.plan,
            PlanActor::Controller,
            PlanAnswerAction::Refuse,
            "no".into(),
            1,
            180,
        ),
        Err(StoreError::Conflict(_))
    ));
}

#[test]
fn declined_blocking_item_holds_for_controller_approve_and_refuse() {
    let plan = start_check(&single_build_plan(None), "build", 120);
    let out1 = apply_check_report(
        &plan,
        "build",
        1,
        first_look(
            "Found issue",
            vec![item(PlanItemKind::Blocking, "Edge case", "bar.rs:9")],
            BTreeMap::new(),
        ),
        130,
    )
    .unwrap();

    let err = answer_flight_items(
        &out1.plan,
        "build",
        vec![ans(
            "B1",
            PlanItemDisposition::Declined,
            &[],
            Some("   "),
            None,
        )],
        140,
    )
    .unwrap_err();
    assert!(matches!(err, StoreError::BadRequest(_)));

    let answered = answer_flight_items(
        &out1.plan,
        "build",
        vec![ans(
            "B1",
            PlanItemDisposition::Declined,
            &[],
            Some("handled upstream"),
            None,
        )],
        142,
    )
    .unwrap();
    let EndStepDecision::HeldForController { plan: held, reason } =
        end_flight_step(&answered, "build", "out of scope".into(), 145).unwrap()
    else {
        panic!("expected HeldForController for declined blocking item");
    };
    assert_eq!(reason, PlanHoldReason::Declined);
    assert_eq!(held.state, PlanState::Held);

    let HoldAnswerDecision::Completed { plan: approved } = answer_flight_hold(
        &held,
        PlanActor::Controller,
        PlanAnswerAction::Approve,
        "Agreed, upstream covers it".into(),
        1,
        150,
    )
    .unwrap() else {
        panic!("expected Completed on Approve");
    };
    assert_eq!(approved.steps[0].items[0].state, PlanItemState::Accepted);
    assert_eq!(
        approved.steps[0].items[0]
            .history
            .last()
            .unwrap()
            .text
            .as_deref(),
        Some("Agreed, upstream covers it")
    );

    let HoldAnswerDecision::ReturnToPilot { plan: refused } = answer_flight_hold(
        &held,
        PlanActor::Controller,
        PlanAnswerAction::Refuse,
        "Fix it here instead".into(),
        1,
        150,
    )
    .unwrap() else {
        panic!("expected ReturnToPilot on Refuse");
    };
    assert_eq!(refused.steps[0].items[0].state, PlanItemState::Open);
    assert_eq!(refused.steps[0].state, PlanStepState::Held);

    assert!(matches!(
        answer_flight_hold(
            &held,
            PlanActor::Controller,
            PlanAnswerAction::Continue,
            "go".into(),
            1,
            150,
        ),
        Err(StoreError::Conflict(_))
    ));
}

#[test]
fn answer_flight_hold_rejects_stale_hold_number() {
    let plan = start_check(&single_build_plan(None), "build", 120);
    let out1 = apply_check_report(
        &plan,
        "build",
        1,
        first_look(
            "Issue",
            vec![item(PlanItemKind::Blocking, "Bug", "ev")],
            BTreeMap::new(),
        ),
        130,
    )
    .unwrap();
    let answered = answer_flight_items(
        &out1.plan,
        "build",
        vec![ans(
            "B1",
            PlanItemDisposition::Declined,
            &[],
            Some("not needed"),
            None,
        )],
        135,
    )
    .unwrap();
    let EndStepDecision::HeldForController { plan: held, .. } =
        end_flight_step(&answered, "build", "decline".into(), 140).unwrap()
    else {
        panic!("expected HeldForController");
    };
    assert_eq!(held.holds, 1);

    let err = answer_flight_hold(
        &held,
        PlanActor::Controller,
        PlanAnswerAction::Approve,
        "ok".into(),
        0,
        150,
    )
    .unwrap_err();
    assert!(matches!(err, StoreError::Conflict(_)));
    let err2 = answer_flight_hold(
        &held,
        PlanActor::Controller,
        PlanAnswerAction::Approve,
        "ok".into(),
        2,
        150,
    )
    .unwrap_err();
    assert!(matches!(err2, StoreError::Conflict(_)));
}

#[test]
fn checker_failed_continue_rolls_back_look_and_refuse_is_conflict() {
    let plan = start_check(&single_build_plan(None), "build", 120);
    let retry = apply_check_failure(
        &plan,
        "build",
        1,
        CheckFailureKind::Crashed,
        "exit 1".into(),
        130,
    )
    .unwrap();
    let held = apply_check_failure(
        &retry.plan,
        "build",
        2,
        CheckFailureKind::Crashed,
        "exit 1".into(),
        140,
    )
    .unwrap();
    assert_eq!(held.plan.steps[0].looks, Some(1));

    let HoldAnswerDecision::Active { plan: resumed } = answer_flight_hold(
        &held.plan,
        PlanActor::Controller,
        PlanAnswerAction::Continue,
        "retry".into(),
        1,
        150,
    )
    .unwrap() else {
        panic!("expected Active on checker_failed Continue");
    };
    assert_eq!(resumed.steps[0].looks, None);
    assert_eq!(resumed.steps[0].state, PlanStepState::Open);
    let EndStepDecision::StartCheck { info, .. } =
        end_flight_step(&resumed, "build", "retry".into(), 160).unwrap()
    else {
        panic!("expected StartCheck");
    };
    assert_eq!(info.look, 1);

    assert!(matches!(
        answer_flight_hold(
            &held.plan,
            PlanActor::Controller,
            PlanAnswerAction::Refuse,
            "stop".into(),
            1,
            150,
        ),
        Err(StoreError::Conflict(_))
    ));
}
