use crate::plans::contract::{
    CheckerFirstLookItem, CheckerFirstLookReport, CheckerItemStatus, CheckerLaterLookReport,
    CheckerLaterStatus, CheckerNewBlocking, CheckerReport, CreateFlightPlanRequest,
    NewFlightPlanStep, Plan, PlanActor, PlanAnswerAction, PlanHoldReason, PlanItemAnswer,
    PlanItemDisposition, PlanItemEvent, PlanItemKind, PlanItemState, PlanState, PlanStepKind,
    PlanStepState, PlanText,
};
use crate::plans::rules::{
    answer_flight_hold, end_flight_step, new_flight_plan, start_flight_step,
};
use crate::plans::seams::{
    CheckNextAction, EndStepDecision, HoldAnswerDecision, apply_check_report,
};
use crate::store::StoreError;
use std::collections::BTreeMap;

fn build_step(id: &str, estimate_lines: Option<i64>) -> NewFlightPlanStep {
    NewFlightPlanStep {
        id: id.into(),
        kind: PlanStepKind::Build,
        goal: format!("Build {id}"),
        criteria: vec![PlanText("tests pass".into())],
        estimate_lines,
    }
}

fn single_build_plan(estimate_lines: Option<i64>) -> Plan {
    let req = CreateFlightPlanRequest {
        flight_id: "lark-1".into(),
        base: "main".into(),
        objectives: vec![PlanText("Ship single build".into())],
        tickets: vec![],
        steps: vec![build_step("build", estimate_lines)],
    };
    let p = new_flight_plan(req, 100).unwrap();
    start_flight_step(&p, "build", None, 110).unwrap().plan
}

fn start_check(plan: &Plan, step_id: &str, at: i64) -> Plan {
    match end_flight_step(plan, step_id, "ready".into(), vec![], at).unwrap() {
        EndStepDecision::StartCheck { plan, .. } => plan,
        other => panic!("expected StartCheck, got {other:?}"),
    }
}

fn ans(
    id: &str,
    disposition: PlanItemDisposition,
    reason: Option<&str>,
    dup: Option<&str>,
) -> PlanItemAnswer {
    PlanItemAnswer {
        id: id.into(),
        disposition,
        reason: reason.map(String::from),
        duplicate_of: dup.map(String::from),
    }
}

#[test]
fn single_build_plan_is_allowed_and_review_step_is_refused() {
    let p = single_build_plan(Some(200));
    assert_eq!(p.steps.len(), 1);
    assert_eq!(p.flight_id.as_deref(), Some("lark-1"));

    let bad = CreateFlightPlanRequest {
        flight_id: "lark-1".into(),
        base: "main".into(),
        objectives: vec![PlanText("Bad".into())],
        tickets: vec![],
        steps: vec![NewFlightPlanStep {
            id: "review".into(),
            kind: PlanStepKind::Review,
            goal: "Review".into(),
            criteria: vec![],
            estimate_lines: None,
        }],
    };
    assert!(matches!(
        new_flight_plan(bad, 100),
        Err(StoreError::BadRequest(msg)) if msg.contains("review steps are not part of flight plans")
    ));
}

#[test]
fn first_look_caps_suggestions_at_five() {
    let p = start_check(&single_build_plan(None), "build", 120);
    let items = (1..=6)
        .map(|i| CheckerFirstLookItem {
            kind: PlanItemKind::Suggestion,
            title: format!("S{i}"),
            evidence: "ev".into(),
        })
        .collect();
    let report = CheckerReport::FirstLook(CheckerFirstLookReport {
        summary: "six".into(),
        items,
        estimates: BTreeMap::new(),
    });
    assert!(
        matches!(apply_check_report(&p, "build", report, 130), Err(StoreError::BadRequest(m)) if m.contains("at most 5"))
    );
}

