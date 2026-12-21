//! Shared flight plan answer formatting helpers.

use crate::text::{is_js_ws, trim_js};
use airport_protocol::{
    Plan, PlanFindingDisposition, PlanHoldReason, PlanLogWhat, PlanState, PlanStep, PlanStepKind,
    PlanStepState,
};
use serde::Serialize;

const STOP_ALL_WORK: &str = "; stop all work: tell the controller with flight send what you ask and why, and wait for its answer; a person at this terminal can lift it with /flightplan resume";

pub fn wire_str<T: Serialize>(value: T) -> String {
    serde_json::to_value(value)
        .ok()
        .and_then(|v| v.as_str().map(String::from))
        .unwrap_or_default()
}

pub fn current_step(plan: &Plan) -> Option<&PlanStep> {
    plan.steps
        .iter()
        .find(|s| !matches!(s.state, PlanStepState::Completed | PlanStepState::Dropped))
}

pub fn step_name(kind: PlanStepKind, id: &str) -> String {
    let k = wire_str(kind);
    if id == k {
        id.to_string()
    } else {
        format!("{k}:{id}")
    }
}

pub fn collapse_js_ws(text: &str) -> String {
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

pub fn quote(text: &str) -> String {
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
        _ => format!("wait for the verdict on {name}"),
    }
}

pub fn continues_count(plan: &Plan, step: Option<&str>) -> usize {
    plan.log
        .iter()
        .filter(|e| e.what == PlanLogWhat::Continued && e.step.as_deref() == step)
        .count()
}

pub fn times(count: usize) -> String {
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
