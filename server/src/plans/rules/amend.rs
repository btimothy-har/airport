use crate::plans::contract::{
    NewFlightPlanStep, NewPlanStep, Plan, PlanActor, PlanHoldReason, PlanLogWhat, PlanState,
    PlanStep, PlanStepKind, PlanStepState, PlanText,
};
use crate::plans::rules::holds::hold_plan;
use crate::plans::rules::{
    filled_texts, is_checked, is_done, is_valid_step_id, opt_non_blank, planned_flight_step,
    planned_step, push_log, step_name, target_index,
};
use crate::store::StoreError;

pub(super) fn ends_in_review(steps: &[PlanStep]) -> bool {
    steps
        .iter()
        .rev()
        .find(|s| s.state != PlanStepState::Dropped)
        .is_some_and(|s| s.kind == PlanStepKind::Review)
}

fn not_ending_in_review(steps: &[PlanStep]) -> StoreError {
    let last = steps
        .iter()
        .rev()
        .find(|s| s.state != PlanStepState::Dropped)
        .expect("caller checks at least one non-dropped step");
    StoreError::Conflict(format!(
        "a plan ends with a review: this would leave {} as the last step; put the change before the plan's last review, or add a review after {} first",
        step_name(last.kind, &last.id),
        last.id
    ))
}

pub(super) fn waiting_for(plan: &Plan, then: &str) -> Option<StoreError> {
    plan.steps
        .iter()
        .find(|s| s.state == PlanStepState::Checking)
        .map(|s| {
            StoreError::Conflict(format!(
                "step {} is being checked: wait for its verdict{then}",
                s.id
            ))
        })
}

fn placement(steps: &[PlanStep], after: Option<&str>, subject: &str) -> Result<usize, StoreError> {
    let open = steps
        .iter()
        .position(|s| matches!(s.state, PlanStepState::Open | PlanStepState::Held));
    let Some(after_id) = after else {
        return Ok(match open {
            Some(i) => i + 1,
            None => steps
                .iter()
                .position(|s| !is_done(s))
                .unwrap_or(steps.len()),
        });
    };
    let Some(idx) = steps.iter().position(|s| s.id == after_id) else {
        return Err(StoreError::BadRequest(format!(
            "after: step {after_id} is not in the plan"
        )));
    };
    let floor = match open {
        Some(i) => Some(i),
        None => steps
            .iter()
            .rposition(|s| s.state == PlanStepState::Completed),
    };
    if let Some(f) = floor
        && idx < f
    {
        return Err(StoreError::Conflict(format!(
            "{subject} goes after {} or later",
            steps[f].id
        )));
    }
    Ok(idx + 1)
}

pub(super) fn add_step(
    next: &mut Plan,
    by: PlanActor,
    at: i64,
    step: NewPlanStep,
    after: Option<String>,
    reason: String,
) -> Result<(), StoreError> {
    if reason.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "add needs reason: why the plan gets this step".into(),
        ));
    }
    if let Some(err) = waiting_for(next, "") {
        return Err(err);
    }
    if !is_valid_step_id(&step.id) {
        return Err(StoreError::BadRequest(format!(
            "step id {:?} is invalid; use lowercase letters, digits and hyphens",
            step.id
        )));
    }
    if next.steps.iter().any(|s| s.id == step.id) {
        return Err(StoreError::Conflict(format!(
            "step id \"{}\" repeats; give each step its own id",
            step.id
        )));
    }
    if step.goal.trim().is_empty() {
        return Err(StoreError::BadRequest(format!(
            "step {} needs a goal",
            step_name(step.kind, &step.id)
        )));
    }
    let after = opt_non_blank(after);
    let place = placement(&next.steps, after.as_deref(), "a new step")?;
    let added_id = step.id.clone();
    next.steps.insert(place, planned_step(step));
    if !ends_in_review(&next.steps) {
        return Err(not_ending_in_review(&next.steps));
    }
    push_log(next, at, by, PlanLogWhat::Added, Some(added_id), reason);
    Ok(())
}

pub(super) fn move_step(
    next: &mut Plan,
    by: PlanActor,
    at: i64,
    id: String,
    after: Option<String>,
    reason: String,
) -> Result<(), StoreError> {
    if reason.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "move needs reason: why the step moves".into(),
        ));
    }
    if let Some(err) = waiting_for(next, "") {
        return Err(err);
    }
    let from = target_index(next, &id)?;
    if next.steps[from].state == PlanStepState::Open {
        return Err(StoreError::Conflict(format!(
            "step {id} is open and stays where it is"
        )));
    }
    let after = opt_non_blank(after);
    let place = placement(&next.steps, after.as_deref(), &format!("step {id}"))?;
    let step = next.steps.remove(from);
    let dest = if place > from { place - 1 } else { place };
    next.steps.insert(dest, step);
    if !ends_in_review(&next.steps) {
        return Err(not_ending_in_review(&next.steps));
    }
    push_log(next, at, by, PlanLogWhat::Moved, Some(id), reason);
    Ok(())
}