#[test]
fn unanswered_item_refuses_step_end_and_names_it() {
    let p = start_check(&single_build_plan(None), "build", 120);
    let report = CheckerReport::FirstLook(CheckerFirstLookReport {
        summary: "two suggestions".into(),
        items: vec![
            CheckerFirstLookItem {
                kind: PlanItemKind::Suggestion,
                title: "S1".into(),
                evidence: "e1".into(),
            },
            CheckerFirstLookItem {
                kind: PlanItemKind::Suggestion,
                title: "S2".into(),
                evidence: "e2".into(),
            },
        ],
        estimates: BTreeMap::new(),
    });
    let out = apply_check_report(&p, "build", report, 130).unwrap();
    assert_eq!(out.next_action, CheckNextAction::AwaitPilotAnswers);
    let err = end_flight_step(
        &out.plan,
        "build",
        "one".into(),
        vec![ans("S1", PlanItemDisposition::Actioned, None, None)],
        140,
    )
    .unwrap_err();
    assert!(matches!(err, StoreError::BadRequest(msg) if msg.contains("S2")));
}

#[test]
fn suggestions_only_closes_with_no_second_look() {
    let p = start_check(&single_build_plan(None), "build", 120);
    let report = CheckerReport::FirstLook(CheckerFirstLookReport {
        summary: "minor".into(),
        items: vec![
            CheckerFirstLookItem {
                kind: PlanItemKind::Suggestion,
                title: "S1".into(),
                evidence: "e1".into(),
            },
            CheckerFirstLookItem {
                kind: PlanItemKind::Suggestion,
                title: "S2".into(),
                evidence: "e2".into(),
            },
        ],
        estimates: BTreeMap::new(),
    });
    let out = apply_check_report(&p, "build", report, 130).unwrap();
    let dec = end_flight_step(
        &out.plan,
        "build",
        "done".into(),
        vec![
            ans("S1", PlanItemDisposition::Actioned, None, None),
            ans("S2", PlanItemDisposition::Ignored, None, None),
        ],
        140,
    )
    .unwrap();
    match dec {
        EndStepDecision::Completed { plan } => {
            assert_eq!(plan.state, PlanState::Complete);
            assert_eq!(plan.steps[0].looks, Some(1));
            assert_eq!(plan.steps[0].items[0].state, PlanItemState::Actioned);
            assert_eq!(plan.steps[0].items[1].state, PlanItemState::Ignored);
        }
        other => panic!("expected Completed, got {other:?}"),
    }
}

