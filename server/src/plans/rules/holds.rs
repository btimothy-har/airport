use crate::plans::checks::begin_check_state;
use crate::plans::contract::{
    Plan, PlanActor, PlanAnswerAction, PlanEnded, PlanHold, PlanHoldReason, PlanItemEvent,
    PlanItemHistoryEntry, PlanItemKind, PlanItemState, PlanLogWhat, PlanState, PlanStepState,
    PlanText,
};
use crate::plans::items::is_item_open;
use crate::plans::rules::{MAX_TEXT, is_done, opt_non_blank, push_log};
use crate::plans::seams::HoldAnswerDecision;
use crate::store::StoreError;

pub(crate) fn hold_plan(
    plan: &mut Plan,
    reason: PlanHoldReason,
    step: Option<String>,
    text: String,
    value: Option<Vec<PlanText>>,
    at: i64,
) {
    plan.state = PlanState::Held;
    plan.hold = Some(PlanHold {
        reason,
        step,
        text,
        value,
        since: at,
    });
    plan.holds += 1;
}

pub(super) fn answer_hold(
    next: &mut Plan,
    by: PlanActor,
    at: i64,
    action: PlanAnswerAction,
    words: String,
    holds: i64,
) -> Result<(), StoreError> {
    let Some(asked) = next.hold.clone() else {
        return Err(StoreError::Conflict("the plan is not held".into()));
    };
    if holds != next.holds {
        return Err(StoreError::Conflict(format!(
            "the hold changed: this answer is for hold {holds}, the plan is now on hold {}; read its status and answer again",
            next.holds
        )));
    }
    let step_idx = asked
        .step
        .as_deref()
        .and_then(|sid| next.steps.iter().position(|s| s.id == sid));
    if asked.reason == PlanHoldReason::Failed && action != PlanAnswerAction::Continue {
        let sname = asked.step.as_deref().unwrap_or("");
        return Err(StoreError::Conflict(format!(
            "the hold on {sname} is answered with continue"
        )));
    }
    if asked.reason != PlanHoldReason::Failed && action == PlanAnswerAction::Continue {
        return Err(StoreError::Conflict(match &asked.step {
            None => {
                "the hold is a request to change the objective: answer approve or refuse".into()
            }
            Some(sid) => {
                format!("the hold on {sid} is a request: answer approve or refuse")
            }
        }));
    }
    match action {
        PlanAnswerAction::Approve => match step_idx {
            None => {
                if let Some(vals) = asked.value {
                    next.objectives = vals;
                }
            }
            Some(idx) if asked.reason == PlanHoldReason::Drop => {
                next.steps[idx].state = PlanStepState::Dropped;
                next.steps[idx].dropped = Some(asked.text);
                next.steps[idx].finished = Some(at);
            }
            Some(idx) => {
                if let Some(vals) = asked.value {
                    next.steps[idx].criteria = vals;
                }
            }
        },
        PlanAnswerAction::Continue => {
            if let Some(idx) = step_idx {
                let s = &mut next.steps[idx];
                s.holds_at = s.holds_at.max(s.fails + 1);
            }
        }
        PlanAnswerAction::Refuse => {}
    }
    next.state = PlanState::Active;
    next.hold = None;
    let what = match action {
        PlanAnswerAction::Continue => PlanLogWhat::Continued,
        PlanAnswerAction::Approve => PlanLogWhat::Approved,
        PlanAnswerAction::Refuse => PlanLogWhat::Refused,
    };
    push_log(next, at, by, what, asked.step, words);
    Ok(())
}

pub(super) fn stop_plan(
    next: &mut Plan,
    by: PlanActor,
    at: i64,
    reason: String,
) -> Result<(), StoreError> {
    if reason.trim().is_empty() {
        return Err(StoreError::BadRequest("stop needs a reason".into()));
    }
    next.state = PlanState::Ended;
    next.ended = Some(PlanEnded {
        by,
        reason: reason.clone(),
    });
    next.closed = Some(at);
    next.hold = None;
    push_log(next, at, by, PlanLogWhat::Stopped, None, reason);
    Ok(())
}

