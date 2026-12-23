//! Step items, short id allocation, pilot answer validation, and patch size notices.

use crate::plans::contract::{
    Plan, PlanActor, PlanItem, PlanItemAnswer, PlanItemDisposition, PlanItemEvent,
    PlanItemHistoryEntry, PlanItemKind, PlanItemState, PlanStep, PlanStepKind, PlanStepPatch,
    PlanStepState,
};
use crate::plans::rules::{MAX_TEXT, opt_non_blank};
use crate::plans::seams::SizeNotice;
use crate::store::StoreError;
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

pub const SIZE_NOTICE_FLOOR: i64 = 200;
pub const MAX_PLACES: usize = 50;
pub const MAX_PLACE_LEN: usize = 512;

static DISALLOWED_PLACE_CHAR_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u{2028}\u{2029}]")
        .expect("valid DISALLOWED_PLACE_CHAR_RE")
});
struct ValidatedAnswer {
    places: Vec<String>,
    text: Option<String>,
    duplicate_of: Option<String>,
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

fn strip_scheme(s: &str) -> &str {
    if let Some((scheme, rest)) = s.split_once("://")
        && !scheme.is_empty()
        && scheme
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.'))
    {
        rest
    } else {
        s
    }
}

fn parse_positive_u64(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    s.parse::<u64>().ok().filter(|&n| n >= 1)
}

fn is_valid_line_suffix(suffix: &str) -> bool {
    if let Some((from_s, to_s)) = suffix.split_once('-') {
        match (parse_positive_u64(from_s), parse_positive_u64(to_s)) {
            (Some(from), Some(to)) => to >= from,
            _ => false,
        }
    } else {
        parse_positive_u64(suffix).is_some()
    }
}

/// Validates one place reference (`path`, `path:line`, or `path:from-to`, with optional `scheme://`).
pub fn validate_place(item_id: &str, raw: &str) -> Result<String, StoreError> {
    if DISALLOWED_PLACE_CHAR_RE.is_match(raw) {
        return Err(StoreError::BadRequest(format!(
            "place for item {item_id} cannot contain control, line/paragraph separator, or invisible format characters"
        )));
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(StoreError::BadRequest(format!(
            "item {item_id} has an empty place"
        )));
    }
    let char_count = trimmed.chars().count();
    if char_count > MAX_PLACE_LEN {
        return Err(StoreError::BadRequest(format!(
            "place for item {item_id} is {char_count} characters; keep it to {MAX_PLACE_LEN} or fewer"
        )));
    }
    let body = strip_scheme(trimmed);
    let search_start = body.rfind('/').map_or(0, |i| i + 1);
    let path_part = if let Some(rel_colon) = body[search_start..].rfind(':') {
        let colon_idx = search_start + rel_colon;
        let (p, suffix) = (&body[..colon_idx], &body[colon_idx + 1..]);
        if !is_valid_line_suffix(suffix) {
            return Err(StoreError::BadRequest(format!(
                "invalid place {trimmed:?} for item {item_id}: line suffix must be <line> or <from>-<to>"
            )));
        }
        p
    } else {
        body
    };
    if path_part.is_empty() || path_part == "." || path_part == "/" || path_part.starts_with(':') {
        return Err(StoreError::BadRequest(format!(
            "invalid place {trimmed:?} for item {item_id}: path is missing or invalid"
        )));
    }
    Ok(trimmed.to_string())
}

fn disposition_to_str(d: PlanItemDisposition) -> &'static str {
    match d {
        PlanItemDisposition::Fixed => "fixed",
        PlanItemDisposition::Declined => "declined",
        PlanItemDisposition::Actioned => "actioned",
        PlanItemDisposition::Ignored => "ignored",
        PlanItemDisposition::Duplicate => "duplicate",
    }
}

