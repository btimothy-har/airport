//! Unit tests for check lifecycle, report validation, and retries.

use crate::plans::checks::{
    apply_check_failure, apply_check_report, record_check_started, record_check_tree,
};
use crate::plans::contract::{
    CheckerItemStatus, CheckerLaterStatus, CheckerNewBlocking, CreateFlightPlanRequest,
    PlanHoldReason, PlanItemDisposition, PlanItemKind, PlanState, PlanStepState, PlanText,
};
use crate::plans::rules::{
    MAX_TEXT, answer_flight_items, end_flight_step, new_flight_plan, start_flight_step,
};
use crate::plans::seams::{CheckFailureKind, CheckNextAction, EndStepDecision};
use crate::plans::test_helpers::{
    ans, build_step, design_step, first_look, item, later_look, single_build_plan, start_check,
};
use crate::store::StoreError;
use std::collections::BTreeMap;

#[test]
fn first_look_report_refuses_invalid_shapes_and_text_limits() {
    let req = CreateFlightPlanRequest {
        flight_id: airport_protocol::FlightId::new("fl_0000000000000001"),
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
        flight_id: airport_protocol::FlightId::new("fl_0000000000000001"),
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

    let answered = answer_flight_items(
        &out1.plan,
        "design",
        vec![ans(
            "B1",
            PlanItemDisposition::Fixed,
            &["doc.md:10"],
            None,
            None,
        )],
        135,
    )
    .unwrap();
    let EndStepDecision::StartCheck { plan: p2, .. } =
        end_flight_step(&answered, "design", "clarified".into(), 140).unwrap()
    else {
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
fn a_recorded_checker_start_leaves_the_time_the_check_began() {
    let plan = start_check(&single_build_plan(None), "build", 120);

    let plan = record_check_started(
        &plan,
        "build",
        "/tmp/res.json".into(),
        airport_protocol::AgentId::new("ag_0000000000000001"),
    )
    .unwrap();

    assert_eq!(plan.steps[0].check_state.as_ref().unwrap().started_at, 120);
}

#[test]
fn mixed_check_failure_retries_once_then_holds_with_truthful_text() {
    let plan = start_check(&single_build_plan(None), "build", 120);
    let plan = record_check_tree(&plan, "build", "p1".into(), "tree-abc".into()).unwrap();
    let plan = record_check_started(
        &plan,
        "build",
        "/tmp/res.json".into(),
        airport_protocol::AgentId::new("ag_0000000000000001"),
    )
    .unwrap();
    assert_eq!(
        plan.steps[0].check_state.as_ref().unwrap().tree.as_deref(),
        Some("tree-abc")
    );
    assert!(plan.steps[0].checker_agent_id.is_some());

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
    assert_eq!(out1.plan.steps[0].checker_agent_id, None);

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
        text.contains("files in the working copy changed during the check"),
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
    let answered = answer_flight_items(
        &out1.plan,
        "build",
        vec![
            ans(
                "B1",
                PlanItemDisposition::Fixed,
                &["src/a.rs:1"],
                None,
                None,
            ),
            ans(
                "S1",
                PlanItemDisposition::Ignored,
                &[],
                Some("out of scope"),
                None,
            ),
        ],
        135,
    )
    .unwrap();
    let EndStepDecision::StartCheck { plan: p2, .. } =
        end_flight_step(&answered, "build", "fixed".into(), 140).unwrap()
    else {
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
            "more than 50 new blocking items",
            later_look(
                "ok",
                vec![CheckerLaterStatus {
                    id: "B1".into(),
                    status: CheckerItemStatus::Resolved,
                    evidence: "ok".into(),
                }],
                vec![
                    CheckerNewBlocking {
                        title: "New bug".into(),
                        evidence: "ev".into(),
                        declared_new: true,
                    };
                    51
                ],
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
