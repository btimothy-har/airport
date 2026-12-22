use crate::plans::checks::begin_check_state;
use crate::plans::contract::{
    Plan, PlanActor, PlanCheck, PlanFindingAnswer, PlanFindingDisposition, PlanHoldReason,
    PlanItemAnswer, PlanLogWhat, PlanState, PlanStepKind, PlanStepState, PlanText, PlanVerdict,
};
use crate::plans::items::{apply_item_answers, is_item_open};
use crate::plans::rules::amend::waiting_for;
use crate::plans::rules::holds::hold_plan;
use crate::plans::rules::{
    ApplyOutcome, MAX_TEXT, filled_strings, is_checked, is_done, kind_to_str, opt_non_blank,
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
    base_commit: Option<String>,
) -> Result<bool, StoreError> {
    let idx = target_index(next, &id)?;
    if next.steps[idx].state == PlanStepState::Checking {
        return Err(waiting_for(next, "")
            .unwrap_or_else(|| StoreError::Conflict(format!("step {id} is being checked"))));
    }
    if next.steps[idx].state == PlanStepState::Open {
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
    let base_commit = opt_non_blank(base_commit);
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
    step.base_commit_at_start = if kind == PlanStepKind::Build {
        base_commit
    } else {
        None
    };
    push_log(next, at, by, PlanLogWhat::Started, Some(id), log_text);
    Ok(true)
}

pub(super) fn end_step(
    next: &mut Plan,
    by: PlanActor,
    at: i64,
    id: String,
    result: String,
    commits: Vec<PlanText>,
    answers: Vec<PlanFindingAnswer>,
) -> Result<(), StoreError> {
    let idx = target_index(next, &id)?;
    if next.steps[idx].state == PlanStepState::Planned {
        return Err(StoreError::Conflict(format!("step {id} is not started")));
    }
    if result.trim().is_empty() {
        return Err(StoreError::BadRequest("end needs result".into()));
    }
    let commits = filled_strings(commits.into_iter().map(|c| c.0).collect());
    let kind = next.steps[idx].kind;
    if kind == PlanStepKind::Build && commits.is_empty() {
        return Err(StoreError::BadRequest(
            "end needs commits: name the commits you made for this step".into(),
        ));
    }
    if !matches!(kind, PlanStepKind::Build | PlanStepKind::Review) && !commits.is_empty() {
        return Err(StoreError::BadRequest(
            "commits are named on build and review steps".into(),
        ));
    }
    let was_checking = next.steps[idx].state == PlanStepState::Checking;
    let failed_with_findings = next.steps[idx]
        .checks
        .iter()
        .rposition(|c| c.verdict == Some(PlanVerdict::Fail))
        .filter(|&i| !next.steps[idx].checks[i].findings.is_empty());
    if let Some(fail_idx) = failed_with_findings {
        let fail_check = &mut next.steps[idx].checks[fail_idx];
        let already_answered = fail_check.findings.iter().all(|f| f.answer.is_some());
        if !(was_checking && already_answered && answers.is_empty()) {
            let expected = fail_check.findings.len();
            if answers.len() != expected {
                return Err(StoreError::BadRequest(format!(
                    "end needs {expected} answers for the findings of check {} (got {}); pass answers: [{{disposition: \"fixed\" | \"declined\", reason?}}] in order (declined needs a reason)",
                    fail_check.n,
                    answers.len()
                )));
            }
            for (i, (finding, answer)) in fail_check.findings.iter_mut().zip(answers).enumerate() {
                let reason = opt_non_blank(answer.reason);
                if answer.disposition == PlanFindingDisposition::Declined && reason.is_none() {
                    return Err(StoreError::BadRequest(format!(
                        "declined finding {} needs a reason",
                        i + 1
                    )));
                }
                finding.answer = Some(PlanFindingAnswer {
                    disposition: answer.disposition,
                    reason,
                });
            }
        }
    } else if !answers.is_empty() {
        return Err(StoreError::BadRequest(
            "answers are only given after a failed check with findings".into(),
        ));
    }
    let step = &mut next.steps[idx];
    step.result = Some(result.clone());
    if is_checked(kind) || was_checking {
        step.state = PlanStepState::Checking;
        let n = (step.checks.len() as i64) + 1;
        step.checks.push(PlanCheck {
            n,
            started: at,
            commits,
            verdict: None,
            at: None,
            explanation: None,
            findings: Vec::new(),
            corrections: Vec::new(),
            commands: Vec::new(),
            checker: None,
        });
        push_log(next, at, by, PlanLogWhat::Checking, Some(id), result);
    } else {
        step.state = PlanStepState::Completed;
        step.finished = Some(at);
        push_log(next, at, by, PlanLogWhat::Completed, Some(id), result);
    }
    Ok(())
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
    let mutated = start_step(&mut next, PlanActor::Pilot, at, step_id.into(), spec, None)?;
    Ok(ApplyOutcome {
        plan: next,
        mutated,
    })
}

/// Ends a step on a flight-keyed plan: no commits required; validates answers to all open items.
pub fn end_flight_step(
    plan: &Plan,
    step_id: &str,
    result: String,
    item_answers: Vec<PlanItemAnswer>,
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
    for ans in &item_answers {
        if let Some(r) = &ans.reason
            && r.chars().count() > MAX_TEXT
        {
            return Err(StoreError::BadRequest(format!(
                "reason is {} characters; keep it to {MAX_TEXT} or fewer",
                r.chars().count()
            )));
        }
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
        if !item_answers.is_empty() {
            return Err(StoreError::BadRequest(
                "item_answers are only given on checked steps with open items".into(),
            ));
        }
        next.steps[idx].result = Some(result.clone());
        next.steps[idx].state = PlanStepState::Completed;
        next.steps[idx].finished = Some(at);
        push_log(
            &mut next,
            at,
            PlanActor::Pilot,
            PlanLogWhat::Completed,
            Some(step_id.to_string()),
            result,
        );
        if next.steps.iter().all(is_done) {
            next.state = PlanState::Complete;
            next.closed = Some(at);
            push_log(
                &mut next,
                at,
                PlanActor::Pilot,
                PlanLogWhat::Completed,
                None,
                String::new(),
            );
        }
        return Ok(EndStepDecision::Completed { plan: next });
    }

    let has_open_items = next.steps[idx].items.iter().any(is_item_open);
    if !has_open_items && !item_answers.is_empty() {
        return Err(StoreError::BadRequest(
            "item_answers are only given when the step has open items".into(),
        ));
    }

    next.steps[idx].result = Some(result.clone());
    if has_open_items {
        let summary = apply_item_answers(&mut next.steps[idx], item_answers, at)?;
        if summary.any_declined {
            next.steps[idx].state = PlanStepState::Held;
            let text = format!(
                "declined blocking item(s): {}",
                summary.declined_ids.join(", ")
            );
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
        if summary.any_fixed {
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
        // Only suggestions or duplicates were answered: close with no second look.
        next.steps[idx].state = PlanStepState::Completed;
        next.steps[idx].finished = Some(at);
        push_log(
            &mut next,
            at,
            PlanActor::Pilot,
            PlanLogWhat::Completed,
            Some(step_id.to_string()),
            result,
        );
        if next.steps.iter().all(is_done) {
            next.state = PlanState::Complete;
            next.closed = Some(at);
            push_log(
                &mut next,
                at,
                PlanActor::Pilot,
                PlanLogWhat::Completed,
                None,
                String::new(),
            );
        }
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
