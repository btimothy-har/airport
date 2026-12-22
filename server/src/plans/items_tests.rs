//! Tests for item answer invariants, duplicate soundness, later-look validation, ended-plan guards, and Held-step placement.

use crate::plans::contract::{
    CheckerFirstLookItem, CheckerFirstLookReport, CheckerItemStatus, CheckerLaterLookReport,
    CheckerLaterStatus, CheckerNewBlocking, CheckerReport, CreateFlightPlanRequest,
    NewFlightPlanStep, Plan, PlanActor, PlanAnswerAction, PlanItemAnswer, PlanItemDisposition,
    PlanItemKind, PlanState, PlanStepKind, PlanText,
};
use crate::plans::rules::{
    add_flight_step, answer_flight_hold, end_flight_step, new_flight_plan, start_flight_step,
};
use crate::plans::seams::{
    CheckFailureKind, EndStepDecision, HoldAnswerDecision, apply_check_failure, apply_check_report,
};
use crate::store::StoreError;
use std::collections::BTreeMap;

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

fn open_single_build() -> Plan {
    let req = CreateFlightPlanRequest {
        flight_id: "lark-edge".into(),
        base: "main".into(),
        objectives: vec![PlanText("Ship".into())],
        tickets: vec![],
        steps: vec![NewFlightPlanStep {
            id: "build".into(),
            kind: PlanStepKind::Build,
            goal: "Build".into(),
            criteria: vec![PlanText("tests pass".into())],
            estimate_lines: None,
        }],
    };
    start_flight_step(&new_flight_plan(req, 100).unwrap(), "build", None, 110)
        .unwrap()
        .plan
}

fn start_check(plan: &Plan, at: i64) -> Plan {
    let EndStepDecision::StartCheck { plan, .. } =
        end_flight_step(plan, "build", "ready".into(), vec![], at).unwrap()
    else {
        panic!("expected StartCheck");
    };
    plan
}

#[test]
fn blocking_cannot_be_ignored_or_actioned_and_suggestion_cannot_be_fixed_or_declined() {
    let p = start_check(&open_single_build(), 120);
    let look1 = apply_check_report(
        &p,
        "build",
        CheckerReport::FirstLook(CheckerFirstLookReport {
            summary: "mixed".into(),
            items: vec![
                CheckerFirstLookItem {
                    kind: PlanItemKind::Blocking,
                    title: "B1".into(),
                    evidence: "e1".into(),
                },
                CheckerFirstLookItem {
                    kind: PlanItemKind::Suggestion,
                    title: "S1".into(),
                    evidence: "e2".into(),
                },
            ],
            estimates: BTreeMap::new(),
        }),
        130,
    )
    .unwrap();

    let cases = [
        vec![
            ans("B1", PlanItemDisposition::Ignored, None, None),
            ans("S1", PlanItemDisposition::Ignored, None, None),
        ],
        vec![
            ans("B1", PlanItemDisposition::Actioned, None, None),
            ans("S1", PlanItemDisposition::Ignored, None, None),
        ],
        vec![
            ans("B1", PlanItemDisposition::Fixed, None, None),
            ans("S1", PlanItemDisposition::Fixed, None, None),
        ],
        vec![
            ans("B1", PlanItemDisposition::Fixed, None, None),
            ans("S1", PlanItemDisposition::Declined, Some("why"), None),
        ],
    ];
    for case in cases {
        assert!(matches!(
            end_flight_step(&look1.plan, "build", "ans".into(), case, 140),
            Err(StoreError::BadRequest(msg)) if msg.contains("must be answered")
        ));
    }
}

