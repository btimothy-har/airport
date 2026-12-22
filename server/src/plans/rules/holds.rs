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
