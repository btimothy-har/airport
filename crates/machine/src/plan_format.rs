//! Shared flight plan answer formatting helpers.

use crate::text::{is_js_ws, trim_js};
use airport_protocol::{
    Plan, PlanFindingDisposition, PlanHoldReason, PlanLogWhat, PlanState, PlanStep, PlanStepKind,
    PlanStepState,
};
use serde::Serialize;

const STOP_ALL_WORK: &str = "; stop all work: tell the controller with flight send what you ask and why, and wait for its answer; a person at this terminal can lift it with /flightplan resume";

fn wire_str<T: Serialize>(value: T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default()
}

fn current_step(plan: &Plan) -> Option<&PlanStep> {
    plan.steps
        .iter()
        .find(|s| !matches!(s.state, PlanStepState::Completed | PlanStepState::Dropped))
}

fn step_name(kind: PlanStepKind, id: &str) -> String {
    let k = wire_str(kind);
    if id == k {
        id.to_string()
    } else {
        format!("{k}:{id}")
    }
}

fn collapse_js_ws(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_ws = false;
    for c in text.chars() {
        if is_js_ws(c) {
            if !in_ws {
                out.push(' ');
                in_ws = true;
            }
        } else {
            out.push(c);
            in_ws = false;
        }
    }
    out
}

fn quote(text: &str) -> String {
    let clean: String = collapse_js_ws(text)
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    let clipped: String = trim_js(&clean).chars().take(300).collect();
    serde_json::to_string(&clipped).unwrap_or_else(|_| "\"\"".into())
}

fn hold_text(plan: &Plan) -> String {
    let Some(hold) = &plan.hold else {
        return String::new();
    };
    let sid = hold.step.as_deref().unwrap_or("");
    let base = match hold.reason {
        PlanHoldReason::Failed => {
            let fails = plan
                .steps
                .iter()
                .find(|s| s.id == sid)
                .map_or(0, |s| s.fails);
            format!("step {sid} failed {fails} checks")
        }
        PlanHoldReason::Declined => {
            format!(
                "the pilot declined a blocking item on step {sid}: {}",
                quote(&hold.text)
            )
        }
        PlanHoldReason::BlockingStanding => {
            format!("step {sid} still has blocking items after 3 or more looks")
        }
        PlanHoldReason::CheckerFailed => {
            format!(
                "the checker for step {sid} failed twice: {}",
                quote(&hold.text)
            )
        }
        PlanHoldReason::Drop => {
            format!("the pilot asked to drop step {sid}: {}", quote(&hold.text))
        }
        PlanHoldReason::Criteria => format!(
            "the pilot asked to change the criteria of step {sid}: {}",
            quote(&hold.text)
        ),
        PlanHoldReason::Objective => format!(
            "the pilot asked to change the objective: {}",
            quote(&hold.text)
        ),
    };
    format!("{base}{STOP_ALL_WORK}")
}

pub fn next_text(plan: &Plan) -> String {
    if let Some(ended) = &plan.ended {
        return format!(
            "the plan was ended by {}: {}",
            wire_str(ended.by),
            quote(&ended.reason)
        );
    }
    if plan.state == PlanState::Complete {
        return "the plan is complete".to_string();
    }
    if plan.state == PlanState::Held {
        return format!("the plan is held: {}", hold_text(plan));
    }
    let Some(step) = current_step(plan) else {
        return "the plan is complete".to_string();
    };
    let name = step_name(step.kind, &step.id);
    match step.state {
        PlanStepState::Planned => format!("start {name}"),
        PlanStepState::Open => format!("end {name}"),
        PlanStepState::Held => format!("answer the blocking items and end {name}"),
        PlanStepState::Checking | PlanStepState::Completed | PlanStepState::Dropped => {
            format!("wait for the verdict on {name}")
        }
    }
}

fn continues_count(plan: &Plan, step: Option<&str>) -> usize {
    plan.log
        .iter()
        .filter(|e| e.what == PlanLogWhat::Continued && e.step.as_deref() == step)
        .count()
}

fn times(count: usize) -> String {
    format!("{count} {}", if count == 1 { "time" } else { "times" })
}

