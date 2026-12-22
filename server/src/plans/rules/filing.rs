use crate::plans::contract::{
    CreateFlightPlanRequest, CreatePlanRequest, Plan, PlanAct, PlanActor, PlanLogEntry,
    PlanLogWhat, PlanState, PlanStepKind, PlanText,
};
use crate::plans::rules::amend::ends_in_review;
use crate::plans::rules::{
    HEADLINE_MAX, MAX_TEXT, filled_texts, is_valid_step_id, planned_flight_step, planned_step,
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

pub fn new_plan(req: CreatePlanRequest, at: i64) -> Result<Plan, StoreError> {
    const MAX_IMPORT_ID: i64 = (1_i64 << 53) - 1;
    if let Some(id) = req.id
        && !(1..=MAX_IMPORT_ID).contains(&id)
    {
        return Err(StoreError::BadRequest(format!(
            "plan id must be between 1 and {MAX_IMPORT_ID}"
        )));
    }
    let session = req.omp_session_id.trim().to_string();
    if session.is_empty() {
        return Err(StoreError::BadRequest(
            "omp_session_id must be non-empty".into(),
        ));
    }
    check_len(&session, "omp_session_id")?;
    check_len(&req.base, "base")?;
    check_texts_len(&req.objectives, "objectives")?;
    let objectives = filled_texts(req.objectives);
    if objectives.is_empty() {
        return Err(StoreError::BadRequest(
            "file needs objectives: the work you were given, one or more".into(),
        ));
    }
    if req.steps.len() < 2 {
        return Err(StoreError::BadRequest(
            "a plan needs at least two steps; the smallest plan is a build and its review".into(),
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
        steps.push(planned_step(step));
    }
    if !ends_in_review(&steps) {
        return Err(StoreError::BadRequest(
            "a plan ends with a review: file a review as the last step, e.g. build, review or design, build, review".into(),
        ));
    }
    let log = vec![PlanLogEntry {
        seq: 1,
        at,
        who: PlanActor::Pilot,
        what: PlanLogWhat::Filed,
        step: None,
        text: headline(&objectives[0].0),
    }];
    Ok(Plan {
        id: req.id.unwrap_or(0),
        omp_session_id: session,
        flight_id: None,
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

/// Files a flight-keyed plan: 1+ steps (single `build` allowed), no `review` step, no 2-step minimum.
pub fn new_flight_plan(req: CreateFlightPlanRequest, at: i64) -> Result<Plan, StoreError> {
    let flight_id = req.flight_id.trim().to_string();
    if flight_id.is_empty() {
        return Err(StoreError::BadRequest("flight_id must be non-empty".into()));
    }
    check_len(&flight_id, "flight_id")?;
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
        if step.kind == PlanStepKind::Review {
            return Err(StoreError::BadRequest(
                "review steps are not part of flight plans; checks cover build steps".into(),
            ));
        }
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
        text: headline(&objectives[0].0),
    }];
    Ok(Plan {
        id: 0,
        omp_session_id: String::new(),
        flight_id: Some(flight_id),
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

pub(super) fn check_act_lengths(act: &PlanAct) -> Result<(), StoreError> {
    match act {
        PlanAct::Start {
            id,
            spec,
            base_commit,
        } => {
            check_len(id, "id")?;
            if let Some(s) = spec {
                check_len(s, "spec")?;
            }
            if let Some(b) = base_commit {
                check_len(b, "base_commit")?;
            }
        }
        PlanAct::End {
            id,
            result,
            commits,
            answers,
        } => {
            check_len(id, "id")?;
            check_len(result, "result")?;
            check_texts_len(commits, "commits")?;
            for answer in answers {
                if let Some(reason) = &answer.reason {
                    check_len(reason, "reason")?;
                }
            }
        }
        PlanAct::Add {
            step,
            after,
            reason,
        } => {
            check_len(&step.id, "id")?;
            check_len(&step.goal, "goal")?;
            check_texts_len(&step.criteria, "criteria")?;
            if let Some(a) = after {
                check_len(a, "after")?;
            }
            check_len(reason, "reason")?;
        }
        PlanAct::Move { id, after, reason } => {
            check_len(id, "id")?;
            if let Some(a) = after {
                check_len(a, "after")?;
            }
            check_len(reason, "reason")?;
        }
        PlanAct::Drop { id, reason } => {
            check_len(id, "id")?;
            check_len(reason, "reason")?;
        }
        PlanAct::Criteria {
            id,
            criteria,
            reason,
        } => {
            check_len(id, "id")?;
            check_texts_len(criteria, "criteria")?;
            check_len(reason, "reason")?;
        }
        PlanAct::Objective { objectives, reason } => {
            check_texts_len(objectives, "objectives")?;
            check_len(reason, "reason")?;
        }
        // A checker's verdict is never refused for length: the pilot would wait on a check that cannot close.
        PlanAct::Verdict { .. } => {}
        PlanAct::Answer { words, .. } => {
            check_len(words, "words")?;
        }
        PlanAct::Stop { reason } => {
            check_len(reason, "reason")?;
        }
    }
    Ok(())
}

pub(super) fn check_plan_state_allows(plan: &Plan, act: &PlanAct) -> Result<(), StoreError> {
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
        PlanState::Held if !matches!(act, PlanAct::Answer { .. } | PlanAct::Stop { .. }) => Err(
            StoreError::Conflict("the plan is held: answer the hold or stop the plan".into()),
        ),
        _ => Ok(()),
    }
}
