//! Unit tests for flight-keyed plan amendment, limit, hold, and stop rules.

use super::*;
use crate::plans::checks::apply_check_report;
use crate::plans::contract::{
    CreateFlightPlanRequest, NewFlightPlanStep, PlanActor, PlanAnswerAction, PlanHoldReason,
    PlanLogWhat, PlanState, PlanStepKind, PlanStepState, PlanText,
};
use crate::plans::seams::{EndStepDecision, HoldAnswerDecision};
use crate::plans::test_helpers::{build_step, design_step, first_look};
use crate::store::StoreError;

fn multi_step_plan() -> Plan {
    let req = CreateFlightPlanRequest {
        flight_id: "bird-1".into(),
        base: "main".into(),
        objectives: vec![PlanText("Ship feature".into())],
        tickets: vec![],
        steps: vec![
            design_step("design"),
            build_step("b1", None),
            build_step("b2", None),
        ],
    };
    new_flight_plan(req, 100).unwrap()
}

fn step_new(id: &str, kind: PlanStepKind, goal: &str) -> NewFlightPlanStep {
    NewFlightPlanStep {
        id: id.into(),
        kind,
        goal: goal.into(),
        criteria: if kind == PlanStepKind::Research {
            vec![]
        } else {
            vec![PlanText("ok".into())]
        },
        estimate_lines: None,
    }
}

#[test]
fn criteria_on_planned_step_applies_immediately_and_approved_request_applies_new_list() {
    let p = multi_step_plan();
    let updated = apply_act(
        &p,
        PlanChange::Criteria {
            id: "b1".into(),
            criteria: vec![PlanText("tighter check".into())],
            reason: "clarify".into(),
        },
        PlanActor::Pilot,
        110,
    )
    .unwrap()
    .plan;
    assert_eq!(updated.state, PlanState::Active);
    assert_eq!(updated.steps[1].criteria[0].0, "tighter check");
    assert_eq!(updated.log.last().unwrap().what, PlanLogWhat::Changed);

    let open = start_flight_step(&updated, "design", None, 120)
        .unwrap()
        .plan;
    let held = apply_act(
        &open,
        PlanChange::Criteria {
            id: "design".into(),
            criteria: vec![PlanText("updated design criterion".into())],
            reason: "scope shifted".into(),
        },
        PlanActor::Pilot,
        130,
    )
    .unwrap()
    .plan;
    assert_eq!(held.state, PlanState::Held);
    assert_eq!(held.hold.as_ref().unwrap().reason, PlanHoldReason::Criteria);

    let HoldAnswerDecision::Active { plan: approved } = answer_flight_hold(
        &held,
        PlanActor::Controller,
        PlanAnswerAction::Approve,
        "approved".into(),
        held.holds,
        140,
    )
    .unwrap() else {
        panic!("expected Active");
    };
    assert_eq!(approved.steps[0].criteria[0].0, "updated design criterion");
}

#[test]
fn criteria_and_objective_refusal_table() {
    let mut p = multi_step_plan();
    p = start_flight_step(&p, "design", None, 110).unwrap().plan;
    let EndStepDecision::StartCheck { plan: p, .. } =
        end_flight_step(&p, "design", "done".into(), 120).unwrap()
    else {
        panic!("expected StartCheck");
    };
    let p = apply_check_report(
        &p,
        "design",
        1,
        first_look("ok", vec![], Default::default()),
        130,
    )
    .unwrap()
    .plan;
    let p = drop_flight_step(&p, "b2", "skip".into(), 140).unwrap();

    let cases: Vec<(&str, PlanChange, bool)> = vec![
        (
            "empty criteria on checked step",
            PlanChange::Criteria {
                id: "b1".into(),
                criteria: vec![PlanText("   ".into())],
                reason: "clear".into(),
            },
            true,
        ),
        (
            "criteria on completed step",
            PlanChange::Criteria {
                id: "design".into(),
                criteria: vec![PlanText("x".into())],
                reason: "late".into(),
            },
            false,
        ),
        (
            "criteria on dropped step",
            PlanChange::Criteria {
                id: "b2".into(),
                criteria: vec![PlanText("x".into())],
                reason: "late".into(),
            },
            false,
        ),
        (
            "criteria with blank reason",
            PlanChange::Criteria {
                id: "b1".into(),
                criteria: vec![PlanText("x".into())],
                reason: "   ".into(),
            },
            true,
        ),
        (
            "objective with blank reason",
            PlanChange::Objective {
                objectives: vec![PlanText("new".into())],
                reason: "  ".into(),
            },
            true,
        ),
        (
            "objective with no non-blank objectives",
            PlanChange::Objective {
                objectives: vec![PlanText("   ".into())],
                reason: "empty".into(),
            },
            true,
        ),
    ];
    for (name, change, expect_bad_request) in cases {
        let err = apply_act(&p, change, PlanActor::Pilot, 150).unwrap_err();
        if expect_bad_request {
            assert!(matches!(err, StoreError::BadRequest(_)), "{name}: {err:?}");
        } else {
            assert!(matches!(err, StoreError::Conflict(_)), "{name}: {err:?}");
        }
    }
}

