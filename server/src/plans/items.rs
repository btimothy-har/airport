//! Step items, short id allocation, pilot answer validation, and patch size notices.

use crate::plans::contract::{
    Plan, PlanActor, PlanItem, PlanItemAnswer, PlanItemDisposition, PlanItemEvent,
    PlanItemHistoryEntry, PlanItemKind, PlanItemState, PlanStep, PlanStepKind, PlanStepPatch,
    PlanStepState,
};
use crate::plans::rules::{MAX_TEXT, opt_non_blank};
use crate::plans::seams::SizeNotice;
use crate::store::StoreError;
use std::collections::{HashMap, HashSet};

pub const SIZE_NOTICE_FLOOR: i64 = 200;

#[derive(Debug, Clone)]
pub(crate) struct ItemAnswerSummary {
    pub any_declined: bool,
    pub declined_ids: Vec<String>,
}

pub fn is_item_open(item: &PlanItem) -> bool {
    matches!(
        item.state,
        PlanItemState::Open | PlanItemState::StillStanding
    )
}

/// Returns true iff `step_id` is the last non-dropped `Build` step in `plan`.
pub fn is_last_build(plan: &Plan, step_id: &str) -> bool {
    plan.steps
        .iter()
        .rev()
        .find(|s| s.state != PlanStepState::Dropped && s.kind == PlanStepKind::Build)
        .is_some_and(|s| s.id == step_id)
}

pub(crate) fn next_item_id(items: &[PlanItem], kind: PlanItemKind) -> String {
    let prefix = match kind {
        PlanItemKind::Blocking => 'B',
        PlanItemKind::Suggestion => 'S',
    };
    let max_n = items
        .iter()
        .filter(|item| item.kind == kind)
        .filter_map(|item| item.id.strip_prefix(prefix)?.parse::<u64>().ok())
        .max()
        .unwrap_or(0);
    format!("{prefix}{}", max_n + 1)
}

/// Validates and applies pilot answers to all open items on `step`.
pub(crate) fn apply_item_answers(
    step: &mut PlanStep,
    answers: Vec<PlanItemAnswer>,
    at: i64,
) -> Result<ItemAnswerSummary, StoreError> {
    let mut seen_ids = HashSet::new();
    let mut by_id: HashMap<String, PlanItemAnswer> = HashMap::with_capacity(answers.len());
    for ans in answers {
        if !seen_ids.insert(ans.id.clone()) {
            return Err(StoreError::BadRequest(format!(
                "item {} was answered more than once",
                ans.id
            )));
        }
        if !step.items.iter().any(|i| i.id == ans.id) {
            return Err(StoreError::BadRequest(format!(
                "item {} is not on step {}",
                ans.id, step.id
            )));
        }
        by_id.insert(ans.id.clone(), ans);
    }

    let unanswered: Vec<&str> = step
        .items
        .iter()
        .filter(|i| is_item_open(i) && !by_id.contains_key(&i.id))
        .map(|i| i.id.as_str())
        .collect();
    if !unanswered.is_empty() {
        return Err(StoreError::BadRequest(format!(
            "cannot end step {} with unanswered item(s): {}",
            step.id,
            unanswered.join(", ")
        )));
    }

    let item_meta: HashMap<String, (PlanItemKind, PlanItemState)> = step
        .items
        .iter()
        .map(|i| (i.id.clone(), (i.kind, i.state)))
        .collect();

    for (id, ans) in &by_id {
        let (kind, state) = item_meta[id];
        if !matches!(state, PlanItemState::Open | PlanItemState::StillStanding) {
            return Err(StoreError::BadRequest(format!(
                "item {id} is already closed and cannot be answered again"
            )));
        }
        validate_answer(step, id, kind, ans, &item_meta, &by_id)?;
    }

    let mut any_declined = false;
    let mut declined_ids = Vec::new();
    for item in &mut step.items {
        let Some(ans) = by_id.get(&item.id) else {
            continue;
        };
        let reason = opt_non_blank(ans.reason.clone());
        let dup_target = opt_non_blank(ans.duplicate_of.clone());
        let (next_state, event, text) = match ans.disposition {
            PlanItemDisposition::Fixed => (PlanItemState::Fixed, PlanItemEvent::Fixed, reason),
            PlanItemDisposition::Declined => {
                any_declined = true;
                declined_ids.push(item.id.clone());
                (PlanItemState::Declined, PlanItemEvent::Declined, reason)
            }
            PlanItemDisposition::Actioned => {
                (PlanItemState::Actioned, PlanItemEvent::Actioned, reason)
            }
            PlanItemDisposition::Ignored => (PlanItemState::Ignored, PlanItemEvent::Ignored, None),
            PlanItemDisposition::Duplicate => {
                item.duplicate_of = dup_target.clone();
                (
                    PlanItemState::Duplicate,
                    PlanItemEvent::Duplicate,
                    dup_target,
                )
            }
        };
        item.state = next_state;
        item.history.push(PlanItemHistoryEntry {
            at,
            by: PlanActor::Pilot,
            event,
            text,
            look: step.looks,
        });
    }

    Ok(ItemAnswerSummary {
        any_declined,
        declined_ids,
    })
}

