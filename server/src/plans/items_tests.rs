//! Unit tests for step item answers, place syntax, field matrix, and duplicate guards.

use crate::plans::checks::apply_check_report;
use crate::plans::contract::{
    CheckerItemStatus, CheckerLaterStatus, Plan, PlanActor, PlanAnswerAction, PlanItemAnswer,
    PlanItemDisposition as D, PlanItemEvent, PlanItemKind as K, PlanItemState, PlanState,
    PlanStepState,
};
use crate::plans::items::MAX_PLACES;
use crate::plans::rules::{MAX_TEXT, answer_flight_hold, answer_flight_items, end_flight_step};
use crate::plans::seams::{EndStepDecision, HoldAnswerDecision};
use crate::plans::test_helpers::{
    ans, first_look, item, later_look, single_build_plan, start_check,
};
use crate::store::StoreError;
use std::collections::BTreeMap;

fn plan_with_items(blocking: usize, suggestions: usize) -> Plan {
    let p = start_check(&single_build_plan(None), "build", 120);
    let mut list = Vec::with_capacity(blocking + suggestions);
    for i in 1..=blocking {
        list.push(item(K::Blocking, &format!("Bug {i}"), "ev"));
    }
    for i in 1..=suggestions {
        list.push(item(K::Suggestion, &format!("Note {i}"), "ev"));
    }
    let r = first_look("Items", list, BTreeMap::new());
    apply_check_report(&p, "build", 1, r, 130).unwrap().plan
}

fn ok(plan: &Plan, answers: Vec<PlanItemAnswer>, at: i64) -> Plan {
    answer_flight_items(plan, "build", answers, at).unwrap()
}

fn bad(plan: &Plan, answers: Vec<PlanItemAnswer>, needle: &str) {
    let err = answer_flight_items(plan, "build", answers, 140).unwrap_err();
    assert!(
        matches!(&err, StoreError::BadRequest(m) if m.contains(needle)),
        "expected BadRequest containing {needle:?}, got {err:?}"
    );
}

#[test]
fn pilot_answers_record_places_reasons_and_support_in_history() {
    let base = plan_with_items(2, 2);
    let p1 = ["  src/a.rs:10-20 ", "local://design.md"];
    let p2 = ["Makefile:66", "docs/My Plan.md:12"];
    let p = ok(
        &base,
        vec![
            ans("B1", D::Fixed, &p1, None, None),
            ans("B2", D::Declined, &[], Some("spec requires 404 here"), None),
            ans("S1", D::Actioned, &p2, Some("cleaned up"), None),
            ans("S2", D::Ignored, &[], Some("out of scope"), None),
        ],
        140,
    );
    assert_eq!(p.state, PlanState::Active);

    let it = &p.steps[0].items;
    let h = |i: usize| it[i].history.last().unwrap();
    assert_eq!(it[0].state, PlanItemState::Fixed);
    assert_eq!(h(0).event, PlanItemEvent::Fixed);
    assert_eq!((h(0).by, h(0).look), (PlanActor::Pilot, Some(1)));
    assert_eq!(h(0).places, vec!["src/a.rs:10-20", "local://design.md"]);
    assert_eq!(h(0).text, None);

    assert_eq!(it[1].state, PlanItemState::Declined);
    assert_eq!(h(1).event, PlanItemEvent::Declined);
    assert_eq!(h(1).text.as_deref(), Some("spec requires 404 here"));
    assert!(h(1).places.is_empty());

    assert_eq!(it[2].state, PlanItemState::Actioned);
    assert_eq!(h(2).event, PlanItemEvent::Actioned);
    assert_eq!(h(2).places, vec!["Makefile:66", "docs/My Plan.md:12"]);
    assert_eq!(h(2).text.as_deref(), Some("cleaned up"));

    assert_eq!(it[3].state, PlanItemState::Ignored);
    assert_eq!(h(3).event, PlanItemEvent::Ignored);
    assert_eq!(h(3).text.as_deref(), Some("out of scope"));
    assert!(h(3).places.is_empty());
    assert!(serde_json::to_value(h(3)).unwrap().get("places").is_none());
}

