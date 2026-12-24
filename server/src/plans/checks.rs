//! Check lifecycle: report collection, retries, and check-start state transitions.

pub(crate) use super::checks_failures::begin_check_state;
pub use super::checks_failures::{
    apply_check_failure, check_start_info, hold_check_immediately, record_check_started,
    record_check_tree, record_step_start_tree, restart_check_clock,
};

use crate::plans::contract::{
    CheckerFirstLookReport, CheckerItemStatus, CheckerLaterLookReport, CheckerReport, Plan,
    PlanActor, PlanHoldReason, PlanItem, PlanItemEvent, PlanItemHistoryEntry, PlanItemKind,
    PlanItemState, PlanLogEntry, PlanLogWhat, PlanState, PlanStep, PlanStepKind, PlanStepState,
};
use crate::plans::items::{
    check_report_text, is_item_open, next_item_id, resolve_design_estimates,
};
use crate::plans::rules::holds::hold_plan;
use crate::plans::rules::{complete_step, opt_non_blank, push_log};
use crate::plans::seams::{CheckNextAction, CheckOutcome};
use crate::store::StoreError;
use std::collections::HashSet;

pub const MAX_FIRST_LOOK_SUGGESTIONS: usize = 5;
pub const MAX_BLOCKING_ITEMS: usize = 50;

pub(super) fn checking_step_index(plan: &Plan, step_id: &str) -> Result<usize, StoreError> {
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

fn check_blocking_count(count: usize) -> Result<(), StoreError> {
    if count > MAX_BLOCKING_ITEMS {
        return Err(StoreError::BadRequest(format!(
            "checker report has {count} blocking items; at most {MAX_BLOCKING_ITEMS} are allowed"
        )));
    }
    Ok(())
}

/// Takes the paths of the check's files out of a step a pilot reads.
pub fn hide_step_check_paths(step: &mut PlanStep) {
    if let Some(patch) = &mut step.patch {
        patch.file = None;
    }
    if let Some(cs) = &mut step.check_state {
        cs.result_file = None;
    }
}

/// Takes the paths of the check's files out of a plan a pilot reads.
pub fn hide_check_paths(plan: &mut Plan) {
    for step in &mut plan.steps {
        hide_step_check_paths(step);
    }
}

/// Reads a checker's report for `look`: one that lacks a field of that look does not fit. Whether a
/// design's report has its estimates is for `apply_check_report`, which knows the step.
pub fn read_check_report(look: i64, value: serde_json::Value) -> Result<CheckerReport, StoreError> {
    let report = if look == 1 {
        serde_json::from_value(value).map(CheckerReport::FirstLook)
    } else {
        serde_json::from_value(value).map(CheckerReport::LaterLook)
    };
    report.map_err(|e| StoreError::BadRequest(e.to_string()))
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
    let mut out = match report {
        CheckerReport::FirstLook(first) => {
            apply_first_look(&mut next, idx, step_id, look, first, at)
        }
        CheckerReport::LaterLook(later) => {
            apply_later_look(&mut next, idx, step_id, look, later, at)
        }
    }?;
    let result = |e: &&mut PlanLogEntry| e.step.as_deref() == Some(step_id);
    if let Some(entry) = out.plan.log.iter_mut().rfind(result) {
        entry.look = Some(look);
    }
    Ok(out)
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
    check_blocking_count(first.items.len() - suggestion_count)?;
    for raw in &first.items {
        check_report_text(&raw.title, "item title", true)?;
        check_report_text(&raw.evidence, "item evidence", false)?;
    }
    if first.estimates.is_none() && next.steps[idx].kind == PlanStepKind::Design {
        return Err(StoreError::BadRequest("missing field `estimates`".into()));
    }
    let resolved_estimates =
        resolve_design_estimates(next, idx, &first.estimates.unwrap_or_default())?;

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
                places: Vec::new(),
                text: None,
                look: Some(1),
            }],
            duplicate_of: None,
        });
    }
    next.steps[idx].check_state = None;
    next.steps[idx].checker_agent_id = None;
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
    check_blocking_count(later.new_blocking.len())?;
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
            places: Vec::new(),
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
                places: Vec::new(),
                text: None,
                look: Some(look),
            }],
            duplicate_of: None,
        });
    }
    next.steps[idx].check_state = None;
    next.steps[idx].checker_agent_id = None;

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
