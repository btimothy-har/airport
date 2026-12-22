//! Unit tests for flight-keyed plan filing, stepping, holds, and amendments.

use super::*;
use crate::plans::checks::apply_check_report;
use crate::plans::contract::{
    CreateFlightPlanRequest, PlanActor, PlanAnswerAction, PlanHoldReason, PlanItemDisposition,
    PlanItemKind, PlanItemState, PlanState, PlanStepKind, PlanStepState, PlanText,
};
use crate::plans::seams::{CheckNextAction, EndStepDecision, HoldAnswerDecision};
use crate::plans::test_helpers::{
    ans, build_step, design_step, first_look, item, single_build_plan, start_check,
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
