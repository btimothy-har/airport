use crate::plans::checks::begin_check_state;
use crate::plans::contract::{
    Plan, PlanActor, PlanHoldReason, PlanItemAnswer, PlanItemKind, PlanItemState, PlanLogWhat,
    PlanState, PlanStepKind, PlanStepState,
};
use crate::plans::items::{answer_step_items, is_item_open};
use crate::plans::rules::amend::waiting_for;
use crate::plans::rules::holds::hold_plan;
use crate::plans::rules::{
    ApplyOutcome, MAX_TEXT, complete_step, is_checked, is_done, kind_to_str, opt_non_blank,
    push_log, target_index,
};
use crate::plans::seams::EndStepDecision;
use crate::store::StoreError;

fn step_state_to_str(s: PlanStepState) -> &'static str {
    match s {
        PlanStepState::Planned => "planned",
        PlanStepState::Open => "open",
        PlanStepState::Checking => "checking",
        PlanStepState::Held => "held",
        PlanStepState::Completed => "completed",
        PlanStepState::Dropped => "dropped",
    }
}

pub(super) fn start_step(
    next: &mut Plan,
    by: PlanActor,
    at: i64,
    id: String,
    spec: Option<String>,
) -> Result<bool, StoreError> {
    let idx = target_index(next, &id)?;
    if next.steps[idx].state == PlanStepState::Checking {
        return Err(waiting_for(next, "")
            .unwrap_or_else(|| StoreError::Conflict(format!("step {id} is being checked"))));
    }
    if matches!(
        next.steps[idx].state,
        PlanStepState::Open | PlanStepState::Held
    ) {
        return Ok(false);
    }
    if let Some(before) = next.steps[..idx].iter().find(|s| !is_done(s)) {
        return Err(StoreError::Conflict(format!(
            "step {id} starts once the steps before it are done: {} is {}",
            before.id,
            step_state_to_str(before.state)
        )));
    }
    let kind = next.steps[idx].kind;
    if is_checked(kind) && next.steps[idx].criteria.is_empty() {
        return Err(StoreError::Conflict(format!(
            "step {id} needs a criterion before it starts: set them with criteria"
        )));
    }
    let spec = opt_non_blank(spec);
    if spec.is_some() && kind != PlanStepKind::Build {
        return Err(StoreError::BadRequest(format!(
            "spec names a spec sheet for a build step; {id} is a {}",
            kind_to_str(kind)
        )));
    }
    let log_text = spec.clone().unwrap_or_default();
    let step = &mut next.steps[idx];
    step.state = PlanStepState::Open;
    step.started = Some(at);
    step.spec = spec;
    push_log(next, at, by, PlanLogWhat::Started, Some(id), log_text);
    Ok(true)
}

/// Starts a step on a flight-keyed plan (idempotent when already `Open`).
pub fn start_flight_step(
    plan: &Plan,
    step_id: &str,
    spec: Option<String>,
    at: i64,
) -> Result<ApplyOutcome, StoreError> {
    if plan.state != PlanState::Active {
        return Err(StoreError::Conflict(
            "the plan is not active and cannot start a step".into(),
        ));
    }
    if let Some(s) = &spec
        && s.chars().count() > MAX_TEXT
    {
        return Err(StoreError::BadRequest(format!(
            "spec is {} characters; keep it to {MAX_TEXT} or fewer",
            s.chars().count()
        )));
    }
    let mut next = plan.clone();
    let mutated = start_step(&mut next, PlanActor::Pilot, at, step_id.into(), spec)?;
    Ok(ApplyOutcome {
        plan: next,
        mutated,
    })
}

/// Answers one or more open items on an active checked step.
pub fn answer_flight_items(
    plan: &Plan,
    step_id: &str,
    answers: Vec<PlanItemAnswer>,
    at: i64,
) -> Result<Plan, StoreError> {
    if plan.state != PlanState::Active {
        return Err(StoreError::Conflict(
            "the plan is held or closed: cannot answer items".into(),
        ));
    }
    let mut next = plan.clone();
    let idx = target_index(&next, step_id)?;
    match next.steps[idx].state {
        PlanStepState::Planned => {
            return Err(StoreError::Conflict(format!(
                "step {step_id} is not started"
            )));
        }
        PlanStepState::Checking => {
            return Err(StoreError::Conflict(format!(
                "step {step_id} is already being checked"
            )));
        }
        PlanStepState::Open | PlanStepState::Held => {}
        PlanStepState::Completed | PlanStepState::Dropped => unreachable!("target_index guards"),
    }
    if !is_checked(next.steps[idx].kind) {
        return Err(StoreError::BadRequest(
            "answers are only given on checked steps".into(),
        ));
    }
    answer_step_items(&mut next.steps[idx], answers, at)?;
    Ok(next)
}