#[test]
fn place_validation_refuses_missing_invalid_syntax_and_limits() {
    let base = plan_with_items(1, 1);
    bad(&base, vec![ans("B1", D::Fixed, &[], None, None)], "B1");
    let blank = vec![ans("S1", D::Actioned, &["   "], None, None)];
    bad(&base, blank, "S1");

    let syntax = [
        "src/a.rs:0",
        "src/a.rs:20-10",
        "src/a.rs:abc",
        "src/a.rs:10:",
    ];
    let syntax2 = [
        ":10",
        "local://",
        "local://:10",
        ".",
        "/",
        "a\nb",
        "src/a.rs\u{2028}:1",
        "src/a.rs\u{2029}",
        "src/a.rs\u{2028}",
        "src/\u{202e}a.rs:1",
        "src/\u{200d}a.rs:1",
        "\u{feff}src/a.rs:1",
    ];
    for p in syntax.into_iter().chain(syntax2) {
        bad(&base, vec![ans("B1", D::Fixed, &[p], None, None)], "B1");
    }

    let too_many = (1..=MAX_PLACES + 1).map(|i| format!("f{i}.rs:1")).collect();
    for places in [too_many, vec!["a".repeat(513)]] {
        let a = PlanItemAnswer {
            item: "B1".into(),
            disposition: D::Fixed,
            places,
            reason: None,
            duplicate_of: None,
        };
        bad(&base, vec![a], "B1");
    }
    let at_cap = "a".repeat(512);
    ok(
        &base,
        vec![ans("B1", D::Fixed, &[at_cap.as_str()], None, None)],
        135,
    );
}

#[test]
fn disposition_field_matrix_and_reason_limits_refuse_invalid_combinations() {
    let base = plan_with_items(2, 1);
    let b2 = vec![ans("B2", D::Fixed, &["src/b.rs:1"], None, None)];
    let base = ok(&base, b2, 135);
    let long = "x".repeat(MAX_TEXT + 1);
    let (p, e): (&[&str], &[&str]) = (&["src/a.rs:1"], &[]);
    let cases = [
        ("B1", D::Declined, e, Some("  "), None),
        ("B1", D::Declined, e, None, None),
        ("S1", D::Ignored, e, None, None),
        ("S1", D::Ignored, e, Some(long.as_str()), None),
        ("S1", D::Ignored, p, Some("x"), None),
        ("B1", D::Declined, p, Some("x"), None),
        ("B1", D::Fixed, p, None, Some("B2")),
        ("B1", D::Declined, e, Some("x"), Some("B2")),
        ("S1", D::Ignored, e, Some("x"), Some("S2")),
        ("B1", D::Duplicate, p, None, Some("B2")),
        ("B1", D::Duplicate, e, Some("same"), Some("B2")),
        ("B1", D::Actioned, p, None, None),
        ("B1", D::Ignored, e, Some("x"), None),
        ("S1", D::Fixed, p, None, None),
        ("S1", D::Declined, e, Some("x"), None),
    ];
    for (id, d, places, reason, dup) in cases {
        bad(&base, vec![ans(id, d, places, reason, dup)], id);
    }
}

#[test]
fn answer_batch_refuses_empty_duplicate_unknown_and_closed_items() {
    let base = plan_with_items(2, 0);
    let b2 = vec![ans("B2", D::Fixed, &["src/b.rs:1"], None, None)];
    let base = ok(&base, b2, 135);
    let b1_a = ans("B1", D::Fixed, &["a.rs:1"], None, None);
    let b1_b = ans("B1", D::Fixed, &["a.rs:2"], None, None);
    for (needle, batch) in [
        ("", vec![]),
        ("B1", vec![b1_a, b1_b]),
        ("B9", vec![ans("B9", D::Fixed, &["a.rs:1"], None, None)]),
        ("B2", vec![ans("B2", D::Fixed, &["a.rs:1"], None, None)]),
    ] {
        bad(&base, batch, needle);
    }
}

