use super::*;
use airport_protocol::{
    PlanActor, PlanCheck, PlanFinding, PlanFindingAnswer, PlanFindingDisposition, PlanHold,
    PlanLogEntry, PlanPriority, PlanStep, PlanStepKind, PlanText,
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
        shown
            .contains("This step was continued 1 time and failed again: do not continue it again.")
    );

    assert_eq!(quote("\u{0001} "), "\"\"");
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
}