/// Validates and applies pilot answers to one or more open items on `step`.
pub(crate) fn answer_step_items(
    step: &mut PlanStep,
    answers: Vec<PlanItemAnswer>,
    at: i64,
) -> Result<(), StoreError> {
    if answers.is_empty() {
        return Err(StoreError::BadRequest(
            "answers must include at least one item".into(),
        ));
    }
    let mut seen_ids = HashSet::new();
    let mut by_id: HashMap<String, PlanItemAnswer> = HashMap::with_capacity(answers.len());
    for ans in answers {
        if !seen_ids.insert(ans.item.clone()) {
            return Err(StoreError::BadRequest(format!(
                "item {} was answered more than once",
                ans.item
            )));
        }
        if !step.items.iter().any(|i| i.id == ans.item) {
            return Err(StoreError::BadRequest(format!(
                "item {} is not on step {}",
                ans.item, step.id
            )));
        }
        by_id.insert(ans.item.clone(), ans);
    }

    let item_meta: HashMap<String, (PlanItemKind, PlanItemState)> = step
        .items
        .iter()
        .map(|i| (i.id.clone(), (i.kind, i.state)))
        .collect();

    let mut validated: HashMap<String, ValidatedAnswer> = HashMap::with_capacity(by_id.len());
    for (id, ans) in &by_id {
        let (kind, state) = item_meta[id];
        if !matches!(state, PlanItemState::Open | PlanItemState::StillStanding) {
            return Err(StoreError::BadRequest(format!(
                "item {id} is already closed and cannot be answered again"
            )));
        }
        let v = validate_answer(step, id, kind, ans, &item_meta, &by_id)?;
        validated.insert(id.clone(), v);
    }

    for item in &mut step.items {
        let Some(ans) = by_id.get(&item.id) else {
            continue;
        };
        let v = validated.remove(&item.id).expect("validated above");
        let (next_state, event) = match ans.disposition {
            PlanItemDisposition::Fixed => (PlanItemState::Fixed, PlanItemEvent::Fixed),
            PlanItemDisposition::Declined => (PlanItemState::Declined, PlanItemEvent::Declined),
            PlanItemDisposition::Actioned => (PlanItemState::Actioned, PlanItemEvent::Actioned),
            PlanItemDisposition::Ignored => (PlanItemState::Ignored, PlanItemEvent::Ignored),
            PlanItemDisposition::Duplicate => {
                item.duplicate_of = v.duplicate_of;
                (PlanItemState::Duplicate, PlanItemEvent::Duplicate)
            }
        };
        item.state = next_state;
        item.history.push(PlanItemHistoryEntry {
            at,
            by: PlanActor::Pilot,
            event,
            places: v.places,
            text: v.text,
            look: step.looks,
        });
    }

    Ok(())
}

fn reject_duplicate_dep(
    step: &PlanStep,
    id: &str,
    disposition: PlanItemDisposition,
) -> Result<(), StoreError> {
    if let Some(dep) = step
        .items
        .iter()
        .find(|other| other.id != id && other.duplicate_of.as_deref() == Some(id))
    {
        return Err(StoreError::BadRequest(format!(
            "item {id} cannot be answered {} because {} is already a duplicate of it",
            disposition_to_str(disposition),
            dep.id
        )));
    }
    Ok(())
}

fn check_reason_len(id: &str, reason: &Option<String>) -> Result<(), StoreError> {
    if let Some(r) = reason
        && r.chars().count() > MAX_TEXT
    {
        return Err(StoreError::BadRequest(format!(
            "reason for item {id} is {} characters; keep it to {MAX_TEXT} or fewer",
            r.chars().count()
        )));
    }
    Ok(())
}