pub fn declined_section(plan: &Plan) -> String {
    let mut lines = Vec::new();
    for step in &plan.steps {
        for check in &step.checks {
            for f in &check.findings {
                if let Some(ans) = &f.answer
                    && ans.disposition == PlanFindingDisposition::Declined
                {
                    lines.push(format!(
                        "- {}#{} {} {} — {}",
                        step.id,
                        check.n,
                        wire_str(f.priority),
                        f.title,
                        ans.reason.as_deref().unwrap_or("")
                    ));
                }
            }
        }
    }
    if lines.is_empty() {
        String::new()
    } else {
        format!(
            "\nDeclined findings (include in your done report):\n{}",
            lines.join("\n")
        )
    }
}

pub fn continued_text(plan: &Plan, step: &str) -> String {
    let count = continues_count(plan, Some(step));
    if count == 1 {
        format!(
            "Step {step} has now been continued 1 time. Its next failed check holds the plan again; when it does, bring the step to the user instead of continuing it again."
        )
    } else {
        format!(
            "Step {step} has now been continued {} and keeps failing: stop. Bring it to the user now with what failed on each try and what you would do; do not continue it again.",
            times(count)
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use airport_protocol::{PlanActor, PlanFinding, PlanFindingAnswer, PlanLogEntry, PlanPriority};

    fn sample_plan(log: Vec<PlanLogEntry>, findings: Vec<PlanFinding>) -> Plan {
        let mut plan: Plan = serde_json::from_value(serde_json::json!({
            "id": 1,
            "omp_session_id": "omp-1",
            "base": "main",
            "filed": 1000,
            "closed": null,
            "objectives": ["Ship parser"],
            "tickets": [42],
            "state": "active",
            "holds": 1,
            "hold": null,
            "ended": null,
            "steps": [{
                "id": "build",
                "kind": "build",
                "goal": "Write parser",
                "state": "open",
                "criteria": ["tests pass"],
                "checks": [{
                    "n": 1,
                    "started": 900,
                    "commits": ["abc1234"],
                    "verdict": "fail",
                    "explanation": "issues",
                    "at": 1000,
                    "corrections": [],
                    "commands": [],
                    "findings": []
                }],
                "fails": 1,
                "holds_at": 2,
                "result": "tried",
                "dropped": null
            }],
            "log": []
        }))
        .unwrap();
        plan.steps[0].checks[0].findings = findings;
        plan.log = log;
        plan
    }

    #[test]
    fn continued_text_at_one_and_two_continues() {
        let entry = |seq: i64, text: &str| PlanLogEntry {
            seq,
            what: PlanLogWhat::Continued,
            who: PlanActor::Controller,
            step: Some("build".into()),
            text: text.into(),
            at: 1500 + seq,
        };
        let once = sample_plan(vec![entry(1, "first")], vec![]);
        assert_eq!(
            continued_text(&once, "build"),
            "Step build has now been continued 1 time. Its next failed check holds the plan again; when it does, bring the step to the user instead of continuing it again."
        );
        let twice = sample_plan(vec![entry(1, "first"), entry(2, "second")], vec![]);
        assert_eq!(
            continued_text(&twice, "build"),
            "Step build has now been continued 2 times and keeps failing: stop. Bring it to the user now with what failed on each try and what you would do; do not continue it again."
        );
    }

    #[test]
    fn declined_section_lists_declined_findings_only() {
        let none = sample_plan(
            vec![],
            vec![PlanFinding {
                priority: PlanPriority::P1,
                title: "bug".into(),
                evidence: "a:1".into(),
                answer: Some(PlanFindingAnswer {
                    disposition: PlanFindingDisposition::Fixed,
                    reason: None,
                }),
            }],
        );
        assert_eq!(declined_section(&none), "");

        let declined = sample_plan(
            vec![],
            vec![PlanFinding {
                priority: PlanPriority::P2,
                title: "style".into(),
                evidence: "a:2".into(),
                answer: Some(PlanFindingAnswer {
                    disposition: PlanFindingDisposition::Declined,
                    reason: Some("out of scope".into()),
                }),
            }],
        );
        assert_eq!(
            declined_section(&declined),
            "\nDeclined findings (include in your done report):\n- build#1 P2 style — out of scope"
        );
    }
}