#[test]
fn held_plan_refuses_all_amendments_and_second_answer_to_same_hold_conflicts() {
    let p = start_flight_step(&multi_step_plan(), "design", None, 110)
        .unwrap()
        .plan;
    let held = apply_act(
        &p,
        PlanChange::Objective {
            objectives: vec![PlanText("New obj".into())],
            reason: "pivot".into(),
        },
        PlanActor::Pilot,
        120,
    )
    .unwrap()
    .plan;
    assert_eq!(held.state, PlanState::Held);

    assert!(matches!(
        apply_act(
            &held,
            PlanChange::Criteria {
                id: "b1".into(),
                criteria: vec![PlanText("x".into())],
                reason: "r".into(),
            },
            PlanActor::Pilot,
            130,
        ),
        Err(StoreError::Conflict(_))
    ));
    assert!(matches!(
        apply_act(
            &held,
            PlanChange::Objective {
                objectives: vec![PlanText("y".into())],
                reason: "r".into(),
            },
            PlanActor::Pilot,
            130,
        ),
        Err(StoreError::Conflict(_))
    ));
    assert!(matches!(
        add_flight_step(
            &held,
            step_new("b3", PlanStepKind::Build, "g"),
            None,
            "r".into(),
            130
        ),
        Err(StoreError::Conflict(_))
    ));
    assert!(matches!(
        move_flight_step(&held, "b2", Some("design".into()), "r".into(), 130),
        Err(StoreError::Conflict(_))
    ));
    assert!(matches!(
        drop_flight_step(&held, "b2", "r".into(), 130),
        Err(StoreError::Conflict(_))
    ));

    let HoldAnswerDecision::Active { plan: answered } = answer_flight_hold(
        &held,
        PlanActor::Controller,
        PlanAnswerAction::Refuse,
        "keep".into(),
        1,
        140,
    )
    .unwrap() else {
        panic!("expected Active");
    };
    assert!(matches!(
        answer_flight_hold(
            &answered,
            PlanActor::Controller,
            PlanAnswerAction::Approve,
            "second".into(),
            1,
            150,
        ),
        Err(StoreError::Conflict(_))
    ));
}

#[test]
fn text_length_limits_and_stop_lifecycle_rules() {
    let over = "x".repeat(MAX_TEXT + 1);
    let p = multi_step_plan();
    for (name, change) in [
        (
            "criteria over 4000",
            PlanChange::Criteria {
                id: "b1".into(),
                criteria: vec![PlanText(over.clone())],
                reason: "ok".into(),
            },
        ),
        (
            "objective over 4000",
            PlanChange::Objective {
                objectives: vec![PlanText(over.clone())],
                reason: "ok".into(),
            },
        ),
        (
            "stop reason over 4000",
            PlanChange::Stop {
                reason: over.clone(),
            },
        ),
        (
            "stop blank reason",
            PlanChange::Stop {
                reason: "   ".into(),
            },
        ),
    ] {
        assert!(
            matches!(
                apply_act(&p, change, PlanActor::Person, 110),
                Err(StoreError::BadRequest(_))
            ),
            "{name}"
        );
    }

    let held = apply_act(
        &p,
        PlanChange::Objective {
            objectives: vec![PlanText("y".into())],
            reason: "r".into(),
        },
        PlanActor::Pilot,
        115,
    )
    .unwrap()
    .plan;
    assert!(matches!(
        answer_flight_hold(
            &held,
            PlanActor::Controller,
            PlanAnswerAction::Refuse,
            over,
            1,
            120,
        ),
        Err(StoreError::BadRequest(_))
    ));

    let stopped = apply_act(
        &p,
        PlanChange::Stop {
            reason: "changed priorities".into(),
        },
        PlanActor::Person,
        125,
    )
    .unwrap()
    .plan;
    let err = apply_act(
        &stopped,
        PlanChange::Stop {
            reason: "again".into(),
        },
        PlanActor::Person,
        130,
    )
    .unwrap_err();
    assert!(
        matches!(err, StoreError::Conflict(ref m) if m.contains("person") && m.contains("changed priorities")),
        "expected actor and reason in error: {err:?}"
    );

    let mut single = crate::plans::test_helpers::single_build_plan(None);
    single = start_flight_step(&single, "build", None, 110).unwrap().plan;
    let EndStepDecision::StartCheck { plan: checking, .. } =
        end_flight_step(&single, "build", "done".into(), 120).unwrap()
    else {
        panic!("expected StartCheck");
    };
    let complete = apply_check_report(
        &checking,
        "build",
        1,
        first_look("ok", vec![], Default::default()),
        130,
    )
    .unwrap()
    .plan;
    assert_eq!(complete.state, PlanState::Complete);
    assert!(matches!(
        apply_act(
            &complete,
            PlanChange::Stop {
                reason: "too late".into(),
            },
            PlanActor::Person,
            140,
        ),
        Err(StoreError::Conflict(_))
    ));
}

