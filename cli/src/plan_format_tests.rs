use super::*;
use airport_protocol::{
    PlanActor, PlanCheck, PlanEnded, PlanFinding, PlanFindingAnswer, PlanHold, PlanLogEntry,
    PlanPriority, PlanText,
};

fn base_plan() -> Plan {
    Plan {
        id: 7,
        omp_session_id: "s1".into(),
        state: PlanState::Active,
        base: "main".into(),
        filed: 0,
        closed: None,
        ended: None,
        hold: None,
        holds: 0,
        objectives: vec![PlanText("Ship parser".into())],
        tickets: vec![42],
        steps: vec![
            PlanStep {
                id: "build".into(),
                kind: PlanStepKind::Build,
                state: PlanStepState::Open,
                goal: "Write parser".into(),
                criteria: vec![PlanText("tests pass".into())],
                spec: None,
                base_commit_at_start: None,
                result: None,
                dropped: None,
                fails: 1,
                holds_at: 2,
                started: None,
                finished: None,
                checks: vec![PlanCheck {
                    n: 1,
                    started: 10,
                    commits: vec![],
                    verdict: Some(PlanVerdict::Fail),
                    at: Some(20),
                    explanation: Some("gap".into()),
                    findings: vec![PlanFinding {
                        priority: PlanPriority::P2,
                        title: "nit".into(),
                        evidence: "ev".into(),
                        answer: Some(PlanFindingAnswer {
                            disposition: PlanFindingDisposition::Declined,
                            reason: Some("out of scope".into()),
                        }),
                    }],
                    corrections: vec![],
                    commands: vec![],
                    checker: None,
                }],
            },
            PlanStep {
                id: "review".into(),
                kind: PlanStepKind::Review,
                state: PlanStepState::Planned,
                goal: "Review diff".into(),
                criteria: vec![],
                spec: None,
                base_commit_at_start: None,
                result: None,
                dropped: None,
                fails: 0,
                holds_at: 2,
                started: None,
                finished: None,
                checks: vec![],
            },
        ],
        log: vec![],
    }
}

#[test]
fn formats_plan_show_next_declined_continued_headline_and_durations() {
    let mut plan = base_plan();
    assert_eq!(next_text(&plan), "end build");
    assert!(declined_section(&plan).contains("- build#1 P2 nit — out of scope"));

    plan.state = PlanState::Held;
    plan.holds = 2;
    plan.steps[0].fails = 3;
    plan.steps[0].holds_at = 3;
    plan.hold = Some(PlanHold {
        reason: PlanHoldReason::Failed,
        step: Some("build".into()),
        text: String::new(),
        value: None,
        since: 1000,
    });
    plan.log.push(PlanLogEntry {
        seq: 1,
        at: 500,
        who: PlanActor::Controller,
        what: PlanLogWhat::Continued,
        step: Some("build".into()),
        text: "fix edge case".into(),
    });
    let shown = plan_show_text(&plan, 61_000);
    assert!(
        shown.contains("held: failed 1m; held again after a continue: it may be going in circles")
    );
    assert!(shown.contains("hold 2: step build failed 3 checks; continued 1 time"));
    assert!(
        shown
            .contains("This step was continued 1 time and failed again: do not continue it again.")
    );
    assert!(shown.contains("- check 1: fail \"gap\""));
    assert!(shown.contains("[declined: \"out of scope\"]"));
    assert!(shown.contains("- controller continued build: \"fix edge case\""));
    assert!(next_text(&plan).starts_with("the plan is held: step build failed 3 checks;"));
    assert!(continued_text(&plan, "build").contains("continued 1 time"));

    plan.hold = Some(PlanHold {
        reason: PlanHoldReason::Criteria,
        step: Some("build".into()),
        text: "add fmt".into(),
        value: Some(vec![PlanText("a".into()), PlanText("b".into())]),
        since: 0,
    });
    assert!(plan_show_text(&plan, 3_660_000).contains("held: criteria 1h 01m"));
    assert!(plan_show_text(&plan, 0).contains("; new value: \"a\" | \"b\""));

    plan.ended = Some(PlanEnded {
        by: PlanActor::Person,
        reason: "stop".into(),
    });
    assert_eq!(next_text(&plan), "the plan was ended by person: \"stop\"");
    assert_eq!(duration_text(45_000), "45s");
    assert!(headline(&"word ".repeat(60)).ends_with('…'));

    // quote() trims before the 300-code-point cut (preserving a trailing space at index 299)
    // and matches JS \s (U+FEFF collapsed to space, U+0085 stripped as Cc).
    let boundary = format!("{} bcd", "a".repeat(299));
    assert_eq!(quote(&boundary), format!("\"{} \"", "a".repeat(299)));
    assert_eq!(quote("\u{0001} "), "\"\"");
    assert_eq!(quote("a\u{FEFF}b"), "\"a b\"");
    assert_eq!(quote("a\u{0085}b"), "\"ab\"");

    // HELD_ONCE and drop/objective ask hold lines.
    let mut once = base_plan();
    once.state = PlanState::Held;
    once.holds = 1;
    once.hold = Some(PlanHold {
        reason: PlanHoldReason::Failed,
        step: Some("build".into()),
        text: String::new(),
        value: None,
        since: 0,
    });
    assert!(
        plan_show_text(&once, 1000)
            .contains("Continue only with words that change what the pilot does")
    );
    once.hold = Some(PlanHold {
        reason: PlanHoldReason::Drop,
        step: Some("review".into()),
        text: "not needed".into(),
        value: None,
        since: 0,
    });
    assert!(
        plan_show_text(&once, 1000)
            .contains("hold 1: the pilot asks to drop step review: \"not needed\"")
    );
    once.hold = Some(PlanHold {
        reason: PlanHoldReason::Objective,
        step: None,
        text: "narrow".into(),
        value: Some(vec![PlanText("only parser".into())]),
        since: 0,
    });
    assert!(plan_show_text(&once, 1000).contains(
        "hold 1: the pilot asks to change the objective: \"narrow\"; new value: \"only parser\""
    ));
}