#[test]
fn partial_multi_call_answers_and_duplicate_target_guards() {
    let base = plan_with_items(3, 3);
    let dup = |id, t| ans(id, D::Duplicate, &[], None, Some(t));
    bad(&base, vec![dup("S2", "S1")], "S1");

    let p1 = ok(
        &base,
        vec![
            ans("B1", D::Fixed, &["a.rs:1"], None, None),
            ans("S1", D::Actioned, &["a.rs:2"], None, None),
        ],
        136,
    );
    let p2 = ok(&p1, vec![dup("B2", "B1"), dup("S2", "S1")], 137);
    assert_eq!(p2.steps[0].items[1].duplicate_of.as_deref(), Some("B1"));
    assert_eq!(p2.steps[0].items[4].duplicate_of.as_deref(), Some("S1"));

    let p3 = ok(
        &base,
        vec![
            ans("B3", D::Declined, &[], Some("nope"), None),
            ans("S3", D::Actioned, &["s.rs:1"], None, None),
            dup("S2", "S3"),
        ],
        138,
    );
    let bad_dups = [("B1", "B1"), ("B1", "B9"), ("B1", "S1")];
    let bad_dups2 = [("B1", "B3"), ("B1", "B2"), ("S1", "S2")];
    for (id, tgt) in bad_dups.into_iter().chain(bad_dups2) {
        bad(&p3, vec![dup(id, tgt)], tgt);
    }

    let ready = ok(
        &p2,
        vec![
            ans("B3", D::Fixed, &["b3.rs:1"], None, None),
            ans("S3", D::Ignored, &[], Some("skip"), None),
        ],
        139,
    );
    let EndStepDecision::StartCheck { plan: look2, .. } =
        end_flight_step(&ready, "build", "fixed".into(), 140).unwrap()
    else {
        panic!("expected StartCheck");
    };
    let ls = |id: &str, status| CheckerLaterStatus {
        id: id.into(),
        status,
        evidence: "ev".into(),
    };
    let st = vec![
        ls("B1", CheckerItemStatus::StillStanding),
        ls("B3", CheckerItemStatus::Resolved),
    ];
    let r2 = later_look("look 2", st, vec![]);
    let after2 = apply_check_report(&look2, "build", 1, r2, 150)
        .unwrap()
        .plan;
    // Duplicate chains are still refused.
    bad(&after2, vec![dup("B1", "B3")], "B2");

    // Declining a standing item that has duplicates is allowed: plan holds once, and duplicates follow it on approve/refuse.
    let declined = ok(
        &after2,
        vec![ans("B1", D::Declined, &[], Some("wontfix"), None)],
        155,
    );
    let EndStepDecision::HeldForController { plan: held, .. } =
        end_flight_step(&declined, "build", "declining B1".into(), 156).unwrap()
    else {
        panic!("expected HeldForController");
    };
    assert_eq!(held.holds, 1);
    assert!(held.hold.as_ref().unwrap().text.contains("B1"));
    assert!(held.hold.as_ref().unwrap().text.contains("B2"));

    let HoldAnswerDecision::Completed { plan: approved } = answer_flight_hold(
        &held,
        PlanActor::Controller,
        PlanAnswerAction::Approve,
        "agreed".into(),
        1,
        160,
    )
    .unwrap() else {
        panic!("expected Completed on approve");
    };
    assert_eq!(approved.steps[0].items[0].state, PlanItemState::Accepted);
    assert_eq!(approved.steps[0].items[1].state, PlanItemState::Accepted);

    let HoldAnswerDecision::ReturnToPilot { plan: refused } = answer_flight_hold(
        &held,
        PlanActor::Controller,
        PlanAnswerAction::Refuse,
        "fix it".into(),
        1,
        160,
    )
    .unwrap() else {
        panic!("expected ReturnToPilot on refuse");
    };
    assert_eq!(refused.steps[0].items[0].state, PlanItemState::Open);
    assert_eq!(refused.steps[0].items[1].state, PlanItemState::Open);
    assert_eq!(refused.steps[0].items[1].duplicate_of, None);
}

#[test]
fn refused_decline_then_duplicate_still_triggers_recheck_for_prior_fixed_item() {
    let base = plan_with_items(2, 0);
    let answered = ok(
        &base,
        vec![
            ans("B1", D::Fixed, &["src/a.rs:1"], None, None),
            ans("B2", D::Declined, &[], Some("disagree"), None),
        ],
        135,
    );
    let EndStepDecision::HeldForController { plan: held, .. } =
        end_flight_step(&answered, "build", "mixed".into(), 140).unwrap()
    else {
        panic!("expected HeldForController");
    };
    let act = PlanAnswerAction::Refuse;
    let HoldAnswerDecision::ReturnToPilot { plan: refused } =
        answer_flight_hold(&held, PlanActor::Controller, act, "fix B2".into(), 1, 150).unwrap()
    else {
        panic!("expected ReturnToPilot");
    };
    let dup = vec![ans("B2", D::Duplicate, &[], None, Some("B1"))];
    let duped = ok(&refused, dup, 155);
    let EndStepDecision::StartCheck { plan: checking, .. } =
        end_flight_step(&duped, "build", "B2 is dup of B1".into(), 160).unwrap()
    else {
        panic!("expected StartCheck so unverified B1 is checked");
    };
    assert_eq!(checking.steps[0].state, PlanStepState::Checking);
    assert_eq!(checking.steps[0].items[0].state, PlanItemState::Fixed);
    assert_eq!(checking.steps[0].items[1].state, PlanItemState::Duplicate);
}
