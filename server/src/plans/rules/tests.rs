//! Unit tests for flight-keyed plan filing, stepping, holds, and amendments.

use super::*;
use crate::plans::checks::{apply_check_failure, apply_check_report};
use crate::plans::contract::{
    CheckerItemStatus, CheckerLaterStatus, CreateFlightPlanRequest, PlanActor, PlanAnswerAction,
    PlanHoldReason, PlanItemDisposition, PlanItemKind, PlanItemState, PlanState, PlanStepKind,
    PlanStepState, PlanText,
};
use crate::plans::seams::{CheckFailureKind, CheckNextAction, EndStepDecision, HoldAnswerDecision};
use crate::plans::test_helpers::{
    ans, build_step, design_step, first_look, item, later_look, single_build_plan, start_check,
};
use crate::store::StoreError;
use std::collections::BTreeMap;

#[test]
fn single_build_plan_files_without_review_step() {
    let req = CreateFlightPlanRequest {
        flight_id: "bird-1".into(),
        base: "main".into(),
        objectives: vec![PlanText("Ship single build".into())],
        tickets: vec![],
        steps: vec![build_step("build", None)],
    };
    let plan = new_flight_plan(req, 100).unwrap();
    assert_eq!(plan.steps.len(), 1);
    assert_eq!(plan.state, PlanState::Active);
    assert_eq!(plan.steps[0].kind, PlanStepKind::Build);
}

#[test]
fn filing_refuses_review_step_kind() {
    let mut review = build_step("review", None);
    review.kind = PlanStepKind::Review;
    let req = CreateFlightPlanRequest {
        flight_id: "bird-2".into(),
        base: "main".into(),
        objectives: vec![PlanText("Obj".into())],
        tickets: vec![],
        steps: vec![build_step("build", None), review],
    };
    assert!(matches!(
        new_flight_plan(req, 100),
        Err(StoreError::BadRequest(_))
    ));
}

