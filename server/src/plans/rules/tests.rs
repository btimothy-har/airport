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
        flight_id: airport_protocol::FlightId::new("fl_0000000000000001"),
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

    let err = end_flight_step(&outcome.plan, "build", "done".into(), 140).unwrap_err();
    assert!(matches!(err, StoreError::BadRequest(msg) if msg.contains("S1")));

    let answered = answer_flight_items(
        &outcome.plan,
        "build",
        vec![ans(
            "S1",
            PlanItemDisposition::Ignored,
            &[],
            Some("not needed"),
            None,
        )],
        145,
    )
    .unwrap();
    let end = end_flight_step(&answered, "build", "ignored".into(), 150).unwrap();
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
        flight_id: airport_protocol::FlightId::new("fl_0000000000000001"),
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
fn move_flight_step_reorders_pending_steps() {
    let req = CreateFlightPlanRequest {
        flight_id: airport_protocol::FlightId::new("fl_0000000000000001"),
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
        flight_id: airport_protocol::FlightId::new("fl_0000000000000001"),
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

fn crash2(p: &Plan, step: &str, at: i64) -> Plan {
    use crate::plans::{checks::apply_check_failure as f, seams::CheckFailureKind::Crashed as C};
    let r = f(p, step, 1, C, "1".into(), at).unwrap().plan;
    f(&r, step, 2, C, "2".into(), at + 1).unwrap().plan
}

fn rep1(p: &Plan, step: &str, kinds: &[PlanItemKind], at: i64) -> Plan {
    let list = kinds.iter().map(|&k| item(k, "t", "e")).collect();
    let r = first_look("r", list, BTreeMap::new());
    apply_check_report(p, step, 1, r, at).unwrap().plan
}

fn end_plan(p: &Plan, step: &str, at: i64) -> Plan {
    match end_flight_step(p, step, "done".into(), at).unwrap() {
        EndStepDecision::Completed { plan }
        | EndStepDecision::HeldForController { plan, .. }
        | EndStepDecision::StartCheck { plan, .. } => plan,
    }
}

fn hold_plan(p: &Plan, act: PlanAnswerAction, at: i64) -> Plan {
    match answer_flight_hold(p, PlanActor::Controller, act, "ok".into(), p.holds, at).unwrap() {
        HoldAnswerDecision::Active { plan }
        | HoldAnswerDecision::ReturnToPilot { plan }
        | HoldAnswerDecision::Completed { plan }
        | HoldAnswerDecision::StartCheck { plan, .. } => plan,
    }
}

#[test]
fn answer_flight_items_rejects_wrong_plan_and_step_states_and_unchecked_steps() {
    use PlanItemDisposition as D;
    let mut r = build_step("r", None);
    (r.kind, r.criteria) = (PlanStepKind::Research, vec![]);
    let req = CreateFlightPlanRequest {
        flight_id: airport_protocol::FlightId::new("fl_0000000000000001"),
        base: "main".into(),
        objectives: vec![PlanText("Obj".into())],
        tickets: vec![],
        steps: vec![r, build_step("b1", None), build_step("b2", None)],
    };
    let a = vec![ans("B1", D::Fixed, &["a.rs:1"], None, None)];
    let filed = new_flight_plan(req, 100).unwrap();
    let on_r = start_flight_step(&filed, "r", None, 110).unwrap().plan;
    let after_r = end_plan(&on_r, "r", 120);
    let dropped = drop_flight_step(&after_r, "b2", "skip".into(), 126).unwrap();
    let b1_open = start_flight_step(&dropped, "b1", None, 130).unwrap().plan;
    let b1_chk = start_check(&b1_open, "b1", 135);
    let held = crash2(&b1_chk, "b1", 139);
    let complete = rep1(&b1_chk, "b1", &[], 142);
    let stop = PlanChange::Stop { reason: "x".into() };
    let ended = apply_act(&b1_open, stop, PlanActor::Person, 144).unwrap();

    let chk = |p: &Plan, s| answer_flight_items(p, s, a.clone(), 150);
    assert!(matches!(chk(&on_r, "r"), Err(StoreError::BadRequest(_))));
    let s1 = [(&filed, "b1"), (&after_r, "r"), (&dropped, "b2")];
    let s2 = [(&b1_chk, "b1"), (&held, "b1"), (&complete, "b1")];
    for (p, s) in s1.into_iter().chain(s2).chain([(&ended.plan, "b1")]) {
        assert!(matches!(chk(p, s), Err(StoreError::Conflict(_))), "{s}");
    }
}

#[test]
fn end_step_holds_on_declined_and_rechecks_fixed_after_checker_failure() {
    use {PlanAnswerAction::Continue, PlanItemDisposition as D, PlanItemKind::Blocking as B};
    let p = start_check(&single_build_plan(None), "build", 120);
    let p = rep1(&p, "build", &[B, B], 130);
    let put = |p: &Plan, v, t| answer_flight_items(p, "build", v, t).unwrap();
    let end = |p: &Plan, t| end_flight_step(p, "build", "done".into(), t);
    let fix = |id, pl| ans(id, D::Fixed, &[pl], None, None);
    let partial = put(&p, vec![fix("B1", "a.rs:1")], 134);
    assert!(matches!(end(&partial, 135), Err(StoreError::BadRequest(m)) if m.contains("B2")));
    let d1 = ans("B1", D::Declined, &[], Some("why"), None);
    assert!(matches!(
        end(&put(&p, vec![d1, fix("B2", "b.rs:5")], 135), 140).unwrap(),
        EndStepDecision::HeldForController { plan: h, reason: PlanHoldReason::Declined }
            if h.state == PlanState::Held && h.hold.as_ref().unwrap().step.as_deref() == Some("build")
    ));
    let look2 = end_plan(&put(&partial, vec![fix("B2", "b.rs:2")], 136), "build", 140);
    assert!(look2.steps[0].state == PlanStepState::Checking && look2.steps[0].looks == Some(2));
    let resumed = hold_plan(&crash2(&look2, "build", 144), Continue, 150);
    assert!(resumed.steps[0].looks == Some(1) && resumed.steps[0].state == PlanStepState::Open);
    assert!(matches!(
        end(&resumed, 155).unwrap(),
        EndStepDecision::StartCheck { plan: r, info } if info.look == 2 && r.steps[0].looks == Some(2)
    ));
}

fn later_report(p: &Plan, status: crate::plans::contract::CheckerItemStatus, at: i64) -> Plan {
    use crate::plans::{contract::CheckerLaterStatus as Ls, test_helpers::later_look};
    let mut st = Vec::new();
    for i in &p.steps[0].items {
        if i.kind == PlanItemKind::Blocking && i.state == PlanItemState::Fixed {
            st.push(Ls {
                id: i.id.clone(),
                status,
                evidence: "e".into(),
            });
        }
    }
    let r = later_look("l", st, vec![]);
    apply_check_report(p, "build", 1, r, at).unwrap().plan
}

#[test]
fn step_lifecycle_orders_preserve_item_and_hold_invariants() {
    use crate::plans::contract::{CheckerItemStatus, PlanItem, PlanItemEvent as E};
    use crate::plans::items::is_item_open;
    use {PlanAnswerAction as A, PlanItemDisposition as D, PlanItemKind as K, PlanItemState as S};
    fn check_invariants(plan: &Plan, tag: &str) {
        let (st, items) = (&plan.steps[0], &plan.steps[0].items);
        let has = |f: fn(&PlanItem) -> bool| items.iter().any(f);
        if st.state == PlanStepState::Completed {
            assert!(!has(is_item_open), "{tag}: open on complete");
            assert!(items.is_empty() || has(|i| i.kind != K::Suggestion) || st.looks == Some(1));
        }
        if st.state == PlanStepState::Checking {
            assert!(!has(|i| is_item_open(i) || i.state == S::Declined), "{tag}");
        }
        for it in items {
            if it.state == S::Duplicate {
                let id = it.duplicate_of.as_deref().unwrap();
                let t = items.iter().find(|o| o.id == id).unwrap();
                let bad = matches!(t.state, S::Open | S::Declined | S::Ignored | S::Duplicate)
                    || (it.kind == K::Suggestion && matches!(t.state, S::Fixed | S::StillStanding));
                assert!(t.kind == it.kind && !bad, "{tag}: dup {:?}", t.state);
            }
            for h in it.history.iter().filter(|h| h.by == PlanActor::Pilot) {
                let txt = h.text.as_deref().unwrap_or("").trim();
                match h.event {
                    E::Fixed | E::Actioned => assert!(!h.places.is_empty(), "{tag}"),
                    E::Declined | E::Ignored => assert!(!txt.is_empty(), "{tag}"),
                    E::Duplicate => assert_eq!(h.text, it.duplicate_of, "{tag}"),
                    _ => {}
                }
            }
        }
        assert_eq!(plan.state == PlanState::Held, plan.hold.is_some(), "{tag}");
        if let Some(h) = &plan.hold {
            if h.reason == PlanHoldReason::Declined {
                assert!(has(|i| i.kind == K::Blocking && i.state == S::Declined));
            } else if h.reason == PlanHoldReason::BlockingStanding {
                assert!(st.looks >= Some(3) && has(|i| i.kind == K::Blocking && is_item_open(i)));
            }
        }
    }

    let seqs = [
        "end clean",
        "end sug act:S1 end",
        "end block fix:B1 dup:B2:B1 ign:S1 end resolve",
        "end block dec:B1 fix:B2 ign:S1 end refuse dec:B1 end approve resolve",
        "end block fix:B1 dup:B2:B1 ign:S1 end stand fix:B1 end stand continue fix:B1 end stand approve",
        "end block fix:B1 fix:B2 act:S1 end fail continue end resolve",
    ];
    let one = |p: &Plan, a, at| answer_flight_items(p, "build", vec![a], at).unwrap();
    let blk = [K::Blocking, K::Blocking, K::Suggestion];

    for script in seqs {
        let (mut p, mut at) = (single_build_plan(None), 120);
        check_invariants(&p, script);
        for tok in script.split_whitespace() {
            at += 10;
            let mut parts = tok.split(':');
            p = match (parts.next().unwrap(), parts.next(), parts.next()) {
                ("end", _, _) => end_plan(&p, "build", at),
                ("clean", _, _) => rep1(&p, "build", &[], at),
                ("sug", _, _) => rep1(&p, "build", &[K::Suggestion], at),
                ("block", _, _) => rep1(&p, "build", &blk, at),
                ("resolve", _, _) => later_report(&p, CheckerItemStatus::Resolved, at),
                ("stand", _, _) => later_report(&p, CheckerItemStatus::StillStanding, at),
                ("fail", _, _) => crash2(&p, "build", at),
                ("fix", Some(id), _) => one(&p, ans(id, D::Fixed, &["a.rs:1"], None, None), at),
                ("act", Some(id), _) => one(&p, ans(id, D::Actioned, &["a.rs:1"], None, None), at),
                ("dec", Some(id), _) => one(&p, ans(id, D::Declined, &[], Some("why"), None), at),
                ("ign", Some(id), _) => one(&p, ans(id, D::Ignored, &[], Some("skip"), None), at),
                ("dup", Some(id), t) => one(&p, ans(id, D::Duplicate, &[], None, t), at),
                ("approve", _, _) => hold_plan(&p, A::Approve, at),
                ("refuse", _, _) => hold_plan(&p, A::Refuse, at),
                ("continue", _, _) => hold_plan(&p, A::Continue, at),
                _ => panic!("unknown op {tok}"),
            };
            check_invariants(&p, script);
        }
        assert_eq!(p.state, PlanState::Complete, "{script}: did not complete");
    }
}