/// Ends a step on a flight-keyed plan: requires all open items to have been answered.
pub fn end_flight_step(
    plan: &Plan,
    step_id: &str,
    result: String,
    at: i64,
) -> Result<EndStepDecision, StoreError> {
    if plan.state != PlanState::Active {
        return Err(StoreError::Conflict(
            "the plan is held or closed: cannot end a step".into(),
        ));
    }
    if result.trim().is_empty() {
        return Err(StoreError::BadRequest("end needs result".into()));
    }
    if result.chars().count() > MAX_TEXT {
        return Err(StoreError::BadRequest(format!(
            "result is {} characters; keep it to {MAX_TEXT} or fewer",
            result.chars().count()
        )));
    }

    let mut next = plan.clone();
    let idx = target_index(&next, step_id)?;
    match next.steps[idx].state {
        PlanStepState::Planned => {
            return Err(StoreError::Conflict(format!(
                "step {step_id} is not started"
            )));
        }
        PlanStepState::Checking => {
            return Err(StoreError::Conflict(format!(
                "step {step_id} is already being checked"
            )));
        }
        PlanStepState::Open | PlanStepState::Held => {}
        PlanStepState::Completed | PlanStepState::Dropped => unreachable!("target_index guards"),
    }

    let kind = next.steps[idx].kind;
    if !is_checked(kind) {
        next.steps[idx].result = Some(result.clone());
        complete_step(
            &mut next,
            idx,
            PlanActor::Pilot,
            PlanLogWhat::Completed,
            result,
            at,
        );
        return Ok(EndStepDecision::Completed { plan: next });
    }

    let unanswered: Vec<&str> = next.steps[idx]
        .items
        .iter()
        .filter(|i| is_item_open(i))
        .map(|i| i.id.as_str())
        .collect();
    if !unanswered.is_empty() {
        return Err(StoreError::BadRequest(format!(
            "cannot end step {step_id} with unanswered item(s): {}",
            unanswered.join(", ")
        )));
    }

    next.steps[idx].result = Some(result.clone());
    let declined_ids: Vec<String> = next.steps[idx]
        .items
        .iter()
        .filter(|i| i.kind == PlanItemKind::Blocking && i.state == PlanItemState::Declined)
        .map(|i| i.id.clone())
        .collect();
    if !declined_ids.is_empty() {
        let dup_ids: Vec<String> = next.steps[idx]
            .items
            .iter()
            .filter(|i| {
                i.state == PlanItemState::Duplicate
                    && i.duplicate_of
                        .as_deref()
                        .is_some_and(|t| declined_ids.iter().any(|d| d == t))
            })
            .map(|i| i.id.clone())
            .collect();
        next.steps[idx].state = PlanStepState::Held;
        let text = if dup_ids.is_empty() {
            format!("declined blocking item(s): {}", declined_ids.join(", "))
        } else {
            format!(
                "declined blocking item(s): {} (with duplicate(s): {})",
                declined_ids.join(", "),
                dup_ids.join(", ")
            )
        };
        hold_plan(
            &mut next,
            PlanHoldReason::Declined,
            Some(step_id.to_string()),
            text.clone(),
            None,
            at,
        );
        push_log(
            &mut next,
            at,
            PlanActor::Pilot,
            PlanLogWhat::Held,
            Some(step_id.to_string()),
            text,
        );
        return Ok(EndStepDecision::HeldForController {
            plan: next,
            reason: PlanHoldReason::Declined,
        });
    }

    let has_fixed = next.steps[idx]
        .items
        .iter()
        .any(|i| i.kind == PlanItemKind::Blocking && i.state == PlanItemState::Fixed);
    if has_fixed {
        let info = begin_check_state(&mut next, idx, at);
        push_log(
            &mut next,
            at,
            PlanActor::Pilot,
            PlanLogWhat::Checking,
            Some(step_id.to_string()),
            result,
        );
        return Ok(EndStepDecision::StartCheck { plan: next, info });
    }

    if next.steps[idx].looks.unwrap_or(0) > 0 {
        complete_step(
            &mut next,
            idx,
            PlanActor::Pilot,
            PlanLogWhat::Completed,
            result,
            at,
        );
        return Ok(EndStepDecision::Completed { plan: next });
    }

    let info = begin_check_state(&mut next, idx, at);
    push_log(
        &mut next,
        at,
        PlanActor::Pilot,
        PlanLogWhat::Checking,
        Some(step_id.to_string()),
        result,
    );
    Ok(EndStepDecision::StartCheck { plan: next, info })
}