#[test]
fn refused_decline_then_duplicate_of_fixed_item_still_triggers_recheck() {
    let p = start_check(&open_single_build(), 120);
    let look1 = apply_check_report(
        &p,
        "build",
        CheckerReport::FirstLook(CheckerFirstLookReport {
            summary: "two blockers".into(),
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

    let EndStepDecision::HeldForController { plan: held, .. } = end_flight_step(
        &look1.plan,
        "build",
        "mixed".into(),
        vec![
            ans("B1", PlanItemDisposition::Fixed, None, None),
            ans("B2", PlanItemDisposition::Declined, Some("skip"), None),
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
        "must address B2".into(),
        1,
        150,
    )
    .unwrap() else {
        panic!("expected ReturnToPilot");
    };
    assert_eq!(refused.state, PlanState::Active);
    assert!(refused.hold.is_none());

    // Answering B2 as duplicate of already-Fixed B1 must still launch look 2 for B1 (never complete unverified).
    let dec = end_flight_step(
        &refused,
        "build",
        "B2 is duplicate of B1".into(),
        vec![ans("B2", PlanItemDisposition::Duplicate, None, Some("B1"))],
        160,
    )
    .unwrap();
    assert!(matches!(dec, EndStepDecision::StartCheck { info, .. } if info.look == 2));
}

#[test]
fn blocking_duplicate_of_resolved_item_is_refused() {
    let p = start_check(&open_single_build(), 120);
    let look1 = apply_check_report(
        &p,
        "build",
        CheckerReport::FirstLook(CheckerFirstLookReport {
            summary: "one".into(),
            items: vec![CheckerFirstLookItem {
                kind: PlanItemKind::Blocking,
                title: "B1".into(),
                evidence: "e1".into(),
            }],
            estimates: BTreeMap::new(),
        }),
        130,
    )
    .unwrap();
    let EndStepDecision::StartCheck { plan: p2, .. } = end_flight_step(
        &look1.plan,
        "build",
        "fixed".into(),
        vec![ans("B1", PlanItemDisposition::Fixed, None, None)],
        140,
    )
    .unwrap() else {
        panic!("expected StartCheck");
    };
    let look2 = apply_check_report(
        &p2,
        "build",
        CheckerReport::LaterLook(CheckerLaterLookReport {
            summary: "resolved B1, new B2".into(),
            statuses: vec![CheckerLaterStatus {
                id: "B1".into(),
                status: CheckerItemStatus::Resolved,
                evidence: "ok".into(),
            }],
            new_blocking: vec![CheckerNewBlocking {
                title: "B2".into(),
                evidence: "e2".into(),
                declared_new: true,
            }],
        }),
        150,
    )
    .unwrap();
    assert!(matches!(
        end_flight_step(&look2.plan, "build", "dup".into(), vec![ans("B2", PlanItemDisposition::Duplicate, None, Some("B1"))], 160),
        Err(StoreError::BadRequest(msg)) if msg.contains("must be fixed and pending verification")
    ));
}

#[test]
fn later_look_validation_and_ended_plan_guard_and_held_placement() {
    let p = start_check(&open_single_build(), 120);
    // LaterLook at look 1 is refused.
    assert!(matches!(
        apply_check_report(&p, "build", CheckerReport::LaterLook(CheckerLaterLookReport { summary: "x".into(), statuses: vec![], new_blocking: vec![] }), 125),
        Err(StoreError::BadRequest(m)) if m.contains("first-look")
    ));

    // Ended plan refuses check report and check failure.
    let mut ended = p.clone();
    ended.state = PlanState::Ended;
    assert!(matches!(
        apply_check_report(
            &ended,
            "build",
            CheckerReport::FirstLook(CheckerFirstLookReport {
                summary: "ok".into(),
                items: vec![],
                estimates: BTreeMap::new()
            }),
            126
        ),
        Err(StoreError::Conflict(_))
    ));
    assert!(matches!(
        apply_check_failure(
            &ended,
            "build",
            CheckFailureKind::Crashed,
            "boom".into(),
            126
        ),
        Err(StoreError::Conflict(_))
    ));

    // Adding a step while current step is Held places it AFTER the held step.
    let look1 = apply_check_report(
        &p,
        "build",
        CheckerReport::FirstLook(CheckerFirstLookReport {
            summary: "bug".into(),
            items: vec![CheckerFirstLookItem {
                kind: PlanItemKind::Blocking,
                title: "B1".into(),
                evidence: "e1".into(),
            }],
            estimates: BTreeMap::new(),
        }),
        130,
    )
    .unwrap();
    let added = add_flight_step(
        &look1.plan,
        NewFlightPlanStep {
            id: "b2".into(),
            kind: PlanStepKind::Build,
            goal: "B2".into(),
            criteria: vec![PlanText("ok".into())],
            estimate_lines: None,
        },
        None,
        "follow-up".into(),
        135,
    )
    .unwrap();
    assert_eq!(
        added
            .steps
            .iter()
            .map(|s| s.id.as_str())
            .collect::<Vec<_>>(),
        vec!["build", "b2"]
    );

    // Look 2 validation: omitted status, unknown status, declared_new=false, and FirstLook on look 2 all refused.
    let EndStepDecision::StartCheck { plan: p2, .. } = end_flight_step(
        &look1.plan,
        "build",
        "fixed".into(),
        vec![ans("B1", PlanItemDisposition::Fixed, None, None)],
        140,
    )
    .unwrap() else {
        panic!("expected StartCheck");
    };
    assert!(matches!(
        apply_check_report(&p2, "build", CheckerReport::FirstLook(CheckerFirstLookReport { summary: "x".into(), items: vec![], estimates: BTreeMap::new() }), 145),
        Err(StoreError::BadRequest(m)) if m.contains("later-look")
    ));
    assert!(matches!(
        apply_check_report(&p2, "build", CheckerReport::LaterLook(CheckerLaterLookReport { summary: "x".into(), statuses: vec![], new_blocking: vec![] }), 145),
        Err(StoreError::BadRequest(m)) if m.contains("omitted status")
    ));
    assert!(matches!(
        apply_check_report(&p2, "build", CheckerReport::LaterLook(CheckerLaterLookReport {
            summary: "x".into(),
            statuses: vec![CheckerLaterStatus { id: "B1".into(), status: CheckerItemStatus::Resolved, evidence: "ok".into() }],
            new_blocking: vec![CheckerNewBlocking { title: "N".into(), evidence: "e".into(), declared_new: false }],
        }), 145),
        Err(StoreError::BadRequest(m)) if m.contains("declared_new")
    ));
}
