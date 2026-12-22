mod amend;
mod filing;
pub(crate) mod holds;
mod steps;
#[cfg(test)]
mod tests;
mod verdict;

pub use amend::{add_flight_step, drop_flight_step, move_flight_step};
pub use filing::{headline, new_flight_plan, new_plan};
pub use holds::answer_flight_hold;
pub use steps::{end_flight_step, start_flight_step};

use crate::plans::contract::{
    NewFlightPlanStep, NewPlanStep, Plan, PlanAct, PlanActor, PlanLogEntry, PlanLogWhat, PlanState,
    PlanStep, PlanStepKind, PlanStepState, PlanText,
};
use crate::store::StoreError;

pub const TRIES: i64 = 2;
pub const MAX_TEXT: usize = 4000;
pub(crate) const HEADLINE_MAX: usize = 200;

#[derive(Debug, Clone)]
pub struct ApplyOutcome {
    pub plan: Plan,
    pub mutated: bool,
}

fn kind_to_str(k: PlanStepKind) -> &'static str {
    match k {
        PlanStepKind::Research => "research",
        PlanStepKind::Design => "design",
        PlanStepKind::Spec => "spec",
        PlanStepKind::Build => "build",
        PlanStepKind::Review => "review",
    }
}

fn is_checked(kind: PlanStepKind) -> bool {
    matches!(
        kind,
        PlanStepKind::Design | PlanStepKind::Spec | PlanStepKind::Build
    )
}

pub(crate) fn is_done(step: &PlanStep) -> bool {
    matches!(
        step.state,
        PlanStepState::Completed | PlanStepState::Dropped
    )
}

fn step_name(kind: PlanStepKind, id: &str) -> String {
    let k = kind_to_str(kind);
    if id == k {
        id.to_string()
    } else {
        format!("{k}:{id}")
    }
}

pub fn is_valid_step_id(id: &str) -> bool {
    let mut bytes = id.bytes();
    let Some(first) = bytes.next() else {
        return false;
    };
    if !(first.is_ascii_lowercase() || first.is_ascii_digit()) {
        return false;
    }
    bytes.all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

pub(crate) fn opt_non_blank(val: Option<String>) -> Option<String> {
    val.and_then(|s| {
        let trimmed = s.trim();
        (!trimmed.is_empty()).then(|| trimmed.to_string())
    })
}

fn filled_texts(items: Vec<PlanText>) -> Vec<PlanText> {
    items
        .into_iter()
        .filter(|item| !item.0.trim().is_empty())
        .collect()
}

fn filled_strings(items: Vec<String>) -> Vec<String> {
    items
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

fn planned_step(step: NewPlanStep) -> PlanStep {
    PlanStep {
        id: step.id,
        kind: step.kind,
        state: PlanStepState::Planned,
        goal: step.goal,
        criteria: filled_texts(step.criteria),
        spec: None,
        base_commit_at_start: None,
        result: None,
        dropped: None,
        fails: 0,
        holds_at: TRIES,
        started: None,
        finished: None,
        checks: Vec::new(),
        items: Vec::new(),
        check_state: None,
        patch: None,
        estimate_lines: None,
        looks: None,
    }
}

fn planned_flight_step(step: NewFlightPlanStep) -> PlanStep {
    PlanStep {
        id: step.id,
        kind: step.kind,
        state: PlanStepState::Planned,
        goal: step.goal,
        criteria: filled_texts(step.criteria),
        spec: None,
        base_commit_at_start: None,
        result: None,
        dropped: None,
        fails: 0,
        holds_at: TRIES,
        started: None,
        finished: None,
        checks: Vec::new(),
        items: Vec::new(),
        check_state: None,
        patch: None,
        estimate_lines: step.estimate_lines,
        looks: None,
    }
}

fn target_index(plan: &Plan, id: &str) -> Result<usize, StoreError> {
    let Some(idx) = plan.steps.iter().position(|s| s.id == id) else {
        return Err(StoreError::BadRequest(format!(
            "step {id} is not in the plan"
        )));
    };
    match plan.steps[idx].state {
        PlanStepState::Completed => Err(StoreError::Conflict(format!(
            "step {id} is completed and stays in the plan"
        ))),
        PlanStepState::Dropped => Err(StoreError::Conflict(format!(
            "step {id} is dropped already"
        ))),
        _ => Ok(idx),
    }
}

pub(crate) fn push_log(
    plan: &mut Plan,
    at: i64,
    who: PlanActor,
    what: PlanLogWhat,
    step: Option<String>,
    text: String,
) {
    plan.log.push(PlanLogEntry {
        seq: (plan.log.len() as i64) + 1,
        at,
        who,
        what,
        step,
        text,
    });
}

pub(crate) fn complete_plan_if_done(plan: &mut Plan, by: PlanActor, at: i64) -> bool {
    if plan.state == PlanState::Active && plan.steps.iter().all(is_done) {
        plan.state = PlanState::Complete;
        plan.closed = Some(at);
        push_log(plan, at, by, PlanLogWhat::Completed, None, String::new());
        return true;
    }
    false
}

pub(crate) fn complete_step(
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
    complete_plan_if_done(plan, by, at);
}

pub fn apply_act(
    plan: &Plan,
    act: PlanAct,
    by: PlanActor,
    at: i64,
) -> Result<ApplyOutcome, StoreError> {
    filing::check_plan_state_allows(plan, &act)?;
    filing::check_act_lengths(&act)?;
    let mut next = plan.clone();

    match act {
        PlanAct::Start {
            id,
            spec,
            base_commit,
        } => {
            if !steps::start_step(&mut next, by, at, id, spec, base_commit)? {
                return Ok(ApplyOutcome {
                    plan: next,
                    mutated: false,
                });
            }
        }
        PlanAct::End {
            id,
            result,
            commits,
            answers,
        } => steps::end_step(&mut next, by, at, id, result, commits, answers)?,
        PlanAct::Verdict {
            id,
            n,
            verdict,
            explanation,
            findings,
            corrections,
            commands,
            checker,
        } => verdict::apply_verdict(
            &mut next,
            by,
            at,
            id,
            n,
            verdict,
            explanation,
            findings,
            corrections,
            commands,
            checker,
        )?,
        PlanAct::Add {
            step,
            after,
            reason,
        } => amend::add_step(&mut next, by, at, step, after, reason)?,
        PlanAct::Move { id, after, reason } => {
            amend::move_step(&mut next, by, at, id, after, reason)?
        }
        PlanAct::Drop { id, reason } => amend::drop_step(&mut next, by, at, id, reason)?,
        PlanAct::Criteria {
            id,
            criteria,
            reason,
        } => amend::change_criteria(&mut next, by, at, id, criteria, reason)?,
        PlanAct::Objective { objectives, reason } => {
            amend::change_objective(&mut next, by, at, objectives, reason)?
        }
        PlanAct::Answer {
            action,
            words,
            holds,
        } => holds::answer_hold(&mut next, by, at, action, words, holds)?,
        PlanAct::Stop { reason } => holds::stop_plan(&mut next, by, at, reason)?,
    }

    if next.state == PlanState::Active && next.steps.iter().all(is_done) {
        next.state = PlanState::Complete;
        next.closed = Some(at);
        push_log(
            &mut next,
            at,
            by,
            PlanLogWhat::Completed,
            None,
            String::new(),
        );
    }

    Ok(ApplyOutcome {
        plan: next,
        mutated: true,
    })
}
