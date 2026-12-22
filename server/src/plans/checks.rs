//! Check lifecycle: report collection, retries, and check-start state transitions.

use crate::plans::contract::{
    CheckerFirstLookReport, CheckerItemStatus, CheckerLaterLookReport, CheckerReport, Plan,
    PlanActor, PlanHoldReason, PlanItem, PlanItemEvent, PlanItemHistoryEntry, PlanItemKind,
    PlanItemState, PlanLogWhat, PlanState, PlanStepCheckState, PlanStepState,
};
use crate::plans::items::{
    check_report_text, is_item_open, is_last_build, next_item_id, resolve_design_estimates,
};
use crate::plans::rules::holds::hold_plan;
use crate::plans::rules::{complete_step, opt_non_blank, push_log};
use crate::plans::seams::{CheckFailureKind, CheckNextAction, CheckOutcome, CheckStartInfo};
use crate::store::StoreError;
use std::collections::HashSet;

pub const MAX_FIRST_LOOK_SUGGESTIONS: usize = 5;

fn checking_step_index(plan: &Plan, step_id: &str) -> Result<usize, StoreError> {
    if plan.state != PlanState::Active {
        return Err(StoreError::Conflict(
            "the plan is not active and cannot accept a check result".into(),
        ));
    }
    let idx = plan
        .steps
        .iter()
        .position(|s| s.id == step_id)
        .ok_or_else(|| StoreError::BadRequest(format!("step {step_id} is not in the plan")))?;
    if plan.steps[idx].state != PlanStepState::Checking {
        return Err(StoreError::Conflict(format!(
            "step {step_id} is not being checked"
        )));
    }
    if plan.steps[idx].check_state.is_none() {
        return Err(StoreError::Conflict(format!(
            "step {step_id} has no active check state"
        )));
    }
    Ok(idx)
}

pub fn apply_check_report(
    plan: &Plan,
    step_id: &str,
    attempt: i64,
    report: CheckerReport,
    at: i64,
) -> Result<CheckOutcome, StoreError> {
    let idx = checking_step_index(plan, step_id)?;
    let cs = plan.steps[idx].check_state.as_ref().expect("checked");
    if cs.attempt != attempt {
        return Err(StoreError::Conflict(format!(
            "check attempt {attempt} of {step_id} is not the current attempt ({})",
            cs.attempt
        )));
    }
    let look = cs.look;

    let mut next = plan.clone();
    match report {
        CheckerReport::FirstLook(first) => {
            apply_first_look(&mut next, idx, step_id, look, first, at)
        }
        CheckerReport::LaterLook(later) => {
            apply_later_look(&mut next, idx, step_id, look, later, at)
        }
    }
}

fn apply_first_look(
    next: &mut Plan,
    idx: usize,
    step_id: &str,
    look: i64,
    first: CheckerFirstLookReport,
    at: i64,
) -> Result<CheckOutcome, StoreError> {
    if look != 1 {
        return Err(StoreError::BadRequest(format!(
            "step {step_id} is on look {look}, expected a later-look report"
        )));
    }
    check_report_text(&first.summary, "summary", false)?;
    let suggestion_count = first
        .items
        .iter()
        .filter(|i| i.kind == PlanItemKind::Suggestion)
        .count();
    if suggestion_count > MAX_FIRST_LOOK_SUGGESTIONS {
        return Err(StoreError::BadRequest(format!(
            "first-look report has {suggestion_count} suggestions; at most {MAX_FIRST_LOOK_SUGGESTIONS} are allowed"
        )));
    }
    for raw in &first.items {
        check_report_text(&raw.title, "item title", true)?;
        check_report_text(&raw.evidence, "item evidence", false)?;
    }
    let resolved_estimates = resolve_design_estimates(next, idx, &first.estimates)?;

    let mut blocking_count = 0usize;
    for raw in first.items {
        if raw.kind == PlanItemKind::Blocking {
            blocking_count += 1;
        }
        let id = next_item_id(&next.steps[idx].items, raw.kind);
        next.steps[idx].items.push(PlanItem {
            id,
            kind: raw.kind,
            title: raw.title,
            evidence: raw.evidence,
            state: PlanItemState::Open,
            history: vec![PlanItemHistoryEntry {
                at,
                by: PlanActor::Checker,
                event: PlanItemEvent::Raised,
                text: None,
                look: Some(1),
            }],
            duplicate_of: None,
        });
    }
    next.steps[idx].check_state = None;
    for (target_idx, lines) in resolved_estimates {
        next.steps[target_idx].estimate_lines = Some(lines);
    }

    let next_action = if blocking_count > 0 {
        next.steps[idx].state = PlanStepState::Held;
        push_log(
            next,
            at,
            PlanActor::Checker,
            PlanLogWhat::Failed,
            Some(step_id.into()),
            first.summary,
        );
        CheckNextAction::HoldForPilot
    } else if suggestion_count > 0 {
        next.steps[idx].state = PlanStepState::Open;
        push_log(
            next,
            at,
            PlanActor::Checker,
            PlanLogWhat::Passed,
            Some(step_id.into()),
            first.summary,
        );
        CheckNextAction::AwaitPilotAnswers
    } else {
        complete_step(
            next,
            idx,
            PlanActor::Checker,
            PlanLogWhat::Passed,
            first.summary,
            at,
        );
        CheckNextAction::Completed
    };
    Ok(CheckOutcome {
        plan: next.clone(),
        next_action,
    })
}