#[test]
fn suggestions_only_closes_step_without_second_look() {
    let plan = start_check(&single_build_plan(None), "build", 120);
    let outcome = apply_check_report(
        &plan,
        "build",
        1,
        first_look(
            "One suggestion",
            vec![item(PlanItemKind::Suggestion, "Simplify helper", "line 10")],
            BTreeMap::new(),
        ),
        130,
    )
    .unwrap();
    assert_eq!(outcome.next_action, CheckNextAction::AwaitPilotAnswers);

    let err = end_flight_step(&outcome.plan, "build", "done".into(), vec![], 140).unwrap_err();
    assert!(matches!(err, StoreError::BadRequest(msg) if msg.contains("S1")));

    let end = end_flight_step(
        &outcome.plan,
        "build",
        "ignored".into(),
        vec![ans("S1", PlanItemDisposition::Ignored, None, None)],
        150,
    )
    .unwrap();
    let EndStepDecision::Completed { plan: done } = end else {
        panic!("expected Completed without second look");
    };
    assert_eq!(done.state, PlanState::Complete);
    assert_eq!(done.steps[0].looks, Some(1));
    assert_eq!(done.steps[0].items[0].state, PlanItemState::Ignored);
}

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

    let EndStepDecision::StartCheck { plan: p2, .. } = end_flight_step(
        &out1.plan,
        "build",
        "fixed".into(),
        vec![ans("B1", PlanItemDisposition::Fixed, None, None)],
        140,
    )
    .unwrap() else {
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

    let EndStepDecision::StartCheck { plan: p3, .. } = end_flight_step(
        &out2.plan,
        "build",
        "fixed again".into(),
        vec![ans("B1", PlanItemDisposition::Fixed, None, None)],
        160,
    )
    .unwrap() else {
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
        panic!("expected Active after continuing blocking_standing");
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

    let err = end_flight_step(
        &out1.plan,
        "build",
        "no".into(),
        vec![ans("B1", PlanItemDisposition::Declined, Some("   "), None)],
        140,
    )
    .unwrap_err();
    assert!(matches!(err, StoreError::BadRequest(_)));

    let EndStepDecision::HeldForController { plan: held, reason } = end_flight_step(
        &out1.plan,
        "build",
        "out of scope".into(),
        vec![ans(
            "B1",
            PlanItemDisposition::Declined,
            Some("handled upstream"),
            None,
        )],
        145,
    )
    .unwrap() else {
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
        panic!("expected Active on Refuse");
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
    let EndStepDecision::HeldForController { plan: held, .. } = end_flight_step(
        &out1.plan,
        "build",
        "decline".into(),
        vec![ans(
            "B1",
            PlanItemDisposition::Declined,
            Some("not needed"),
            None,
        )],
        140,
    )
    .unwrap() else {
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
fn start_on_open_or_held_step_is_idempotent() {
    let req = CreateFlightPlanRequest {
        flight_id: "bird-1".into(),
        base: "main".into(),
        objectives: vec![PlanText("Obj".into())],
        tickets: vec![],
        steps: vec![build_step("build", None)],
    };
    let filed = new_flight_plan(req, 100).unwrap();
    let started = start_flight_step(&filed, "build", Some("spec-v1.md".into()), 110).unwrap();
    assert!(started.mutated);

    let again = start_flight_step(&started.plan, "build", Some("spec-v2.md".into()), 120).unwrap();
    assert!(!again.mutated);
    assert_eq!(again.plan.steps[0].started, Some(110));
    assert_eq!(again.plan.steps[0].spec.as_deref(), Some("spec-v1.md"));

    let checking = start_check(&started.plan, "build", 130);
    let held_step_plan = apply_check_report(
        &checking,
        "build",
        1,
        first_look(
            "Blocking",
            vec![item(PlanItemKind::Blocking, "Fix bug", "ev")],
            BTreeMap::new(),
        ),
        140,
    )
    .unwrap()
    .plan;
    assert_eq!(held_step_plan.steps[0].state, PlanStepState::Held);

    let on_held =
        start_flight_step(&held_step_plan, "build", Some("spec-v3.md".into()), 150).unwrap();
    assert!(!on_held.mutated);
    assert_eq!(on_held.plan.steps[0].state, PlanStepState::Held);
    assert_eq!(on_held.plan.steps[0].started, Some(110));
    assert_eq!(on_held.plan.steps[0].spec.as_deref(), Some("spec-v1.md"));
}

#[test]
fn add_flight_step_refuses_review_kind() {
    let plan = single_build_plan(None);
    let mut review = build_step("review", None);
    review.kind = PlanStepKind::Review;
    assert!(matches!(
        add_flight_step(&plan, review, None, "want review".into(), 120),
        Err(StoreError::BadRequest(_))
    ));
}

#[test]
fn move_flight_step_reorders_pending_steps() {
    let req = CreateFlightPlanRequest {
        flight_id: "bird-1".into(),
        base: "main".into(),
        objectives: vec![PlanText("Obj".into())],
        tickets: vec![],
        steps: vec![
            design_step("design"),
            build_step("a", None),
            build_step("b", None),
        ],
    };
    let plan = new_flight_plan(req, 100).unwrap();
    let plan = start_flight_step(&plan, "design", None, 110).unwrap().plan;
    let moved = move_flight_step(&plan, "b", Some("design".into()), "b first".into(), 120).unwrap();
    let ids: Vec<&str> = moved.steps.iter().map(|s| s.id.as_str()).collect();
    assert_eq!(ids, vec!["design", "b", "a"]);
}

#[test]
fn drop_open_step_holds_for_controller_approve() {
    let req = CreateFlightPlanRequest {
        flight_id: "bird-1".into(),
        base: "main".into(),
        objectives: vec![PlanText("Obj".into())],
        tickets: vec![],
        steps: vec![build_step("a", None), build_step("b", None)],
    };
    let plan = new_flight_plan(req, 100).unwrap();
    let plan = start_flight_step(&plan, "a", None, 110).unwrap().plan;
    let held = drop_flight_step(&plan, "a", "not needed".into(), 130).unwrap();
    assert_eq!(held.state, PlanState::Held);
    assert_eq!(held.hold.as_ref().unwrap().reason, PlanHoldReason::Drop);

    let HoldAnswerDecision::Active { plan: resumed } = answer_flight_hold(
        &held,
        PlanActor::Controller,
        PlanAnswerAction::Approve,
        "ok".into(),
        1,
        140,
    )
    .unwrap() else {
        panic!("expected Active after approving drop of first step");
    };
    assert_eq!(resumed.steps[0].state, PlanStepState::Dropped);
    assert_eq!(resumed.state, PlanState::Active);
}

#[test]
fn add_flight_step_accepts_held_step_as_active_anchor() {
    let plan = start_check(&single_build_plan(None), "build", 120);
    let held_plan = apply_check_report(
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
    .unwrap()
    .plan;
    assert_eq!(held_plan.steps[0].state, PlanStepState::Held);

    let added = add_flight_step(
        &held_plan,
        build_step("followup", Some(100)),
        None,
        "split".into(),
        140,
    )
    .unwrap();
    assert_eq!(added.steps.len(), 2);
    assert_eq!(added.steps[1].id, "followup");
}

#[test]
fn checker_failed_continue_rolls_back_look_and_refuse_ends_plan() {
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
        end_flight_step(&resumed, "build", "retry".into(), vec![], 160).unwrap()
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
