//! Check failure, hold, and check-start state transitions.

use crate::plans::checks::checking_step_index;
use crate::plans::contract::{
    Plan, PlanActor, PlanHoldReason, PlanLogWhat, PlanStepCheckState, PlanStepState,
};
use crate::plans::items::is_last_build;
use crate::plans::rules::holds::hold_plan;
use crate::plans::rules::push_log;
use crate::plans::seams::{CheckFailureKind, CheckNextAction, CheckOutcome, CheckStartInfo};
use crate::store::StoreError;

fn failure_note(attempt: i64, kind: CheckFailureKind, detail: &str) -> String {
    let label = match kind {
        CheckFailureKind::Crashed => "checker crashed",
        CheckFailureKind::TimedOut => "checker did not report within the time limit",
        CheckFailureKind::StartFailed => "checker could not be started",
        CheckFailureKind::BadReport => "checker produced an unusable report",
        CheckFailureKind::PatchChanged => "files in the working copy changed during the check",
        CheckFailureKind::CompareFailed => "working copy comparison failed",
    };
    let cleaned = detail.trim();
    if cleaned.is_empty()
        || cleaned.eq_ignore_ascii_case(label)
        || cleaned.to_ascii_lowercase().starts_with(label)
    {
        format!("try {attempt}: {label}")
    } else {
        format!("try {attempt}: {label}: {cleaned}")
    }
}

pub fn apply_check_failure(
    plan: &Plan,
    step_id: &str,
    attempt: i64,
    kind: CheckFailureKind,
    detail: String,
    at: i64,
) -> Result<CheckOutcome, StoreError> {
    let idx = checking_step_index(plan, step_id)?;
    let current_attempt = plan.steps[idx]
        .check_state
        .as_ref()
        .expect("checked")
        .attempt;
    if current_attempt != attempt {
        return Err(StoreError::Conflict(format!(
            "check attempt {attempt} of {step_id} is not the current attempt ({current_attempt})"
        )));
    }
    let note = failure_note(current_attempt, kind, &detail);
    let mut next = plan.clone();
    if current_attempt < 2 {
        let next_attempt = current_attempt + 1;
        let cs = next.steps[idx].check_state.as_mut().expect("checked above");
        cs.failure_notes.push(note);
        cs.attempt = next_attempt;
        cs.terminal = None;
        cs.result_file = None;
        cs.tree = None;
        cs.started_at = at;
        Ok(CheckOutcome {
            plan: next,
            next_action: CheckNextAction::RetryCheck {
                attempt: next_attempt,
            },
        })
    } else {
        let mut notes = next.steps[idx]
            .check_state
            .as_ref()
            .expect("checked")
            .failure_notes
            .clone();
        notes.push(note);
        let reason_text = notes.join("; ");
        next.steps[idx].check_state = None;
        next.steps[idx].checker_agent_id = None;
        next.steps[idx].state = PlanStepState::Held;
        hold_plan(
            &mut next,
            PlanHoldReason::CheckerFailed,
            Some(step_id.into()),
            reason_text.clone(),
            None,
            at,
        );
        push_log(
            &mut next,
            at,
            PlanActor::Checker,
            PlanLogWhat::Held,
            Some(step_id.into()),
            reason_text,
        );
        Ok(CheckOutcome {
            plan: next,
            next_action: CheckNextAction::HoldForController {
                reason: PlanHoldReason::CheckerFailed,
            },
        })
    }
}

pub fn check_start_info(plan: &Plan, step_id: &str) -> Result<CheckStartInfo, StoreError> {
    let idx = checking_step_index(plan, step_id)?;
    let step = &plan.steps[idx];
    let cs = step.check_state.as_ref().expect("checked");
    Ok(CheckStartInfo {
        plan_id: plan.id,
        step_id: step.id.clone(),
        kind: step.kind,
        look: cs.look,
        attempt: cs.attempt,
        base: plan.base.clone(),
        criteria: step.criteria.iter().map(|c| c.0.clone()).collect(),
        existing_items: step.items.clone(),
        spec: step.spec.clone(),
    })
}

