use crate::plans::contract::{
    CheckerFirstLookItem, CheckerFirstLookReport, CheckerReport, CreateFlightPlanRequest,
    NewFlightPlanStep, Plan, PlanActor, PlanAnswerAction, PlanHoldReason, PlanItemKind, PlanState,
    PlanStepKind, PlanStepPatch, PlanStepState, PlanText,
};
use crate::plans::rules::{
    add_flight_step, answer_flight_hold, drop_flight_step, end_flight_step, move_flight_step,
    new_flight_plan, start_flight_step,
};
use crate::plans::seams::{
    CheckFailureKind, CheckNextAction, EndStepDecision, HoldAnswerDecision, SizeNotice,
    apply_check_failure, apply_check_report, check_start_info, record_check_started,
    record_step_patch,
};
use crate::plans::store::{
    PlanOwner, create_flight_plan, get_plan_by_flight, get_plan_item, update_flight_plan,
};
use crate::store::{Store, StoreConfig, StoreError};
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

fn start_check(plan: &Plan, step_id: &str, at: i64) -> Plan {
    match end_flight_step(plan, step_id, "ready".into(), vec![], at).unwrap() {
        EndStepDecision::StartCheck { plan, .. } => plan,
        other => panic!("expected StartCheck, got {other:?}"),
    }
}

#[test]
fn check_failure_and_patch_change_retry_once_then_hold_for_controller() {
    let req = CreateFlightPlanRequest {
        flight_id: "lark-1".into(),
        base: "main".into(),
        objectives: vec![PlanText("Ship".into())],
        tickets: vec![],
        steps: vec![build_step("build", None)],
    };
    let p = start_flight_step(&new_flight_plan(req, 100).unwrap(), "build", None, 110)
        .unwrap()
        .plan;
    let p = start_check(&p, "build", 120);
    let p = record_check_started(
        &p,
        "build",
        "term-1".into(),
        "/tmp/r.json".into(),
        "pid-1".into(),
        125,
    )
    .unwrap();

    let retry = apply_check_failure(
        &p,
        "build",
        CheckFailureKind::PatchChanged,
        "edited".into(),
        130,
    )
    .unwrap();
    assert_eq!(
        retry.next_action,
        CheckNextAction::RetryCheck { attempt: 2 }
    );
    assert_eq!(retry.plan.state, PlanState::Active);
    assert_eq!(retry.plan.steps[0].check_state.as_ref().unwrap().attempt, 2);

    let held = apply_check_failure(
        &retry.plan,
        "build",
        CheckFailureKind::PatchChanged,
        "edited again".into(),
        140,
    )
    .unwrap();
    assert_eq!(
        held.next_action,
        CheckNextAction::HoldForController {
            reason: PlanHoldReason::CheckerFailed
        }
    );
    assert_eq!(held.plan.state, PlanState::Held);

    let resumed = answer_flight_hold(
        &held.plan,
        PlanActor::Controller,
        PlanAnswerAction::Continue,
        "stop editing".into(),
        1,
        150,
    )
    .unwrap();
    let HoldAnswerDecision::Active { plan: resumed } = resumed else {
        panic!("expected Active on CheckerFailed Continue");
    };
    assert_eq!(resumed.state, PlanState::Active);
    assert!(resumed.hold.is_none());
    assert_eq!(resumed.steps[0].state, PlanStepState::Open);
    assert_eq!(resumed.steps[0].looks, None);
    let retried = start_check(&resumed, "build", 160);
    assert_eq!(check_start_info(&retried, "build").unwrap().look, 1);
}

