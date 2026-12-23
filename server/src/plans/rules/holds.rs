use crate::plans::checks::begin_check_state;
use crate::plans::contract::{
    Plan, PlanActor, PlanAnswerAction, PlanEnded, PlanHold, PlanHoldReason, PlanItemEvent,
    PlanItemHistoryEntry, PlanItemKind, PlanItemState, PlanLogWhat, PlanState, PlanStepState,
    PlanText,
};
use crate::plans::items::is_item_open;
use crate::plans::rules::{MAX_TEXT, complete_plan_if_done, opt_non_blank, push_log};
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
    if action == PlanAnswerAction::Continue {
        return Err(StoreError::Conflict(match &asked.step {
            None => {
                "the hold is a request to change the objective: answer approve or refuse".into()
            }
            Some(sid) => {
                format!("the hold on {sid} is a request: answer approve or refuse")
            }
        }));
    }
    if action == PlanAnswerAction::Approve {
        match step_idx {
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
        }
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
                    let declined_ids: std::collections::HashSet<String> = next.steps[idx]
                        .items
                        .iter()
                        .filter(|i| i.state == PlanItemState::Declined)
                        .map(|i| i.id.clone())
                        .collect();
                    for item in &mut next.steps[idx].items {
                        let follows = item.state == PlanItemState::Duplicate
                            && item
                                .duplicate_of
                                .as_deref()
                                .is_some_and(|t| declined_ids.contains(t));
                        if item.state == PlanItemState::Declined || follows {
                            item.state = PlanItemState::Accepted;
                            item.history.push(PlanItemHistoryEntry {
                                at,
                                by,
                                event: PlanItemEvent::Accepted,
                                places: Vec::new(),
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
                    next.steps[idx].state = PlanStepState::Completed;
                    next.steps[idx].finished = Some(at);
                    complete_plan_if_done(&mut next, by, at);
                    Ok(HoldAnswerDecision::Completed { plan: next })
                }
                PlanAnswerAction::Refuse => {
                    let declined_ids: std::collections::HashSet<String> = next.steps[idx]
                        .items
                        .iter()
                        .filter(|i| i.state == PlanItemState::Declined)
                        .map(|i| i.id.clone())
                        .collect();
                    for item in &mut next.steps[idx].items {
                        let follows = item.state == PlanItemState::Duplicate
                            && item
                                .duplicate_of
                                .as_deref()
                                .is_some_and(|t| declined_ids.contains(t));
                        if item.state == PlanItemState::Declined || follows {
                            item.state = PlanItemState::Open;
                            if follows {
                                item.duplicate_of = None;
                            }
                            item.history.push(PlanItemHistoryEntry {
                                at,
                                by,
                                event: PlanItemEvent::Reopened,
                                places: Vec::new(),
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
                    if words_opt.is_none() {
                        return Err(StoreError::BadRequest(
                            "approving blocking items that still stand needs words: they are recorded on the items accepted".into(),
                        ));
                    }
                    let look = next.steps[idx].looks;
                    for item in &mut next.steps[idx].items {
                        if is_item_open(item) {
                            item.state = PlanItemState::Accepted;
                            item.history.push(PlanItemHistoryEntry {
                                at,
                                by,
                                event: PlanItemEvent::Accepted,
                                places: Vec::new(),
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
                    complete_plan_if_done(&mut next, by, at);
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
            next.steps[idx].looks = next.steps[idx]
                .looks
                .map(|l| l.saturating_sub(1))
                .filter(|&l| l > 0);
            next.steps[idx].state = PlanStepState::Open;
            next.state = PlanState::Active;
            next.hold = None;
            push_log(&mut next, at, by, what, asked.step, words);
            Ok(HoldAnswerDecision::Active { plan: next })
        }
        PlanHoldReason::Drop | PlanHoldReason::Criteria | PlanHoldReason::Objective => {
            answer_hold(&mut next, by, at, action, words, holds)?;
            if complete_plan_if_done(&mut next, by, at) {
                return Ok(HoldAnswerDecision::Completed { plan: next });
            }
            Ok(HoldAnswerDecision::Active { plan: next })
        }
    }
}