pub fn record_check_started(
    plan: &Plan,
    step_id: &str,
    terminal: String,
    result_file: String,
    checker_agent_id: Option<airport_protocol::AgentId>,
) -> Result<Plan, StoreError> {
    let idx = checking_step_index(plan, step_id)?;
    let mut next = plan.clone();
    if let Some(aid) = checker_agent_id {
        next.steps[idx].checker_agent_id = Some(aid);
    }
    let cs = next.steps[idx].check_state.as_mut().expect("checked");
    cs.terminal = Some(terminal);
    cs.result_file = Some(result_file);
    // cs.started_at stays: taking up a running checker again never extends its limit.
    Ok(next)
}

/// Holds the plan immediately without consuming a second try (e.g. Herdr unreachable for the full limit).
pub fn hold_check_immediately(
    plan: &Plan,
    step_id: &str,
    attempt: i64,
    kind: CheckFailureKind,
    detail: String,
    at: i64,
) -> Result<CheckOutcome, StoreError> {
    let idx = checking_step_index(plan, step_id)?;
    let current_attempt = plan.steps[idx]
        .check_state
        .as_ref()
        .expect("checked")
        .attempt;
    if current_attempt != attempt {
        return Err(StoreError::Conflict(format!(
            "check try {attempt} of {step_id} is not the current try ({current_attempt})"
        )));
    }
    let mut next = plan.clone();
    let mut notes = next.steps[idx]
        .check_state
        .as_ref()
        .expect("checked")
        .failure_notes
        .clone();
    notes.push(failure_note(current_attempt, kind, &detail));
    let reason_text = notes.join("; ");
    next.steps[idx].check_state = None;
    next.steps[idx].checker_agent_id = None;
    next.steps[idx].state = PlanStepState::Held;
    hold_plan(
        &mut next,
        PlanHoldReason::CheckerFailed,
        Some(step_id.into()),
        reason_text.clone(),
        None,
        at,
    );
    push_log(
        &mut next,
        at,
        PlanActor::Checker,
        PlanLogWhat::Held,
        Some(step_id.into()),
        reason_text,
    );
    Ok(CheckOutcome {
        plan: next,
        next_action: CheckNextAction::HoldForController {
            reason: PlanHoldReason::CheckerFailed,
        },
    })
}

/// Records the pre-check worktree tree and patch id before launching a checker terminal.
pub fn record_check_tree(
    plan: &Plan,
    step_id: &str,
    patch_id: String,
    tree: String,
) -> Result<Plan, StoreError> {
    let idx = checking_step_index(plan, step_id)?;
    let mut next = plan.clone();
    let cs = next.steps[idx].check_state.as_mut().expect("checked");
    cs.patch_id = Some(patch_id);
    cs.tree = Some(tree);
    Ok(next)
}

/// Starts the try's time again for a checker that starts only now, after its limit already passed.
pub fn restart_check_clock(plan: &Plan, step_id: &str, at: i64) -> Result<Plan, StoreError> {
    let idx = checking_step_index(plan, step_id)?;
    let mut next = plan.clone();
    let cs = next.steps[idx].check_state.as_mut().expect("checked");
    cs.started_at = at;
    Ok(next)
}

/// Records the working-copy tree captured when `step_id` opened so its diff covers only this step.
pub fn record_step_start_tree(
    plan: &Plan,
    step_id: &str,
    tree: String,
) -> Result<Plan, StoreError> {
    let idx = plan
        .steps
        .iter()
        .position(|s| s.id == step_id)
        .ok_or_else(|| StoreError::NotFound(format!("step {step_id} not found")))?;
    let mut next = plan.clone();
    next.steps[idx].start_tree = Some(tree);
    Ok(next)
}

pub(crate) fn begin_check_state(plan: &mut Plan, idx: usize, at: i64) -> CheckStartInfo {
    let step_id = plan.steps[idx].id.clone();
    let whole_change = is_last_build(plan, &step_id);
    let next_look = plan.steps[idx].looks.unwrap_or(0) + 1;
    let step = &mut plan.steps[idx];
    step.state = PlanStepState::Checking;
    step.looks = Some(next_look);
    step.check_state = Some(PlanStepCheckState {
        look: next_look,
        terminal: None,
        result_file: None,
        attempt: 1,
        patch_id: None,
        tree: None,
        whole_change,
        started_at: at,
        failure_notes: Vec::new(),
    });
    check_start_info(plan, &step_id).expect("step just entered checking")
}