#[test]
fn last_build_marks_whole_change_and_size_notice_respects_ratio_and_floor() {
    let req = CreateFlightPlanRequest {
        flight_id: "lark-2".into(),
        base: "main".into(),
        objectives: vec![PlanText("Two builds".into())],
        tickets: vec![],
        steps: vec![build_step("b1", Some(100)), build_step("b2", Some(200))],
    };
    let p = start_flight_step(&new_flight_plan(req, 100).unwrap(), "b1", None, 110)
        .unwrap()
        .plan;
    let p = start_check(&p, "b1", 120);
    assert!(!check_start_info(&p, "b1").unwrap().whole_change);

    let (_, n_under_floor) = record_step_patch(
        &p,
        "b1",
        PlanStepPatch {
            patch_id: "p1".into(),
            tree: None,
            added: 150,
            deleted: 49,
            file: "b1.patch".into(),
        },
    )
    .unwrap();
    assert_eq!(n_under_floor, None);

    let (_, n_over) = record_step_patch(
        &p,
        "b1",
        PlanStepPatch {
            patch_id: "p1".into(),
            tree: Some("t1".into()),
            added: 150,
            deleted: 50,
            file: "b1.patch".into(),
        },
    )
    .unwrap();
    assert_eq!(
        n_over,
        Some(SizeNotice {
            step_id: "b1".into(),
            estimate_lines: 100,
            actual_lines: 200
        })
    );

    let (_, n_exact) = record_step_patch(
        &p,
        "b2",
        PlanStepPatch {
            patch_id: "p2".into(),
            tree: None,
            added: 200,
            deleted: 100,
            file: "b2.patch".into(),
        },
    )
    .unwrap();
    assert_eq!(n_exact, None);

    let (_, n_one_over) = record_step_patch(
        &p,
        "b2",
        PlanStepPatch {
            patch_id: "p2".into(),
            tree: None,
            added: 201,
            deleted: 100,
            file: "b2.patch".into(),
        },
    )
    .unwrap();
    assert_eq!(
        n_one_over,
        Some(SizeNotice {
            step_id: "b2".into(),
            estimate_lines: 200,
            actual_lines: 301
        })
    );

    let p_pass = apply_check_report(
        &p,
        "b1",
        CheckerReport::FirstLook(CheckerFirstLookReport {
            summary: "ok".into(),
            items: vec![],
            estimates: BTreeMap::new(),
        }),
        130,
    )
    .unwrap()
    .plan;
    let p_b2_chk = start_check(
        &start_flight_step(&p_pass, "b2", None, 140).unwrap().plan,
        "b2",
        150,
    );
    assert!(check_start_info(&p_b2_chk, "b2").unwrap().whole_change);

    let p_added = add_flight_step(
        &p_pass,
        build_step("b3", None),
        Some("b2".into()),
        "extra".into(),
        141,
    )
    .unwrap();
    let p_dropped = drop_flight_step(&p_added, "b3", "not needed".into(), 142).unwrap();
    assert_eq!(p_dropped.steps[2].state, PlanStepState::Dropped);
}

#[test]
fn passing_design_check_records_estimates_onto_matching_build_steps() {
    let req = CreateFlightPlanRequest {
        flight_id: "lark-3".into(),
        base: "main".into(),
        objectives: vec![PlanText("Design then build".into())],
        tickets: vec![],
        steps: vec![
            NewFlightPlanStep {
                id: "design".into(),
                kind: PlanStepKind::Design,
                goal: "Design".into(),
                criteria: vec![PlanText("clear".into())],
                estimate_lines: None,
            },
            build_step("seam", None),
        ],
    };
    let p = start_flight_step(&new_flight_plan(req, 100).unwrap(), "design", None, 110)
        .unwrap()
        .plan;
    let p = start_check(&p, "design", 120);
    let mut estimates = BTreeMap::new();
    estimates.insert("build:seam".into(), 250);
    let out = apply_check_report(
        &p,
        "design",
        CheckerReport::FirstLook(CheckerFirstLookReport {
            summary: "ok".into(),
            items: vec![],
            estimates,
        }),
        130,
    )
    .unwrap();
    assert_eq!(out.next_action, CheckNextAction::Completed);
    assert_eq!(out.plan.steps[1].estimate_lines, Some(250));
}