#[test]
fn drop_last_step_and_add_move_refusal_table() {
    let single = crate::plans::test_helpers::single_build_plan(None);
    assert!(matches!(
        drop_flight_step(&single, "build", "no steps left".into(), 110),
        Err(StoreError::Conflict(_))
    ));

    let mut p = multi_step_plan();
    p = start_flight_step(&p, "design", None, 110).unwrap().plan;
    let EndStepDecision::StartCheck { plan: p, .. } =
        end_flight_step(&p, "design", "done".into(), 120).unwrap()
    else {
        panic!("expected StartCheck");
    };
    let p = apply_check_report(
        &p,
        "design",
        1,
        first_look("ok", vec![], Default::default()),
        130,
    )
    .unwrap()
    .plan;
    let p = start_flight_step(&p, "b1", None, 140).unwrap().plan;
    let p = drop_flight_step(&p, "b2", "not needed".into(), 150).unwrap();
    let p = add_flight_step(
        &p,
        step_new("b3", PlanStepKind::Build, "third"),
        Some("b1".into()),
        "extra".into(),
        160,
    )
    .unwrap();
    assert_eq!(
        p.steps.iter().find(|s| s.id == "b2").unwrap().state,
        PlanStepState::Dropped
    );

    let add_cases: Vec<(&str, NewFlightPlanStep, Option<&str>, bool)> = vec![
        (
            "duplicate active id",
            step_new("b1", PlanStepKind::Build, "g"),
            None,
            false,
        ),
        (
            "duplicate dropped id",
            step_new("b2", PlanStepKind::Build, "g"),
            None,
            false,
        ),
        (
            "invalid id",
            step_new("Bad_Id", PlanStepKind::Build, "g"),
            None,
            true,
        ),
        (
            "blank goal",
            step_new("b4", PlanStepKind::Build, "   "),
            None,
            true,
        ),
        (
            "unknown after",
            step_new("b4", PlanStepKind::Build, "g"),
            Some("missing"),
            true,
        ),
        (
            "below open floor",
            step_new("b4", PlanStepKind::Build, "g"),
            Some("design"),
            false,
        ),
    ];
    for (name, step, after, bad_req) in add_cases {
        let err =
            add_flight_step(&p, step, after.map(str::to_string), "r".into(), 170).unwrap_err();
        if bad_req {
            assert!(matches!(err, StoreError::BadRequest(_)), "{name}: {err:?}");
        } else {
            assert!(matches!(err, StoreError::Conflict(_)), "{name}: {err:?}");
        }
    }

    let move_cases: Vec<(&str, &str, Option<&str>, bool)> = vec![
        ("move open step", "b1", Some("b3"), false),
        ("move completed step", "design", Some("b3"), false),
        ("move dropped step", "b2", Some("b3"), false),
        ("move after unknown", "b3", Some("missing"), true),
        ("move below open floor", "b3", Some("design"), false),
    ];
    for (name, id, after, bad_req) in move_cases {
        let err = move_flight_step(&p, id, after.map(str::to_string), "r".into(), 180).unwrap_err();
        if bad_req {
            assert!(matches!(err, StoreError::BadRequest(_)), "{name}: {err:?}");
        } else {
            assert!(matches!(err, StoreError::Conflict(_)), "{name}: {err:?}");
        }
    }
}

#[test]
fn amendment_refusals_use_renamed_operation_names() {
    let p = multi_step_plan();
    let cases: Vec<(&str, StoreError)> = vec![
        (
            "step-add needs reason",
            add_flight_step(
                &p,
                step_new("b4", PlanStepKind::Build, "g"),
                None,
                " ".into(),
                190,
            )
            .unwrap_err(),
        ),
        (
            "step-move needs reason",
            move_flight_step(&p, "b2", None, " ".into(), 190).unwrap_err(),
        ),
        (
            "step-drop needs reason",
            drop_flight_step(&p, "b2", " ".into(), 190).unwrap_err(),
        ),
        (
            "step-criteria needs reason",
            apply_act(
                &p,
                PlanChange::Criteria {
                    id: "b1".into(),
                    criteria: vec![PlanText("ok".into())],
                    reason: " ".into(),
                },
                PlanActor::Pilot,
                190,
            )
            .unwrap_err(),
        ),
        (
            "plan-objective needs reason",
            apply_act(
                &p,
                PlanChange::Objective {
                    objectives: vec![PlanText("Obj".into())],
                    reason: " ".into(),
                },
                PlanActor::Pilot,
                190,
            )
            .unwrap_err(),
        ),
        (
            "plan-objective needs objectives",
            apply_act(
                &p,
                PlanChange::Objective {
                    objectives: vec![],
                    reason: "why".into(),
                },
                PlanActor::Pilot,
                190,
            )
            .unwrap_err(),
        ),
    ];
    for (expected, err) in cases {
        assert!(
            matches!(&err, StoreError::BadRequest(msg) if msg.contains(expected)),
            "expected {expected:?} in {err:?}"
        );
    }
}