fn validate_answer(
    step: &PlanStep,
    id: &str,
    kind: PlanItemKind,
    ans: &PlanItemAnswer,
    item_meta: &HashMap<String, (PlanItemKind, PlanItemState)>,
    by_id: &HashMap<String, PlanItemAnswer>,
) -> Result<(), StoreError> {
    match (kind, ans.disposition) {
        (PlanItemKind::Blocking, PlanItemDisposition::Fixed) => Ok(()),
        (PlanItemKind::Blocking, PlanItemDisposition::Declined) => {
            if opt_non_blank(ans.reason.clone()).is_none() {
                return Err(StoreError::BadRequest(format!(
                    "declined blocking item {id} needs a reason"
                )));
            }
            Ok(())
        }
        (PlanItemKind::Blocking, PlanItemDisposition::Actioned | PlanItemDisposition::Ignored) => {
            Err(StoreError::BadRequest(format!(
                "blocking item {id} must be answered fixed, declined, or duplicate"
            )))
        }
        (
            PlanItemKind::Suggestion,
            PlanItemDisposition::Actioned | PlanItemDisposition::Ignored,
        ) => Ok(()),
        (PlanItemKind::Suggestion, PlanItemDisposition::Fixed | PlanItemDisposition::Declined) => {
            Err(StoreError::BadRequest(format!(
                "suggestion {id} must be answered actioned, ignored, or duplicate"
            )))
        }
        (_, PlanItemDisposition::Duplicate) => {
            let target = opt_non_blank(ans.duplicate_of.clone()).ok_or_else(|| {
                StoreError::BadRequest(format!(
                    "duplicate answer for {id} needs duplicate_of naming another item id"
                ))
            })?;
            if target == id {
                return Err(StoreError::BadRequest(format!(
                    "item {id} cannot be a duplicate of itself"
                )));
            }
            let Some(&(target_kind, target_state)) = item_meta.get(&target) else {
                return Err(StoreError::BadRequest(format!(
                    "duplicate target {target} is not on step {}",
                    step.id
                )));
            };
            if target_kind != kind {
                return Err(StoreError::BadRequest(format!(
                    "item {id} cannot be a duplicate of {target} (different item kind)"
                )));
            }
            if target_state == PlanItemState::Duplicate
                || by_id
                    .get(&target)
                    .is_some_and(|a| a.disposition == PlanItemDisposition::Duplicate)
            {
                return Err(StoreError::BadRequest(format!(
                    "duplicate target {target} cannot itself be a duplicate"
                )));
            }
            if matches!(
                target_state,
                PlanItemState::Declined | PlanItemState::Ignored
            ) || by_id.get(&target).is_some_and(|a| {
                matches!(
                    a.disposition,
                    PlanItemDisposition::Declined | PlanItemDisposition::Ignored
                )
            }) {
                return Err(StoreError::BadRequest(format!(
                    "duplicate target {target} cannot be declined or ignored"
                )));
            }
            if kind == PlanItemKind::Blocking {
                let target_is_fixed = target_state == PlanItemState::Fixed
                    || by_id
                        .get(&target)
                        .is_some_and(|a| a.disposition == PlanItemDisposition::Fixed);
                if !target_is_fixed {
                    return Err(StoreError::BadRequest(format!(
                        "blocking duplicate target {target} must be fixed and pending verification"
                    )));
                }
            }
            Ok(())
        }
    }
}

/// Records the step's measured change; the notice is the first one of a step past its estimate.
pub fn record_step_patch(
    plan: &Plan,
    step_id: &str,
    patch: PlanStepPatch,
) -> Result<(Plan, Option<SizeNotice>), StoreError> {
    let mut next = plan.clone();
    let step = next
        .steps
        .iter_mut()
        .find(|s| s.id == step_id)
        .ok_or_else(|| StoreError::BadRequest(format!("step {step_id} is not in the plan")))?;
    let actual = patch.added.saturating_add(patch.deleted);
    let notice = if !step.size_noticed
        && step.kind == PlanStepKind::Build
        && let Some(est) = step.estimate_lines
        && est > 0
        && actual >= SIZE_NOTICE_FLOOR
        && (actual as i128) * 2 > (est as i128) * 3
    {
        Some(SizeNotice {
            step_id: step.id.clone(),
            estimate_lines: est,
            actual_lines: actual,
        })
    } else {
        None
    };
    step.size_noticed |= notice.is_some();
    step.patch = Some(patch);
    Ok((next, notice))
}

pub(crate) fn check_report_text(
    text: &str,
    field: &str,
    require_non_blank: bool,
) -> Result<(), StoreError> {
    if require_non_blank && text.trim().is_empty() {
        return Err(StoreError::BadRequest(format!(
            "checker report {field} must be non-blank"
        )));
    }
    let len = text.chars().count();
    if len > MAX_TEXT {
        return Err(StoreError::BadRequest(format!(
            "checker report {field} is {len} characters; keep it to {MAX_TEXT} or fewer"
        )));
    }
    Ok(())
}

pub(crate) fn resolve_design_estimates(
    plan: &Plan,
    idx: usize,
    estimates: &std::collections::BTreeMap<String, i64>,
) -> Result<Vec<(usize, i64)>, StoreError> {
    if estimates.is_empty() {
        return Ok(Vec::new());
    }
    if plan.steps[idx].kind != PlanStepKind::Design {
        return Err(StoreError::BadRequest(
            "estimates are only allowed on a design step's first look".into(),
        ));
    }
    let mut out = Vec::with_capacity(estimates.len());
    for (target_key, &lines) in estimates {
        if lines < 1 {
            return Err(StoreError::BadRequest(format!(
                "estimate for {target_key} must be positive"
            )));
        }
        let target_id = target_key
            .split_once(':')
            .map_or(target_key.as_str(), |(_, id)| id);
        let Some(target_idx) = plan.steps.iter().position(|s| s.id == target_id) else {
            return Err(StoreError::BadRequest(format!(
                "estimate target {target_key} is not a following build step"
            )));
        };
        let target = &plan.steps[target_idx];
        if target_idx <= idx
            || target.kind != PlanStepKind::Build
            || target.state == PlanStepState::Dropped
        {
            return Err(StoreError::BadRequest(format!(
                "estimate target {target_key} is not a following build step"
            )));
        }
        out.push((target_idx, lines));
    }
    Ok(out)
}