fn validate_answer(
    step: &PlanStep,
    id: &str,
    kind: PlanItemKind,
    ans: &PlanItemAnswer,
    item_meta: &HashMap<String, (PlanItemKind, PlanItemState)>,
    by_id: &HashMap<String, PlanItemAnswer>,
) -> Result<ValidatedAnswer, StoreError> {
    match (kind, ans.disposition) {
        (PlanItemKind::Blocking, PlanItemDisposition::Fixed)
        | (PlanItemKind::Suggestion, PlanItemDisposition::Actioned) => {
            if opt_non_blank(ans.duplicate_of.clone()).is_some() {
                return Err(StoreError::BadRequest(format!(
                    "item {id} answered {} cannot include duplicate_of",
                    disposition_to_str(ans.disposition)
                )));
            }
            check_reason_len(id, &ans.reason)?;
            if ans.places.is_empty() {
                return Err(StoreError::BadRequest(format!(
                    "item {id} answered {} requires at least one place",
                    disposition_to_str(ans.disposition)
                )));
            }
            if ans.places.len() > MAX_PLACES {
                return Err(StoreError::BadRequest(format!(
                    "item {id} has {} places; keep it to {MAX_PLACES} or fewer",
                    ans.places.len()
                )));
            }
            let mut places = Vec::with_capacity(ans.places.len());
            for raw in &ans.places {
                places.push(validate_place(id, raw)?);
            }
            Ok(ValidatedAnswer {
                places,
                text: opt_non_blank(ans.reason.clone()),
                duplicate_of: None,
            })
        }
        (PlanItemKind::Blocking, PlanItemDisposition::Declined)
        | (PlanItemKind::Suggestion, PlanItemDisposition::Ignored) => {
            if !ans.places.is_empty() {
                return Err(StoreError::BadRequest(format!(
                    "item {id} answered {} cannot include places",
                    disposition_to_str(ans.disposition)
                )));
            }
            if opt_non_blank(ans.duplicate_of.clone()).is_some() {
                return Err(StoreError::BadRequest(format!(
                    "item {id} answered {} cannot include duplicate_of",
                    disposition_to_str(ans.disposition)
                )));
            }
            check_reason_len(id, &ans.reason)?;
            let Some(reason) = opt_non_blank(ans.reason.clone()) else {
                return Err(StoreError::BadRequest(format!(
                    "item {id} answered {} needs a reason",
                    disposition_to_str(ans.disposition)
                )));
            };
            Ok(ValidatedAnswer {
                places: Vec::new(),
                text: Some(reason),
                duplicate_of: None,
            })
        }
        (PlanItemKind::Blocking, PlanItemDisposition::Actioned | PlanItemDisposition::Ignored) => {
            Err(StoreError::BadRequest(format!(
                "blocking item {id} must be answered fixed, declined, or duplicate"
            )))
        }
        (PlanItemKind::Suggestion, PlanItemDisposition::Fixed | PlanItemDisposition::Declined) => {
            Err(StoreError::BadRequest(format!(
                "suggestion {id} must be answered actioned, ignored, or duplicate"
            )))
        }
        (_, PlanItemDisposition::Duplicate) => {
            if !ans.places.is_empty() {
                return Err(StoreError::BadRequest(format!(
                    "item {id} answered duplicate cannot include places"
                )));
            }
            if opt_non_blank(ans.reason.clone()).is_some() {
                return Err(StoreError::BadRequest(format!(
                    "item {id} answered duplicate cannot include reason"
                )));
            }
            reject_duplicate_dep(step, id, ans.disposition)?;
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
            match kind {
                PlanItemKind::Blocking => {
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
                PlanItemKind::Suggestion => {
                    let target_is_valid = matches!(
                        target_state,
                        PlanItemState::Actioned | PlanItemState::Resolved | PlanItemState::Accepted
                    ) || by_id
                        .get(&target)
                        .is_some_and(|a| a.disposition == PlanItemDisposition::Actioned);
                    if !target_is_valid {
                        return Err(StoreError::BadRequest(format!(
                            "suggestion duplicate target {target} must already be actioned, resolved, or accepted"
                        )));
                    }
                }
            }
            Ok(ValidatedAnswer {
                places: Vec::new(),
                text: Some(target.clone()),
                duplicate_of: Some(target),
            })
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
