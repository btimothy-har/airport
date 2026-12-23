//! Report application, files-unchanged verification, failure/retry transitions, and atomic delivery.

use std::fs;
use std::path::Path;
use std::sync::Arc;

use airport_machine::run::SystemRunner;
use airport_machine::text::prompt_line;

use crate::machine::checker::{self, WorktreeSnapshot};
use crate::machine::checker_checkout;
use crate::machine::plan_checks::{CheckKey, PlanCheckCoordinator};
use crate::machine::plan_notices::{build_end_response, plan_check_delivery};
use crate::plans::checks::{
    apply_check_failure, apply_check_report, hold_check_immediately, read_check_report,
};
use crate::plans::contract::{CheckerReport, EndStepOutcome, Plan, PlanState, PlanStepState};
use crate::plans::flight_store::update_flight_plan_with_delivery;
use crate::plans::seams::{CheckFailureKind, CheckNextAction};
use crate::plans::store::get_plan;
use crate::store::StoreError;

pub(super) const BASE_FALLBACK_NOTE: &str =
    "Note: step start tree was no longer available; measured change from plan base.";

/// Ensures the plan is still `Active` and the step is `Checking` at `key`'s exact `(look, attempt)`.
pub(super) fn check_current_key(plan: &Plan, key: &CheckKey) -> Result<(), StoreError> {
    if plan.state != PlanState::Active {
        return Err(StoreError::Conflict("plan is not active".into()));
    }
    let step = plan
        .steps
        .iter()
        .find(|s| s.id == key.step_id)
        .ok_or_else(|| StoreError::NotFound(format!("step {} not found", key.step_id)))?;
    let Some(cs) = step.check_state.as_ref() else {
        return Err(StoreError::Conflict("step is not checking".into()));
    };
    if step.state != PlanStepState::Checking || cs.look != key.look || cs.attempt != key.attempt {
        return Err(StoreError::Conflict("stale check try".into()));
    }
    Ok(())
}

pub(super) fn clean_detail(raw: &str) -> String {
    raw.trim()
        .trim_start_matches("checker exited with ")
        .trim()
        .to_string()
}

const MAX_NAMED_FILES: usize = 20;

fn name_files(files: &[String]) -> String {
    let named: Vec<String> = files
        .iter()
        .take(MAX_NAMED_FILES)
        .map(|f| prompt_line(f))
        .collect();
    let more = files.len() - named.len();
    if more == 0 {
        named.join(", ")
    } else {
        format!("{} and {more} more", named.join(", "))
    }
}

async fn cleanup_run(worktree: Option<&Path>, done_with: Option<&Path>) {
    if let Some(dir) = done_with {
        let ids = checker_checkout::check_ids_in_run_dir(dir);
        let _ = fs::remove_dir_all(dir);
        if let Some(wt) = worktree {
            for id in ids {
                checker_checkout::remove_checkout(wt.to_path_buf(), id).await;
            }
        }
    }
}