fn apply_later_look(
    next: &mut Plan,
    idx: usize,
    step_id: &str,
    look: i64,
    later: CheckerLaterLookReport,
    at: i64,
) -> Result<CheckOutcome, StoreError> {
    if look < 2 {
        return Err(StoreError::BadRequest(format!(
            "step {step_id} is on look {look}, expected a first-look report"
        )));
    }
    check_report_text(&later.summary, "summary", false)?;
    for st in &later.statuses {
        check_report_text(&st.evidence, "status evidence", false)?;
    }
    let fixed_ids: HashSet<String> = next.steps[idx]
        .items
        .iter()
        .filter(|i| i.kind == PlanItemKind::Blocking && i.state == PlanItemState::Fixed)
        .map(|i| i.id.clone())
        .collect();
    let mut reported = HashSet::new();
    for st in &later.statuses {
        if !fixed_ids.contains(&st.id) {
            return Err(StoreError::BadRequest(format!(
                "later-look status for {} does not match a fixed blocking item on step {step_id}",
                st.id
            )));
        }
        if !reported.insert(st.id.clone()) {
            return Err(StoreError::BadRequest(format!(
                "later-look report lists item {} more than once",
                st.id
            )));
        }
    }
    let missing: Vec<&str> = fixed_ids
        .iter()
        .filter(|id| !reported.contains(*id))
        .map(String::as_str)
        .collect();
    if !missing.is_empty() {
        return Err(StoreError::BadRequest(format!(
            "later-look report omitted status for fixed blocking item(s): {}",
            missing.join(", ")
        )));
    }
    for nb in &later.new_blocking {
        check_report_text(&nb.title, "new blocking title", true)?;
        check_report_text(&nb.evidence, "new blocking evidence", false)?;
        if !nb.declared_new {
            return Err(StoreError::BadRequest(format!(
                "new blocking item {:?} must set declared_new = true",
                nb.title
            )));
        }
    }

    for st in later.statuses {
        let item = next.steps[idx]
            .items
            .iter_mut()
            .find(|i| i.id == st.id)
            .expect("validated above");
        let (state, event) = match st.status {
            CheckerItemStatus::Resolved => (PlanItemState::Resolved, PlanItemEvent::Resolved),
            CheckerItemStatus::StillStanding => {
                (PlanItemState::StillStanding, PlanItemEvent::StillStanding)
            }
        };
        item.state = state;
        item.history.push(PlanItemHistoryEntry {
            at,
            by: PlanActor::Checker,
            event,
            text: opt_non_blank(Some(st.evidence)),
            look: Some(look),
        });
    }
    for nb in later.new_blocking {
        let id = next_item_id(&next.steps[idx].items, PlanItemKind::Blocking);
        next.steps[idx].items.push(PlanItem {
            id,
            kind: PlanItemKind::Blocking,
            title: nb.title,
            evidence: nb.evidence,
            state: PlanItemState::Open,
            history: vec![PlanItemHistoryEntry {
                at,
                by: PlanActor::Checker,
                event: PlanItemEvent::Raised,
                text: None,
                look: Some(look),
            }],
            duplicate_of: None,
        });
    }
    next.steps[idx].check_state = None;

    let open_blocking = next.steps[idx]
        .items
        .iter()
        .any(|i| i.kind == PlanItemKind::Blocking && is_item_open(i));
    let open_suggestions = next.steps[idx]
        .items
        .iter()
        .any(|i| i.kind == PlanItemKind::Suggestion && is_item_open(i));

    let next_action = if open_blocking {
        next.steps[idx].state = PlanStepState::Held;
        if look >= 3 {
            hold_plan(
                next,
                PlanHoldReason::BlockingStanding,
                Some(step_id.into()),
                later.summary.clone(),
                None,
                at,
            );
            push_log(
                next,
                at,
                PlanActor::Checker,
                PlanLogWhat::Held,
                Some(step_id.into()),
                later.summary,
            );
            CheckNextAction::HoldForController {
                reason: PlanHoldReason::BlockingStanding,
            }
        } else {
            push_log(
                next,
                at,
                PlanActor::Checker,
                PlanLogWhat::Failed,
                Some(step_id.into()),
                later.summary,
            );
            CheckNextAction::HoldForPilot
        }
    } else if open_suggestions {
        next.steps[idx].state = PlanStepState::Open;
        push_log(
            next,
            at,
            PlanActor::Checker,
            PlanLogWhat::Passed,
            Some(step_id.into()),
            later.summary,
        );
        CheckNextAction::AwaitPilotAnswers
    } else {
        complete_step(
            next,
            idx,
            PlanActor::Checker,
            PlanLogWhat::Passed,
            later.summary,
            at,
        );
        CheckNextAction::Completed
    };
    Ok(CheckOutcome {
        plan: next.clone(),
        next_action,
    })
}

fn failure_note(attempt: i64, kind: CheckFailureKind, detail: &str) -> String {
    let label = match kind {
        CheckFailureKind::Crashed => "checker crashed",
        CheckFailureKind::TimedOut => "checker did not report within the time limit",
        CheckFailureKind::StartFailed => "checker could not be started",
        CheckFailureKind::BadReport => "checker produced an unusable report",
        CheckFailureKind::PatchChanged => "working copy changed during check",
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
        whole_change: cs.whole_change,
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
    patch_id: String,
    tree: String,
    _at: i64,
) -> Result<Plan, StoreError> {
    let idx = checking_step_index(plan, step_id)?;
    let mut next = plan.clone();
    let cs = next.steps[idx].check_state.as_mut().expect("checked");
    cs.terminal = Some(terminal);
    cs.result_file = Some(result_file);
    cs.patch_id = Some(patch_id);
    cs.tree = Some(tree);
    // Preserve cs.started_at set when this try began so restarts/take-ups never extend the limit.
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
