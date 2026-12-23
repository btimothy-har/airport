use crate::plans::contract::{
    CreateFlightPlanRequest, Plan, PlanActor, PlanLogEntry, PlanLogWhat, PlanState, PlanText,
};
use crate::plans::rules::{
    HEADLINE_MAX, MAX_TEXT, PlanChange, filled_texts, is_valid_step_id, planned_flight_step,
    step_name,
};
use crate::store::StoreError;
use std::collections::HashSet;

fn actor_to_str(a: PlanActor) -> &'static str {
    match a {
        PlanActor::Pilot => "pilot",
        PlanActor::Checker => "checker",
        PlanActor::Controller => "controller",
        PlanActor::Person => "person",
        PlanActor::Program => "program",
    }
}

fn check_len(text: &str, field: &str) -> Result<(), StoreError> {
    let len = text.chars().count();
    if len > MAX_TEXT {
        return Err(StoreError::BadRequest(format!(
            "{field} is {len} characters; keep it to {MAX_TEXT} or fewer"
        )));
    }
    Ok(())
}

fn check_texts_len(items: &[PlanText], field: &str) -> Result<(), StoreError> {
    for item in items {
        check_len(&item.0, field)?;
    }
    Ok(())
}

/// First line of `text` collapsed to single spaces and capped at 200 code points, matching `core/store/plans.ts`.
pub fn headline(text: &str) -> String {
    let first_line = text.trim().split('\n').next().unwrap_or("");
    let collapsed: String = first_line.split_whitespace().collect::<Vec<_>>().join(" ");
    let chars: Vec<char> = collapsed.chars().collect();
    if chars.len() <= HEADLINE_MAX {
        return collapsed;
    }
    let kept = &chars[..HEADLINE_MAX - 1];
    let space = if chars[HEADLINE_MAX - 1] == ' ' {
        Some(kept.len())
    } else {
        kept.iter().rposition(|&c| c == ' ')
    };
    let word_end = chars[HEADLINE_MAX - 1..]
        .iter()
        .position(|&c| c == ' ')
        .map(|rel| HEADLINE_MAX - 1 + rel)
        .unwrap_or(chars.len());
    let cut = match space {
        Some(sp) if sp > 0 && word_end.saturating_sub(sp + 1) <= HEADLINE_MAX => sp,
        _ => kept.len(),
    };
    let prefix: String = kept[..cut].iter().collect();
    format!("{prefix}…")
}

/// Files a flight-keyed plan: 1+ steps (single `build` allowed), no `review` step, no 2-step minimum.
pub fn new_flight_plan(req: CreateFlightPlanRequest, at: i64) -> Result<Plan, StoreError> {
    let flight_id = airport_protocol::FlightId::new(req.flight_id.as_str().trim());
    if flight_id.as_str().is_empty() {
        return Err(StoreError::BadRequest("flight_id must be non-empty".into()));
    }
    check_len(flight_id.as_str(), "flight_id")?;
    check_len(&req.base, "base")?;
    check_texts_len(&req.objectives, "objectives")?;
    let objectives = filled_texts(req.objectives);
    if objectives.is_empty() {
        return Err(StoreError::BadRequest(
            "file needs objectives: the work you were given, one or more".into(),
        ));
    }
    if req.steps.is_empty() {
        return Err(StoreError::BadRequest(
            "a plan needs at least one step".into(),
        ));
    }
    let mut seen = HashSet::new();
    let mut steps = Vec::with_capacity(req.steps.len());
    for step in req.steps {
        if !is_valid_step_id(&step.id) {
            return Err(StoreError::BadRequest(format!(
                "step id {:?} is invalid; use lowercase letters, digits and hyphens",
                step.id
            )));
        }
        check_len(&step.id, "id")?;
        if !seen.insert(step.id.clone()) {
            return Err(StoreError::BadRequest(format!(
                "step id \"{}\" repeats; give each step its own id",
                step.id
            )));
        }
        check_len(&step.goal, "goal")?;
        if step.goal.trim().is_empty() {
            return Err(StoreError::BadRequest(format!(
                "step {} needs a goal",
                step_name(step.kind, &step.id)
            )));
        }
        check_texts_len(&step.criteria, "criteria")?;
        if let Some(est) = step.estimate_lines
            && est < 1
        {
            return Err(StoreError::BadRequest(format!(
                "estimate_lines for step {} must be positive",
                step.id
            )));
        }
        steps.push(planned_flight_step(step));
    }
    let log = vec![PlanLogEntry {
        seq: 1,
        at,
        who: PlanActor::Pilot,
        what: PlanLogWhat::Filed,
        step: None,
        look: None,
        text: headline(&objectives[0].0),
    }];
    Ok(Plan {
        id: 0,
        flight_id: Some(flight_id),
        callsign: None,
        state: PlanState::Active,
        base: req.base,
        filed: at,
        closed: None,
        ended: None,
        hold: None,
        holds: 0,
        objectives,
        tickets: req.tickets,
        steps,
        log,
    })
}

pub(super) fn check_change_lengths(change: &PlanChange) -> Result<(), StoreError> {
    match change {
        PlanChange::Criteria {
            id,
            criteria,
            reason,
        } => {
            check_len(id, "id")?;
            check_texts_len(criteria, "criteria")?;
            check_len(reason, "reason")?;
        }
        PlanChange::Objective { objectives, reason } => {
            check_texts_len(objectives, "objectives")?;
            check_len(reason, "reason")?;
        }
        PlanChange::Stop { reason } => {
            check_len(reason, "reason")?;
        }
    }
    Ok(())
}

pub(super) fn check_plan_state_allows(plan: &Plan, change: &PlanChange) -> Result<(), StoreError> {
    if let Some(ended) = &plan.ended {
        return Err(StoreError::Conflict(format!(
            "the plan was ended by {}: {:?}",
            actor_to_str(ended.by),
            ended.reason
        )));
    }
    match plan.state {
        PlanState::Complete => Err(StoreError::Conflict("the plan is complete".into())),
        PlanState::Ended => Err(StoreError::Conflict("the plan is ended".into())),
        PlanState::Held if !matches!(change, PlanChange::Stop { .. }) => Err(StoreError::Conflict(
            "the plan is held: answer the hold or stop the plan".into(),
        )),
        _ => Ok(()),
    }
}