pub(super) fn drop_step(
    next: &mut Plan,
    by: PlanActor,
    at: i64,
    id: String,
    reason: String,
) -> Result<(), StoreError> {
    if reason.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "drop needs reason: why the step goes".into(),
        ));
    }
    if let Some(err) = waiting_for(next, ", then ask to drop it") {
        return Err(err);
    }
    let idx = target_index(next, &id)?;
    let others_left = next
        .steps
        .iter()
        .enumerate()
        .any(|(i, s)| i != idx && s.state != PlanStepState::Dropped);
    if !others_left {
        return Err(StoreError::Conflict(
            "the plan needs a step left: a person stops a plan with /flightplan stop".into(),
        ));
    }
    let remaining: Vec<PlanStep> = next
        .steps
        .iter()
        .enumerate()
        .filter(|(i, _)| *i != idx)
        .map(|(_, s)| s.clone())
        .collect();
    if !ends_in_review(&remaining) {
        return Err(not_ending_in_review(&remaining));
    }
    if next.steps[idx].state == PlanStepState::Planned {
        next.steps[idx].state = PlanStepState::Dropped;
        next.steps[idx].dropped = Some(reason.clone());
        next.steps[idx].finished = Some(at);
        push_log(next, at, by, PlanLogWhat::Dropped, Some(id), reason);
    } else {
        hold_plan(
            next,
            PlanHoldReason::Drop,
            Some(id.clone()),
            reason.clone(),
            None,
            at,
        );
        push_log(next, at, by, PlanLogWhat::Asked, Some(id), reason);
    }
    Ok(())
}

pub(super) fn change_criteria(
    next: &mut Plan,
    by: PlanActor,
    at: i64,
    id: String,
    criteria: Vec<PlanText>,
    reason: String,
) -> Result<(), StoreError> {
    if reason.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "criteria needs reason: why the criteria change".into(),
        ));
    }
    if let Some(err) = waiting_for(next, ", then ask to change its criteria") {
        return Err(err);
    }
    let idx = target_index(next, &id)?;
    let criteria = filled_texts(criteria);
    if is_checked(next.steps[idx].kind) && criteria.is_empty() {
        return Err(StoreError::BadRequest(format!(
            "step {id} is checked: it keeps at least one criterion"
        )));
    }
    if next.steps[idx].state == PlanStepState::Planned {
        next.steps[idx].criteria = criteria;
        push_log(next, at, by, PlanLogWhat::Changed, Some(id), reason);
    } else {
        hold_plan(
            next,
            PlanHoldReason::Criteria,
            Some(id.clone()),
            reason.clone(),
            Some(criteria),
            at,
        );
        push_log(next, at, by, PlanLogWhat::Asked, Some(id), reason);
    }
    Ok(())
}

pub(super) fn change_objective(
    next: &mut Plan,
    by: PlanActor,
    at: i64,
    objectives: Vec<PlanText>,
    reason: String,
) -> Result<(), StoreError> {
    if reason.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "objective needs reason: why the objective changes".into(),
        ));
    }
    if let Some(err) = waiting_for(next, ", then ask to change the objective") {
        return Err(err);
    }
    let objectives = filled_texts(objectives);
    if objectives.is_empty() {
        return Err(StoreError::BadRequest(
            "objective needs objectives: the work you were given, one or more".into(),
        ));
    }
    hold_plan(
        next,
        PlanHoldReason::Objective,
        None,
        reason.clone(),
        Some(objectives),
        at,
    );
    push_log(next, at, by, PlanLogWhat::Asked, None, reason);
    Ok(())
}