#[test]
fn looks_one_and_two_return_to_pilot_and_look_three_holds_for_controller() {
    let p = start_check(&single_build_plan(None), "build", 120);
    let look1 = apply_check_report(
        &p,
        "build",
        CheckerReport::FirstLook(CheckerFirstLookReport {
            summary: "bug".into(),
            items: vec![
                CheckerFirstLookItem {
                    kind: PlanItemKind::Blocking,
                    title: "Null panic".into(),
                    evidence: "line 5".into(),
                },
                CheckerFirstLookItem {
                    kind: PlanItemKind::Suggestion,
                    title: "Nit".into(),
                    evidence: "line 8".into(),
                },
            ],
            estimates: BTreeMap::new(),
        }),
        130,
    )
    .unwrap();
    assert_eq!(look1.next_action, CheckNextAction::HoldForPilot);
    assert_eq!(look1.plan.state, PlanState::Active);
    assert_eq!(look1.plan.steps[0].state, PlanStepState::Held);

    let EndStepDecision::StartCheck { plan: p2, info: i2 } = end_flight_step(
        &look1.plan,
        "build",
        "fixed B1".into(),
        vec![
            ans("B1", PlanItemDisposition::Fixed, None, None),
            ans("S1", PlanItemDisposition::Ignored, None, None),
        ],
        140,
    )
    .unwrap() else {
        panic!("expected StartCheck");
    };
    assert_eq!(i2.look, 2);

    let look2 = apply_check_report(
        &p2,
        "build",
        CheckerReport::LaterLook(CheckerLaterLookReport {
            summary: "still broken".into(),
            statuses: vec![CheckerLaterStatus {
                id: "B1".into(),
                status: CheckerItemStatus::StillStanding,
                evidence: "panics".into(),
            }],
            new_blocking: vec![],
        }),
        150,
    )
    .unwrap();
    assert_eq!(look2.next_action, CheckNextAction::HoldForPilot);
    assert_eq!(look2.plan.state, PlanState::Active);

    let EndStepDecision::StartCheck { plan: p3, info: i3 } = end_flight_step(
        &look2.plan,
        "build",
        "fixed again".into(),
        vec![ans("B1", PlanItemDisposition::Fixed, None, None)],
        160,
    )
    .unwrap() else {
        panic!("expected StartCheck");
    };
    assert_eq!(i3.look, 3);

    let look3 = apply_check_report(
        &p3,
        "build",
        CheckerReport::LaterLook(CheckerLaterLookReport {
            summary: "new bug".into(),
            statuses: vec![CheckerLaterStatus {
                id: "B1".into(),
                status: CheckerItemStatus::Resolved,
                evidence: "ok".into(),
            }],
            new_blocking: vec![CheckerNewBlocking {
                title: "Overflow".into(),
                evidence: "line 9".into(),
                declared_new: true,
            }],
        }),
        170,
    )
    .unwrap();
    assert_eq!(
        look3.next_action,
        CheckNextAction::HoldForController {
            reason: PlanHoldReason::BlockingStanding
        }
    );
    assert_eq!(look3.plan.state, PlanState::Held);

    assert!(matches!(
        answer_flight_hold(
            &look3.plan,
            PlanActor::Controller,
            PlanAnswerAction::Refuse,
            "no".into(),
            1,
            180
        ),
        Err(StoreError::Conflict(_))
    ));
    let cont = answer_flight_hold(
        &look3.plan,
        PlanActor::Controller,
        PlanAnswerAction::Continue,
        "use checked_add".into(),
        1,
        180,
    )
    .unwrap();
    assert!(
        matches!(cont, HoldAnswerDecision::ReturnToPilot { ref plan } if plan.state == PlanState::Active)
    );

    let HoldAnswerDecision::Completed { plan: done } = answer_flight_hold(
        &look3.plan,
        PlanActor::Controller,
        PlanAnswerAction::Approve,
        "acceptable for now".into(),
        1,
        185,
    )
    .unwrap() else {
        panic!("expected Completed");
    };
    assert_eq!(done.state, PlanState::Complete);
    let b2 = done.steps[0].items.iter().find(|i| i.id == "B2").unwrap();
    assert_eq!(b2.state, PlanItemState::Accepted);
    assert_eq!(b2.history.last().unwrap().event, PlanItemEvent::Accepted);
    assert_eq!(
        b2.history.last().unwrap().text.as_deref(),
        Some("acceptable for now")
    );
}

