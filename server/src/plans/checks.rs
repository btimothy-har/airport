//! Check lifecycle: report collection, retries, and check-start state transitions.

use crate::plans::contract::{
    CheckerFirstLookReport, CheckerItemStatus, CheckerLaterLookReport, CheckerReport, Plan,
    PlanActor, PlanHoldReason, PlanItem, PlanItemEvent, PlanItemHistoryEntry, PlanItemKind,
    PlanItemState, PlanLogWhat, PlanState, PlanStepCheckState, PlanStepKind, PlanStepState,
};
use crate::plans::items::{is_item_open, is_last_build, next_item_id};
use crate::plans::rules::holds::hold_plan;
use crate::plans::rules::{is_done, opt_non_blank, push_log};
use crate::plans::seams::{CheckFailureKind, CheckNextAction, CheckOutcome, CheckStartInfo};
use crate::store::StoreError;
use std::collections::HashSet;

pub const MAX_FIRST_LOOK_SUGGESTIONS: usize = 5;

fn complete_step(
    plan: &mut Plan,
    idx: usize,
    by: PlanActor,
    what: PlanLogWhat,
    text: String,
    at: i64,
) {
    let step_id = plan.steps[idx].id.clone();
    plan.steps[idx].state = PlanStepState::Completed;
    plan.steps[idx].finished = Some(at);
    plan.steps[idx].check_state = None;
    push_log(plan, at, by, what, Some(step_id), text);
    if plan.state == PlanState::Active && plan.steps.iter().all(is_done) {
        plan.state = PlanState::Complete;
        plan.closed = Some(at);
        push_log(plan, at, by, PlanLogWhat::Completed, None, String::new());
    }
}

pub fn apply_check_report(
    plan: &Plan,
    step_id: &str,
    report: CheckerReport,
    at: i64,
) -> Result<CheckOutcome, StoreError> {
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
    let look = plan.steps[idx]
        .check_state
        .as_ref()
        .ok_or_else(|| StoreError::Conflict(format!("step {step_id} has no active check state")))?
        .look;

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
    if next.steps[idx].kind == PlanStepKind::Design
        && blocking_count == 0
        && !first.estimates.is_empty()
    {
        for (target_key, lines) in first.estimates {
            if lines > 0 {
                let target_id = target_key
                    .split_once(':')
                    .map_or(target_key.as_str(), |(_, id)| id);
                if let Some(target_step) = next.steps.iter_mut().find(|s| s.id == target_id) {
                    target_step.estimate_lines = Some(lines);
                }
            }
        }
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

pub fn apply_check_failure(
    plan: &Plan,
    step_id: &str,
    kind: CheckFailureKind,
    detail: String,
    at: i64,
) -> Result<CheckOutcome, StoreError> {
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
    let attempt = plan.steps[idx]
        .check_state
        .as_ref()
        .ok_or_else(|| StoreError::Conflict(format!("step {step_id} has no active check state")))?
        .attempt;

    let mut next = plan.clone();
    if attempt < 2 {
        let next_attempt = attempt + 1;
        let cs = next.steps[idx].check_state.as_mut().expect("checked above");
        cs.attempt = next_attempt;
        cs.terminal = None;
        cs.result_file = None;
        cs.started_at = at;
        Ok(CheckOutcome {
            plan: next,
            next_action: CheckNextAction::RetryCheck {
                attempt: next_attempt,
            },
        })
    } else {
        let label = match kind {
            CheckFailureKind::Crashed => "checker crashed twice",
            CheckFailureKind::BadReport => "checker produced an unusable report twice",
            CheckFailureKind::PatchChanged => "working copy changed during check twice",
        };
        let reason_text = if detail.trim().is_empty() {
            label.to_string()
        } else {
            format!("{label}: {}", detail.trim())
        };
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
    let step = plan
        .steps
        .iter()
        .find(|s| s.id == step_id)
        .ok_or_else(|| StoreError::BadRequest(format!("step {step_id} is not in the plan")))?;
    if step.state != PlanStepState::Checking {
        return Err(StoreError::Conflict(format!(
            "step {step_id} is not being checked"
        )));
    }
    let cs = step
        .check_state
        .as_ref()
        .ok_or_else(|| StoreError::Conflict(format!("step {step_id} has no active check state")))?;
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
    at: i64,
) -> Result<Plan, StoreError> {
    let mut next = plan.clone();
    let step = next
        .steps
        .iter_mut()
        .find(|s| s.id == step_id)
        .ok_or_else(|| StoreError::BadRequest(format!("step {step_id} is not in the plan")))?;
    if step.state != PlanStepState::Checking {
        return Err(StoreError::Conflict(format!(
            "step {step_id} is not being checked"
        )));
    }
    let cs = step
        .check_state
        .as_mut()
        .ok_or_else(|| StoreError::Conflict(format!("step {step_id} has no active check state")))?;
    cs.terminal = Some(terminal);
    cs.result_file = Some(result_file);
    cs.patch_id = Some(patch_id);
    cs.started_at = at;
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
        whole_change,
        started_at: at,
    });
    CheckStartInfo {
        plan_id: plan.id,
        step_id,
        kind: step.kind,
        look: next_look,
        attempt: 1,
        whole_change,
        base: plan.base.clone(),
        criteria: step.criteria.iter().map(|c| c.0.clone()).collect(),
        existing_items: step.items.clone(),
        spec: step.spec.clone(),
    }
}
