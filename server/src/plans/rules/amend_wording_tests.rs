//! Unit tests for renamed plan-edit operation names in amendment refusal messages.

use super::*;
use crate::plans::contract::{
    CreateFlightPlanRequest, NewFlightPlanStep, PlanActor, PlanStepKind, PlanText,
};
use crate::plans::test_helpers::{build_step, design_step};
use crate::store::StoreError;

fn multi_step_plan() -> Plan {
    let req = CreateFlightPlanRequest {
        flight_id: airport_protocol::FlightId::new("fl_0000000000000001"),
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