impl PlanCheckCoordinator {
    /// Applies a try's report. `done_with` is the try's folder, removed here; `None` while its checker
    /// may still run, which that folder is the way to find.
    pub(super) async fn apply_collected_report(
        self: &Arc<Self>,
        key: &CheckKey,
        worktree: &Path,
        value: serde_json::Value,
        done_with: Option<&Path>,
        base_fallback: bool,
    ) {
        let Some(rec) = get_plan(&self.store, key.plan_id).ok().flatten() else {
            cleanup_run(Some(worktree), done_with).await;
            self.fail_waiter(key, StoreError::NotFound("plan not found".into()));
            return;
        };
        if self.answer_waiter_if_not_current(key, &rec.plan) {
            cleanup_run(Some(worktree), done_with).await;
            return;
        }
        let cs = rec
            .plan
            .steps
            .into_iter()
            .find(|s| s.id == key.step_id)
            .and_then(|s| s.check_state)
            .expect("checked above");

        let wt = worktree.to_path_buf();
        let tree = cs.tree.expect("recorded before the checker starts");
        let compared = tokio::task::spawn_blocking(move || {
            checker::changed_files(&wt, &WorktreeSnapshot { tree }, &SystemRunner)
                .map_err(|e| e.to_string())
        })
        .await
        .unwrap_or_else(|e| Err(e.to_string()));
        let discarded = match compared {
            Ok(changed) if changed.is_empty() => None,
            Ok(changed) => Some((CheckFailureKind::PatchChanged, name_files(&changed))),
            Err(e) => Some((CheckFailureKind::CompareFailed, clean_detail(&e))),
        };
        if let Some((kind, detail)) = discarded {
            self.record_failure(key, kind, detail, done_with, false)
                .await;
            return;
        }

        let report = match read_check_report(key.look, value) {
            Ok(r) => r,
            Err(e) => {
                self.record_failure(
                    key,
                    CheckFailureKind::BadReport,
                    e.message().to_string(),
                    done_with,
                    false,
                )
                .await;
                return;
            }
        };
        let mut summary = match &report {
            CheckerReport::FirstLook(f) => f.summary.clone(),
            CheckerReport::LaterLook(l) => l.summary.clone(),
        };
        for note in &cs.failure_notes {
            summary.push_str(&format!("\nNote: {note}"));
        }
        if base_fallback {
            summary.push_str(&format!("\n{BASE_FALLBACK_NOTE}"));
        }

        let lock = self.plan_lock(key.plan_id);
        let _guard = lock.lock().await;
        let applied = update_flight_plan_with_delivery(
            &self.store,
            &self.events_tx,
            key.plan_id,
            |_| Ok(()),
            |p, at| {
                check_current_key(p, key)?;
                let out = apply_check_report(p, &key.step_id, key.attempt, report.clone(), at)?;
                let outcome = match out.next_action {
                    CheckNextAction::Completed => EndStepOutcome::Completed,
                    CheckNextAction::AwaitPilotAnswers => EndStepOutcome::AwaitPilotAnswers,
                    CheckNextAction::HoldForPilot => EndStepOutcome::HeldForPilot,
                    CheckNextAction::HoldForController { .. } => EndStepOutcome::HeldForController,
                    CheckNextAction::RetryCheck { .. } => EndStepOutcome::HeldForPilot,
                };
                let resp = build_end_response(
                    out.plan.clone(),
                    &key.step_id,
                    outcome,
                    Some(summary.clone()),
                    None,
                );
                let message =
                    (!self.has_waiter(key)).then(|| plan_check_delivery(&key.step_id, &resp));
                Ok((Some(out.plan), (resp, message.is_some()), message))
            },
        );
        match applied {
            Ok((next_plan, (resp, messaged))) => {
                cleanup_run(Some(worktree), done_with).await;
                let closed = matches!(next_plan.state, PlanState::Complete | PlanState::Ended);
                self.hand_over(key, resp, messaged);
                drop(_guard);
                if closed {
                    self.cleanup_closed_plan(key.plan_id);
                }
            }
            Err(StoreError::BadRequest(msg)) => {
                drop(_guard);
                self.record_failure(key, CheckFailureKind::BadReport, msg, done_with, false)
                    .await;
            }
            Err(err) => {
                cleanup_run(Some(worktree), done_with).await;
                self.fail_waiter(key, err);
            }
        }
    }

    /// Records a try's failure; `done_with` as for `apply_collected_report`.
    pub(super) async fn record_failure(
        self: &Arc<Self>,
        key: &CheckKey,
        kind: CheckFailureKind,
        detail: String,
        done_with: Option<&Path>,
        immediate_hold: bool,
    ) {
        let lock = self.plan_lock(key.plan_id);
        let _guard = lock.lock().await;
        let res = update_flight_plan_with_delivery(
            &self.store,
            &self.events_tx,
            key.plan_id,
            |_| Ok(()),
            |p, at| {
                check_current_key(p, key)?;
                let out = if immediate_hold {
                    hold_check_immediately(p, &key.step_id, key.attempt, kind, detail.clone(), at)?
                } else {
                    apply_check_failure(p, &key.step_id, key.attempt, kind, detail.clone(), at)?
                };
                let (held, message) = match &out.next_action {
                    CheckNextAction::HoldForController { .. } => {
                        let summary = out.plan.hold.as_ref().map(|h| h.text.clone());
                        let resp = build_end_response(
                            out.plan.clone(),
                            &key.step_id,
                            EndStepOutcome::HeldForController,
                            summary,
                            None,
                        );
                        let message = (!self.has_waiter(key))
                            .then(|| plan_check_delivery(&key.step_id, &resp));
                        (Some((resp, message.is_some())), message)
                    }
                    _ => (None, None),
                };
                Ok((Some(out.plan), (out.next_action, held), message))
            },
        );
        let worktree = get_plan(&self.store, key.plan_id)
            .ok()
            .flatten()
            .and_then(|r| self.flight_worktree(&r.owner).ok());
        match res {
            Ok((_, (CheckNextAction::RetryCheck { attempt }, _))) => {
                cleanup_run(worktree.as_deref(), done_with).await;
                drop(_guard);
                self.take_up_check(key.with_attempt(attempt), true);
            }
            Ok((_, (_, Some((resp, messaged))))) => {
                cleanup_run(worktree.as_deref(), done_with).await;
                self.hand_over(key, resp, messaged);
            }
            Ok(_) => {
                cleanup_run(worktree.as_deref(), done_with).await;
            }
            Err(err) => {
                cleanup_run(worktree.as_deref(), done_with).await;
                self.cleanup_if_closed(key.plan_id);
                self.fail_waiter(key, err);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::name_files;

    #[test]
    fn at_most_twenty_changed_files_are_named_each_on_one_line() {
        let mut files = vec!["a\nb.txt".to_string()];
        files.extend((1..21).map(|n| format!("f{n}")));

        let named = name_files(&files);

        assert!(!named.contains('\n'), "{named}");
        assert!(named.ends_with("f19 and 1 more"), "{named}");
    }
}