/// Adds a step to a flight-keyed plan (no trailing-review rule; rejects `Review` kind).
pub fn add_flight_step(
    plan: &Plan,
    step: NewFlightPlanStep,
    after: Option<String>,
    reason: String,
    at: i64,
) -> Result<Plan, StoreError> {
    if plan.state != PlanState::Active {
        return Err(StoreError::Conflict(
            "the plan is held or closed: cannot add a step".into(),
        ));
    }
    if step.kind == PlanStepKind::Review {
        return Err(StoreError::BadRequest(
            "review steps are not part of flight plans; checks cover build steps".into(),
        ));
    }
    if reason.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "add needs reason: why the plan gets this step".into(),
        ));
    }
    let mut next = plan.clone();
    if let Some(err) = waiting_for(&next, "") {
        return Err(err);
    }
    if !is_valid_step_id(&step.id) {
        return Err(StoreError::BadRequest(format!(
            "step id {:?} is invalid; use lowercase letters, digits and hyphens",
            step.id
        )));
    }
    if next.steps.iter().any(|s| s.id == step.id) {
        return Err(StoreError::Conflict(format!(
            "step id \"{}\" repeats; give each step its own id",
            step.id
        )));
    }
    if step.goal.trim().is_empty() {
        return Err(StoreError::BadRequest(format!(
            "step {} needs a goal",
            step_name(step.kind, &step.id)
        )));
    }
    if let Some(est) = step.estimate_lines
        && est < 1
    {
        return Err(StoreError::BadRequest(format!(
            "estimate_lines for step {} must be positive",
            step.id
        )));
    }
    let after = opt_non_blank(after);
    let place = placement(&next.steps, after.as_deref(), "a new step")?;
    let added_id = step.id.clone();
    next.steps.insert(place, planned_flight_step(step));
    push_log(
        &mut next,
        at,
        PlanActor::Pilot,
        PlanLogWhat::Added,
        Some(added_id),
        reason,
    );
    Ok(next)
}

/// Moves a planned step on a flight-keyed plan (no trailing-review rule).
pub fn move_flight_step(
    plan: &Plan,
    id: &str,
    after: Option<String>,
    reason: String,
    at: i64,
) -> Result<Plan, StoreError> {
    if plan.state != PlanState::Active {
        return Err(StoreError::Conflict(
            "the plan is held or closed: cannot move a step".into(),
        ));
    }
    if reason.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "move needs reason: why the step moves".into(),
        ));
    }
    let mut next = plan.clone();
    if let Some(err) = waiting_for(&next, "") {
        return Err(err);
    }
    let from = target_index(&next, id)?;
    if matches!(
        next.steps[from].state,
        PlanStepState::Open | PlanStepState::Held
    ) {
        return Err(StoreError::Conflict(format!(
            "step {id} is open and stays where it is"
        )));
    }
    let after = opt_non_blank(after);
    let place = placement(&next.steps, after.as_deref(), &format!("step {id}"))?;
    let step = next.steps.remove(from);
    let dest = if place > from { place - 1 } else { place };
    next.steps.insert(dest, step);
    push_log(
        &mut next,
        at,
        PlanActor::Pilot,
        PlanLogWhat::Moved,
        Some(id.to_string()),
        reason,
    );
    Ok(next)
}

/// Drops a step on a flight-keyed plan (no trailing-review rule; open/held step holds for controller).
pub fn drop_flight_step(
    plan: &Plan,
    id: &str,
    reason: String,
    at: i64,
) -> Result<Plan, StoreError> {
    if plan.state != PlanState::Active {
        return Err(StoreError::Conflict(
            "the plan is held or closed: cannot drop a step".into(),
        ));
    }
    if reason.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "drop needs reason: why the step goes".into(),
        ));
    }
    let mut next = plan.clone();
    if let Some(err) = waiting_for(&next, ", then ask to drop it") {
        return Err(err);
    }
    let idx = target_index(&next, id)?;
    let others_left = next
        .steps
        .iter()
        .enumerate()
        .any(|(i, s)| i != idx && s.state != PlanStepState::Dropped);
    if !others_left {
        return Err(StoreError::Conflict(
            "the plan needs a step left: a person stops a plan with /flightplan stop".into(),
        ));
    }
    if next.steps[idx].state == PlanStepState::Planned {
        next.steps[idx].state = PlanStepState::Dropped;
        next.steps[idx].dropped = Some(reason.clone());
        next.steps[idx].finished = Some(at);
        push_log(
            &mut next,
            at,
            PlanActor::Pilot,
            PlanLogWhat::Dropped,
            Some(id.to_string()),
            reason,
        );
    } else {
        hold_plan(
            &mut next,
            PlanHoldReason::Drop,
            Some(id.to_string()),
            reason.clone(),
            None,
            at,
        );
        push_log(
            &mut next,
            at,
            PlanActor::Pilot,
            PlanLogWhat::Asked,
            Some(id.to_string()),
            reason,
        );
    }
    Ok(next)
}