#[test]
fn declined_blocking_holds_for_controller_and_handles_approve_refuse_and_mixed_fixed() {
    let p = start_check(&single_build_plan(None), "build", 120);
    let look1 = apply_check_report(
        &p,
        "build",
        CheckerReport::FirstLook(CheckerFirstLookReport {
            summary: "two".into(),
            items: vec![
                CheckerFirstLookItem {
                    kind: PlanItemKind::Blocking,
                    title: "B1".into(),
                    evidence: "e1".into(),
                },
                CheckerFirstLookItem {
                    kind: PlanItemKind::Blocking,
                    title: "B2".into(),
                    evidence: "e2".into(),
                },
            ],
            estimates: BTreeMap::new(),
        }),
        130,
    )
    .unwrap();

    assert!(matches!(
        end_flight_step(
            &look1.plan,
            "build",
            "ans".into(),
            vec![
                ans("B1", PlanItemDisposition::Fixed, None, None),
                ans("B2", PlanItemDisposition::Declined, Some("  "), None)
            ],
            140
        ),
        Err(StoreError::BadRequest(_))
    ));

    let EndStepDecision::HeldForController { plan: held, reason } = end_flight_step(
        &look1.plan,
        "build",
        "mixed".into(),
        vec![
            ans("B1", PlanItemDisposition::Fixed, None, None),
            ans(
                "B2",
                PlanItemDisposition::Declined,
                Some("out of scope"),
                None,
            ),
        ],
        140,
    )
    .unwrap() else {
        panic!("expected HeldForController");
    };
    assert_eq!(reason, PlanHoldReason::Declined);
    assert!(matches!(
        answer_flight_hold(
            &held,
            PlanActor::Controller,
            PlanAnswerAction::Continue,
            "go".into(),
            1,
            150
        ),
        Err(StoreError::Conflict(_))
    ));

    let HoldAnswerDecision::ReturnToPilot { plan: refused } = answer_flight_hold(
        &held,
        PlanActor::Controller,
        PlanAnswerAction::Refuse,
        "fix B2".into(),
        1,
        150,
    )
    .unwrap() else {
        panic!("expected ReturnToPilot");
    };
    assert_eq!(refused.steps[0].items[0].state, PlanItemState::Fixed);
    assert_eq!(refused.steps[0].items[1].state, PlanItemState::Open);

    let HoldAnswerDecision::StartCheck {
        plan: approved,
        info,
    } = answer_flight_hold(
        &held,
        PlanActor::Controller,
        PlanAnswerAction::Approve,
        "agreed".into(),
        1,
        150,
    )
    .unwrap()
    else {
        panic!("expected StartCheck");
    };
    assert_eq!(info.look, 2);
    assert_eq!(approved.steps[0].items[1].state, PlanItemState::Accepted);
    assert_eq!(
        approved.steps[0].items[1]
            .history
            .last()
            .unwrap()
            .text
            .as_deref(),
        Some("agreed")
    );
}

#[test]
fn duplicate_validation_blocks_cycles_cross_kind_and_declined_targets() {
    let p = start_check(&single_build_plan(None), "build", 120);
    let look1 = apply_check_report(
        &p,
        "build",
        CheckerReport::FirstLook(CheckerFirstLookReport {
            summary: "items".into(),
            items: vec![
                CheckerFirstLookItem {
                    kind: PlanItemKind::Blocking,
                    title: "B1".into(),
                    evidence: "e1".into(),
                },
                CheckerFirstLookItem {
                    kind: PlanItemKind::Blocking,
                    title: "B2".into(),
                    evidence: "e2".into(),
                },
                CheckerFirstLookItem {
                    kind: PlanItemKind::Suggestion,
                    title: "S1".into(),
                    evidence: "e3".into(),
                },
            ],
            estimates: BTreeMap::new(),
        }),
        130,
    )
    .unwrap();

    assert!(matches!(
        end_flight_step(&look1.plan, "build", "r".into(), vec![ans("B1", PlanItemDisposition::Duplicate, None, Some("S1")), ans("B2", PlanItemDisposition::Fixed, None, None), ans("S1", PlanItemDisposition::Ignored, None, None)], 140),
        Err(StoreError::BadRequest(msg)) if msg.contains("different item kind")
    ));
    assert!(matches!(
        end_flight_step(&look1.plan, "build", "r".into(), vec![ans("B1", PlanItemDisposition::Duplicate, None, Some("B2")), ans("B2", PlanItemDisposition::Duplicate, None, Some("B1")), ans("S1", PlanItemDisposition::Ignored, None, None)], 140),
        Err(StoreError::BadRequest(msg)) if msg.contains("cannot itself be a duplicate")
    ));
    assert!(matches!(
        end_flight_step(&look1.plan, "build", "r".into(), vec![ans("B1", PlanItemDisposition::Declined, Some("nope"), None), ans("B2", PlanItemDisposition::Duplicate, None, Some("B1")), ans("S1", PlanItemDisposition::Ignored, None, None)], 140),
        Err(StoreError::BadRequest(msg)) if msg.contains("cannot be declined or ignored")
    ));
}
