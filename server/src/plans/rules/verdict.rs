use crate::plans::contract::{
    Plan, PlanActor, PlanCommandResult, PlanFinding, PlanHoldReason, PlanLogWhat, PlanPriority,
    PlanStepState, PlanVerdict,
};
use crate::plans::rules::holds::hold_plan;
use crate::plans::rules::{filled_strings, opt_non_blank, push_log};
use crate::store::StoreError;

const BLOCKING_HOLD_TEXT: &str =
    "failed checks included a failing command, a P0/P1 finding, or no findings";

fn is_p2_p3_only_fail(commands: &[PlanCommandResult], findings: &[PlanFinding]) -> bool {
    !commands.iter().any(|c| c.exit_code != 0)
        && !findings.is_empty()
        && !findings
            .iter()
            .any(|f| matches!(f.priority, PlanPriority::P0 | PlanPriority::P1))
}

#[allow(clippy::too_many_arguments)]
pub(super) fn apply_verdict(
    next: &mut Plan,
    by: PlanActor,
    at: i64,
    id: String,
    n: i64,
    verdict: PlanVerdict,
    explanation: String,
    findings: Vec<PlanFinding>,
    corrections: Vec<String>,
    commands: Vec<PlanCommandResult>,
    checker: String,
) -> Result<(), StoreError> {
    let Some(idx) = next.steps.iter().position(|s| s.id == id) else {
        return Err(StoreError::Conflict(format!(
            "step {id} is not being checked"
        )));
    };
    if next.steps[idx].state != PlanStepState::Checking {
        return Err(StoreError::Conflict(format!(
            "step {id} is not being checked"
        )));
    }
    let is_later_review = next.steps[idx].checks.iter().any(|c| c.verdict.is_some());
    let Some(check) = next.steps[idx].checks.last_mut() else {
        return Err(StoreError::Conflict(format!("step {id} has no open check")));
    };
    if n != check.n {
        return Err(StoreError::Conflict(format!(
            "check {n} of {id} is not its open check ({})",
            check.n
        )));
    }
    let corrections = filled_strings(corrections);
    let checker = opt_non_blank(Some(checker));
    let findings: Vec<PlanFinding> = findings
        .into_iter()
        .map(|mut f| {
            f.answer = None;
            f
        })
        .collect();
    let p2_p3_only = is_p2_p3_only_fail(&commands, &findings);
    let effective_verdict = if verdict == PlanVerdict::Fail && is_later_review && p2_p3_only {
        PlanVerdict::Pass
    } else {
        verdict
    };
    let consumes_try = !p2_p3_only;
    check.verdict = Some(effective_verdict);
    check.at = Some(at);
    check.explanation = Some(explanation.clone());
    check.findings = findings;
    check.corrections = corrections;
    check.commands = commands;
    check.checker = checker;

    match effective_verdict {
        PlanVerdict::Pass => {
            next.steps[idx].state = PlanStepState::Completed;
            next.steps[idx].finished = Some(at);
            push_log(next, at, by, PlanLogWhat::Passed, Some(id), explanation);
        }
        PlanVerdict::Fail => {
            next.steps[idx].state = PlanStepState::Open;
            if consumes_try {
                next.steps[idx].fails += 1;
                if next.steps[idx].fails < next.steps[idx].holds_at {
                    push_log(next, at, by, PlanLogWhat::Failed, Some(id), explanation);
                } else {
                    hold_plan(
                        next,
                        PlanHoldReason::Failed,
                        Some(id.clone()),
                        BLOCKING_HOLD_TEXT.to_string(),
                        None,
                        at,
                    );
                    push_log(next, at, by, PlanLogWhat::Held, Some(id), explanation);
                }
            } else {
                push_log(next, at, by, PlanLogWhat::Failed, Some(id), explanation);
            }
        }
    }
    Ok(())
}