/// Answers a controller or person hold on a flight-keyed plan using only `continue`, `approve`, or `refuse`.
pub fn answer_flight_hold(
    plan: &Plan,
    by: PlanActor,
    action: PlanAnswerAction,
    words: String,
    holds: i64,
    at: i64,
) -> Result<HoldAnswerDecision, StoreError> {
    if words.chars().count() > MAX_TEXT {
        return Err(StoreError::BadRequest(format!(
            "words is {} characters; keep it to {MAX_TEXT} or fewer",
            words.chars().count()
        )));
    }
    let Some(asked) = plan.hold.clone() else {
        return Err(StoreError::Conflict("the plan is not held".into()));
    };
    if holds != plan.holds {
        return Err(StoreError::Conflict(format!(
            "the hold changed: this answer is for hold {holds}, the plan is now on hold {}; read its status and answer again",
            plan.holds
        )));
    }
    let mut next = plan.clone();
    let step_idx = asked
        .step
        .as_deref()
        .and_then(|sid| next.steps.iter().position(|s| s.id == sid));
    let what = match action {
        PlanAnswerAction::Continue => PlanLogWhat::Continued,
        PlanAnswerAction::Approve => PlanLogWhat::Approved,
        PlanAnswerAction::Refuse => PlanLogWhat::Refused,
    };
    let words_opt = opt_non_blank(Some(words.clone()));

    match asked.reason {
        PlanHoldReason::Declined => {
            let idx = step_idx
                .ok_or_else(|| StoreError::Conflict("declined hold is missing its step".into()))?;
            let look = next.steps[idx].looks;
            match action {
                PlanAnswerAction::Approve => {
                    for item in &mut next.steps[idx].items {
                        if item.state == PlanItemState::Declined {
                            item.state = PlanItemState::Accepted;
                            item.history.push(PlanItemHistoryEntry {
                                at,
                                by,
                                event: PlanItemEvent::Accepted,
                                text: words_opt.clone(),
                                look,
                            });
                        }
                    }
                    next.state = PlanState::Active;
                    next.hold = None;
                    push_log(&mut next, at, by, what, asked.step, words);
                    let has_fixed = next.steps[idx].items.iter().any(|i| {
                        i.kind == PlanItemKind::Blocking && i.state == PlanItemState::Fixed
                    });
                    if has_fixed {
                        let info = begin_check_state(&mut next, idx, at);
                        return Ok(HoldAnswerDecision::StartCheck { plan: next, info });
                    }
                    let has_open_suggestions = next.steps[idx]
                        .items
                        .iter()
                        .any(|i| i.kind == PlanItemKind::Suggestion && is_item_open(i));
                    if has_open_suggestions {
                        next.steps[idx].state = PlanStepState::Open;
                        return Ok(HoldAnswerDecision::Active { plan: next });
                    }
                    next.steps[idx].state = PlanStepState::Completed;
                    next.steps[idx].finished = Some(at);
                    if next.steps.iter().all(is_done) {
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
                    Ok(HoldAnswerDecision::Completed { plan: next })
                }
                PlanAnswerAction::Refuse => {
                    for item in &mut next.steps[idx].items {
                        if item.state == PlanItemState::Declined {
                            item.state = PlanItemState::Open;
                            item.history.push(PlanItemHistoryEntry {
                                at,
                                by,
                                event: PlanItemEvent::Reopened,
                                text: words_opt.clone(),
                                look,
                            });
                        }
                    }
                    next.steps[idx].state = PlanStepState::Held;
                    next.state = PlanState::Active;
                    next.hold = None;
                    push_log(&mut next, at, by, what, asked.step, words);
                    Ok(HoldAnswerDecision::ReturnToPilot { plan: next })
                }
                PlanAnswerAction::Continue => Err(StoreError::Conflict(
                    "a declined blocking item hold is answered with approve or refuse".into(),
                )),
            }
        }
        PlanHoldReason::BlockingStanding => {
            let idx = step_idx.ok_or_else(|| {
                StoreError::Conflict("blocking_standing hold is missing its step".into())
            })?;
            match action {
                PlanAnswerAction::Continue => {
                    next.steps[idx].state = PlanStepState::Held;
                    next.state = PlanState::Active;
                    next.hold = None;
                    push_log(&mut next, at, by, what, asked.step, words);
                    Ok(HoldAnswerDecision::ReturnToPilot { plan: next })
                }
                PlanAnswerAction::Approve => {
                    let look = next.steps[idx].looks;
                    for item in &mut next.steps[idx].items {
                        if is_item_open(item) {
                            item.state = PlanItemState::Accepted;
                            item.history.push(PlanItemHistoryEntry {
                                at,
                                by,
                                event: PlanItemEvent::Accepted,
                                text: words_opt.clone(),
                                look,
                            });
                        }
                    }
                    next.steps[idx].state = PlanStepState::Completed;
                    next.steps[idx].finished = Some(at);
                    next.state = PlanState::Active;
                    next.hold = None;
                    push_log(&mut next, at, by, what, asked.step, words);
                    if next.steps.iter().all(is_done) {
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
                    Ok(HoldAnswerDecision::Completed { plan: next })
                }
                PlanAnswerAction::Refuse => Err(StoreError::Conflict(
                    "a third-or-later look hold is answered with continue or approve".into(),
                )),
            }
        }
        PlanHoldReason::CheckerFailed => {
            let idx = step_idx.ok_or_else(|| {
                StoreError::Conflict("checker_failed hold is missing its step".into())
            })?;
            if action != PlanAnswerAction::Continue {
                return Err(StoreError::Conflict(
                    "a checker_failed hold is answered with continue".into(),
                ));
            }
            next.steps[idx].check_state = None;
            next.steps[idx].state = PlanStepState::Open;
            next.state = PlanState::Active;
            next.hold = None;
            push_log(&mut next, at, by, what, asked.step, words);
            Ok(HoldAnswerDecision::Active { plan: next })
        }
        PlanHoldReason::Failed
        | PlanHoldReason::Drop
        | PlanHoldReason::Criteria
        | PlanHoldReason::Objective => {
            answer_hold(&mut next, by, at, action, words, holds)?;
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
                return Ok(HoldAnswerDecision::Completed { plan: next });
            }
            Ok(HoldAnswerDecision::Active { plan: next })
        }
    }
}