#[test]
fn flight_plan_store_keys_by_tower_and_flight_and_fetches_item_by_id() {
    let home = std::env::temp_dir().join(format!(
        "airport-plan-flight-store-{}-{}",
        std::process::id(),
        crate::store::now_ms()
    ));
    std::fs::create_dir_all(&home).unwrap();
    let store =
        Store::open_for_test(&home.join("airport.db"), &home, StoreConfig::default()).unwrap();
    let (tx, _) = tokio::sync::broadcast::channel(16);

    let owner_t1 = PlanOwner {
        tower_id: Some("t1".into()),
        flight_id: Some("lark-1".into()),
        terminal_key: Some("p1".into()),
    };
    let owner_t2 = PlanOwner {
        tower_id: Some("t2".into()),
        flight_id: Some("lark-1".into()),
        terminal_key: Some("p2".into()),
    };
    let req = || CreateFlightPlanRequest {
        flight_id: "lark-1".into(),
        base: "main".into(),
        objectives: vec![PlanText("Ship".into())],
        tickets: vec![],
        steps: vec![build_step("build", None)],
    };

    let wrong_owner = PlanOwner {
        tower_id: Some("t1".into()),
        flight_id: Some("other-9".into()),
        terminal_key: Some("p9".into()),
    };
    assert!(matches!(
        create_flight_plan(&store, &tx, req(), wrong_owner, true, |_| true),
        Err(StoreError::Forbidden(_))
    ));

    let p1 = create_flight_plan(&store, &tx, req(), owner_t1.clone(), true, |_| true).unwrap();
    let p2 = create_flight_plan(&store, &tx, req(), owner_t2.clone(), true, |_| true).unwrap();
    assert_ne!(p1.id, p2.id);

    assert!(matches!(
        create_flight_plan(&store, &tx, req(), owner_t1, true, |_| true),
        Err(StoreError::Conflict(_))
    ));
    let fetched = get_plan_by_flight(&store, Some("t1"), "lark-1")
        .unwrap()
        .unwrap();
    assert_eq!(fetched.plan.id, p1.id);

    let (started, _) = update_flight_plan(
        &store,
        &tx,
        p1.id,
        |_| Ok(()),
        |p, at| Ok((start_flight_step(p, "build", None, at)?.plan, ())),
    )
    .unwrap();
    let (_, _) = update_flight_plan(
        &store,
        &tx,
        started.id,
        |_| Ok(()),
        |p, at| {
            let EndStepDecision::StartCheck { plan, .. } =
                end_flight_step(p, "build", "done".into(), vec![], at)?
            else {
                panic!("expected StartCheck");
            };
            let out = apply_check_report(
                &plan,
                "build",
                CheckerReport::FirstLook(CheckerFirstLookReport {
                    summary: "blocker".into(),
                    items: vec![CheckerFirstLookItem {
                        kind: PlanItemKind::Blocking,
                        title: "Bug".into(),
                        evidence: "ev".into(),
                    }],
                    estimates: BTreeMap::new(),
                }),
                at + 1,
            )?;
            Ok((out.plan, ()))
        },
    )
    .unwrap();
    let (_, item) = get_plan_item(&store, p1.id, "build", "B1")
        .unwrap()
        .unwrap();
    assert_eq!(item.id, "B1");
    assert_eq!(item.evidence, "ev");

    let _ = std::fs::remove_dir_all(&home);
}

#[test]
fn first_look_caps_suggestions_at_five() {
    let req = CreateFlightPlanRequest {
        flight_id: "lark-4".into(),
        base: "main".into(),
        objectives: vec![PlanText("Ship".into())],
        tickets: vec![],
        steps: vec![build_step("build", None)],
    };
    let p = start_flight_step(&new_flight_plan(req, 100).unwrap(), "build", None, 110)
        .unwrap()
        .plan;
    let p = start_check(&p, "build", 120);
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
fn start_is_idempotent_and_amend_handles_move_review_refusal_and_open_drop_hold() {
    let req = CreateFlightPlanRequest {
        flight_id: "lark-5".into(),
        base: "main".into(),
        objectives: vec![PlanText("Ship".into())],
        tickets: vec![],
        steps: vec![
            build_step("b1", None),
            build_step("b2", None),
            build_step("b3", None),
        ],
    };
    let p = new_flight_plan(req, 100).unwrap();
    let o1 = start_flight_step(&p, "b1", None, 110).unwrap();
    assert!(o1.mutated);
    let o2 = start_flight_step(&o1.plan, "b1", None, 115).unwrap();
    assert!(!o2.mutated);

    // add_flight_step refuses Review kind.
    let rev = NewFlightPlanStep {
        id: "review".into(),
        kind: PlanStepKind::Review,
        goal: "Review".into(),
        criteria: vec![],
        estimate_lines: None,
    };
    assert!(
        matches!(add_flight_step(&o1.plan, rev, None, "why".into(), 120), Err(StoreError::BadRequest(m)) if m.contains("review"))
    );

    // move_flight_step reorders planned steps without any trailing-review requirement.
    let moved = move_flight_step(
        &o1.plan,
        "b3",
        Some("b1".into()),
        "do b3 before b2".into(),
        125,
    )
    .unwrap();
    let ids: Vec<&str> = moved.steps.iter().map(|s| s.id.as_str()).collect();
    assert_eq!(ids, vec!["b1", "b3", "b2"]);

    // drop_flight_step on an open step holds the plan for the controller.
    let held = drop_flight_step(&moved, "b1", "no longer needed".into(), 130).unwrap();
    assert_eq!(held.state, PlanState::Held);
    assert_eq!(held.hold.as_ref().unwrap().reason, PlanHoldReason::Drop);
}
