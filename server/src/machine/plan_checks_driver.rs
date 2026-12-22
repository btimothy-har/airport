//! Background checker driver loop, report application, and retry/failure transitions.

use airport_machine::run::SystemRunner;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use crate::machine::checker::{
    self, CheckHandle, CheckOutcome as RunnerOutcome, CheckRequest, CheckerError, WorktreeSnapshot,
};
use crate::machine::plan_checks::{
    CHECKER_TOOLS, LABEL_PLAN_ATTEMPT, LABEL_PLAN_ID, LABEL_PLAN_LOOK, LABEL_PLAN_STEP,
    PlanCheckCoordinator,
};
use crate::machine::plan_checks_recovery::end_if_present;
use crate::machine::plan_notices::build_end_response;
use crate::plans::checks::{
    apply_check_failure, apply_check_report, record_check_started, record_check_tree,
};
use crate::plans::contract::{
    CheckerFirstLookReport, CheckerLaterLookReport, CheckerReport, EndStepOutcome, Plan,
};
use crate::plans::flight_store::update_flight_plan;
use crate::plans::items::record_step_patch;
use crate::plans::seams::{CheckFailureKind, CheckNextAction, StepTypeProvider};
use crate::plans::step_types::BuiltinStepTypes;
use crate::plans::store::{PlanOwner, get_plan};
use crate::store::StoreError;

impl PlanCheckCoordinator {
    pub(super) async fn run_driver(
        self: &Arc<Self>,
        plan_id: i64,
        step_id: &str,
        look: i64,
        attempt: i64,
        initial_handle: Option<CheckHandle>,
        clean_dir_first: bool,
    ) {
        let run_dir = self.run_dir_for(plan_id, step_id, look, attempt);
        let client = match self.machine.herdr_client() {
            Ok(c) => c,
            Err(e) => {
                self.record_failure(
                    plan_id,
                    step_id,
                    look,
                    attempt,
                    CheckFailureKind::Crashed,
                    format!("{e:?}"),
                    &run_dir,
                )
                .await;
                return;
            }
        };

        let Some(record) = get_plan(&self.store, plan_id).ok().flatten() else {
            let _ = fs::remove_dir_all(&run_dir);
            return;
        };
        let owner = record.owner.clone();
        let Ok(worktree) = self.flight_worktree(&owner) else {
            self.record_failure(
                plan_id,
                step_id,
                look,
                attempt,
                CheckFailureKind::Crashed,
                "flight worktree not found".into(),
                &run_dir,
            )
            .await;
            return;
        };

        let handle = match initial_handle {
            Some(h) => h,
            None => {
                if clean_dir_first {
                    let _ = fs::remove_dir_all(&run_dir);
                }
                match self
                    .start_checker(
                        &client,
                        &record.plan,
                        &worktree,
                        step_id,
                        look,
                        attempt,
                        &run_dir,
                    )
                    .await
                {
                    Ok(StartResult::Handle(h)) => h,
                    Ok(StartResult::DiskResult(result_file)) => {
                        self.recover_disk_result(
                            plan_id,
                            &owner,
                            step_id,
                            look,
                            attempt,
                            &result_file,
                            &run_dir,
                        )
                        .await;
                        return;
                    }
                    Err(reason) => {
                        self.record_failure(
                            plan_id,
                            step_id,
                            look,
                            attempt,
                            CheckFailureKind::Crashed,
                            reason,
                            &run_dir,
                        )
                        .await;
                        return;
                    }
                }
            }
        };

        enum DoneOutcome {
            Failed(String),
            Report(serde_json::Value),
        }

        let deadline = Instant::now() + self.timeout;
        let mut shutdown_rx = self.shutdown_tx.subscribe();
        let outcome = loop {
            if *shutdown_rx.borrow() {
                return;
            }
            if get_plan(&self.store, plan_id)
                .ok()
                .flatten()
                .is_none_or(|r| r.plan.state != airport_protocol::PlanState::Active)
            {
                end_if_present(&client, &handle.terminal).await;
                let _ = fs::remove_dir_all(&run_dir);
                self.drop_waiters(plan_id, step_id, look);
                return;
            }
            match checker::collect_check(&client, &handle).await {
                Ok(RunnerOutcome::Running) => {
                    if Instant::now() >= deadline {
                        end_if_present(&client, &handle.terminal).await;
                        self.record_failure(
                            plan_id,
                            step_id,
                            look,
                            attempt,
                            CheckFailureKind::Crashed,
                            "checker timed out".into(),
                            &run_dir,
                        )
                        .await;
                        return;
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(self.poll_interval) => {}
                        _ = shutdown_rx.changed() => return,
                    }
                }
                Ok(RunnerOutcome::Failed { reason, .. }) => break DoneOutcome::Failed(reason),
                Ok(RunnerOutcome::Report(val)) => break DoneOutcome::Report(val),
                Err(e) => {
                    end_if_present(&client, &handle.terminal).await;
                    self.record_failure(
                        plan_id,
                        step_id,
                        look,
                        attempt,
                        CheckFailureKind::Crashed,
                        e.to_string(),
                        &run_dir,
                    )
                    .await;
                    return;
                }
            }
        };

        match outcome {
            DoneOutcome::Failed(reason) => {
                self.record_failure(
                    plan_id,
                    step_id,
                    look,
                    attempt,
                    CheckFailureKind::Crashed,
                    reason,
                    &run_dir,
                )
                .await;
            }
            DoneOutcome::Report(val) => {
                self.apply_collected_report(
                    plan_id, &owner, &worktree, step_id, look, attempt, val, &run_dir,
                )
                .await;
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn start_checker(
        &self,
        client: &airport_machine::HerdrClient,
        plan: &Plan,
        worktree: &Path,
        step_id: &str,
        look: i64,
        attempt: i64,
        run_dir: &Path,
    ) -> Result<StartResult, String> {
        let step = plan
            .steps
            .iter()
            .find(|s| s.id == step_id)
            .ok_or_else(|| format!("step {step_id} missing"))?;
        let cs = step
            .check_state
            .as_ref()
            .ok_or_else(|| format!("step {step_id} has no check_state"))?;

        let (tree, patch_id_for_start, patch_file_for_prompt) = match cs.tree.clone() {
            Some(t) => (
                t,
                cs.patch_id.clone().unwrap_or_default(),
                step.patch.as_ref().map(|p| p.file.clone()),
            ),
            None => {
                let patch_path = self.patch_file_for(plan.id, step_id, look);
                let (captured_patch, captured_tree) = self
                    .capture_step_patch(worktree.to_path_buf(), plan.base.clone(), patch_path)
                    .await
                    .map_err(|e| format!("snapshot patch: {e:?}"))?;
                let pid = captured_patch.patch_id.clone();
                let pf = captured_patch.file.clone();
                let _ = update_flight_plan(
                    &self.store,
                    &self.events_tx,
                    plan.id,
                    |_| Ok(()),
                    |p, _| {
                        let cur = p.steps.iter().find(|s| s.id == step_id);
                        if cur
                            .and_then(|s| s.check_state.as_ref())
                            .is_some_and(|c| c.look != look)
                        {
                            return Err(StoreError::Conflict("stale check look".into()));
                        }
                        let (p, _) = record_step_patch(p, step_id, captured_patch.clone())?;
                        let p = record_check_tree(&p, step_id, pid.clone(), captured_tree.clone())?;
                        Ok((Some(p), ()))
                    },
                );
                (captured_tree, pid, Some(pf))
            }
        };

        let spec = BuiltinStepTypes
            .check_spec(plan, step, look, cs.whole_change)
            .map_err(|e| format!("check_spec: {e:?}"))?;
        let mut instructions = spec.instructions;
        if let Some(pf) = patch_file_for_prompt {
            instructions.push_str(&format!("\n\nCaptured step patch file: {pf}\n"));
        }
        let mut labels = BTreeMap::new();
        labels.insert(LABEL_PLAN_ID.into(), plan.id.to_string());
        labels.insert(LABEL_PLAN_STEP.into(), step_id.to_string());
        labels.insert(LABEL_PLAN_LOOK.into(), look.to_string());
        labels.insert(LABEL_PLAN_ATTEMPT.into(), attempt.to_string());

        let req = CheckRequest {
            worktree: worktree.to_path_buf(),
            run_dir: run_dir.to_path_buf(),
            instructions,
            schema: spec.output_schema,
            tools: CHECKER_TOOLS.iter().map(|s| (*s).to_string()).collect(),
            model: None,
            labels,
            env: BTreeMap::new(),
        };

        let handle = match checker::start_check(client, &req).await {
            Ok(h) => h,
            Err(CheckerError::StartUncertain {
                check_id,
                per_run_dir,
                source,
            }) => {
                let result_file = per_run_dir.join("result.json");
                if let Some((term_addr, _)) =
                    self.find_herdr_checker(plan.id, step_id, look, attempt)
                {
                    CheckHandle {
                        terminal: term_addr,
                        result_file,
                        check_id,
                    }
                } else if checker::parse_result_file(&result_file).is_some() {
                    return Ok(StartResult::DiskResult(result_file));
                } else {
                    return Err(format!("start uncertain: {source}"));
                }
            }
            Err(e) => return Err(e.to_string()),
        };

        let h_term = handle.terminal.clone();
        let h_file = handle.result_file.to_string_lossy().into_owned();
        let pid = patch_id_for_start;
        let _ = update_flight_plan(
            &self.store,
            &self.events_tx,
            plan.id,
            |_| Ok(()),
            |p, at| {
                Ok((
                    Some(record_check_started(
                        p,
                        step_id,
                        h_term.clone(),
                        h_file.clone(),
                        pid.clone(),
                        tree.clone(),
                        at,
                    )?),
                    (),
                ))
            },
        );
        Ok(StartResult::Handle(handle))
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn apply_collected_report(
        self: &Arc<Self>,
        plan_id: i64,
        owner: &PlanOwner,
        worktree: &Path,
        step_id: &str,
        look: i64,
        attempt: i64,
        val: serde_json::Value,
        run_dir: &Path,
    ) {
        let Some(current) = get_plan(&self.store, plan_id).ok().flatten() else {
            let _ = fs::remove_dir_all(run_dir);
            return;
        };
        let expected_tree = current
            .plan
            .steps
            .iter()
            .find(|s| s.id == step_id)
            .and_then(|s| s.check_state.as_ref())
            .and_then(|cs| cs.tree.clone());

        if let Some(tree) = expected_tree {
            let wt = worktree.to_path_buf();
            let unchanged = tokio::task::spawn_blocking(move || {
                checker::files_unchanged(&wt, &WorktreeSnapshot { tree }, &SystemRunner)
            })
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or(false);
            if !unchanged {
                self.record_failure(
                    plan_id,
                    step_id,
                    look,
                    attempt,
                    CheckFailureKind::PatchChanged,
                    "working copy changed during check".into(),
                    run_dir,
                )
                .await;
                return;
            }
        }

        let report = if look == 1 {
            serde_json::from_value::<CheckerFirstLookReport>(val).map(CheckerReport::FirstLook)
        } else {
            serde_json::from_value::<CheckerLaterLookReport>(val).map(CheckerReport::LaterLook)
        };
        let report = match report {
            Ok(r) => r,
            Err(e) => {
                self.record_failure(
                    plan_id,
                    step_id,
                    look,
                    attempt,
                    CheckFailureKind::BadReport,
                    e.to_string(),
                    run_dir,
                )
                .await;
                return;
            }
        };

        let summary = match &report {
            CheckerReport::FirstLook(f) => Some(f.summary.clone()),
            CheckerReport::LaterLook(l) => Some(l.summary.clone()),
        };

        // Serialize commit + waiter drain against concurrent `end_step` calls on this plan.
        let lock = self.plan_lock(plan_id);
        let _guard = lock.lock().await;
        let applied = update_flight_plan(
            &self.store,
            &self.events_tx,
            plan_id,
            |_| Ok(()),
            |p, at| {
                let cur = p.steps.iter().find(|s| s.id == step_id);
                if cur
                    .and_then(|s| s.check_state.as_ref())
                    .is_some_and(|c| c.look != look)
                {
                    return Err(StoreError::Conflict("stale check look".into()));
                }
                let out = apply_check_report(p, step_id, attempt, report.clone(), at)?;
                Ok((Some(out.plan), out.next_action))
            },
        );

        match applied {
            Ok((next_plan, next_action)) => {
                let _ = fs::remove_dir_all(run_dir);
                let outcome = match next_action {
                    CheckNextAction::Completed => EndStepOutcome::Completed,
                    CheckNextAction::AwaitPilotAnswers => EndStepOutcome::AwaitPilotAnswers,
                    CheckNextAction::HoldForPilot => EndStepOutcome::HeldForPilot,
                    CheckNextAction::HoldForController { .. } => EndStepOutcome::HeldForController,
                    CheckNextAction::RetryCheck { .. } => return,
                };
                let resp = build_end_response(next_plan, step_id, outcome, summary, None);
                self.deliver_or_enqueue(owner, plan_id, step_id, look, resp);
            }
            Err(StoreError::BadRequest(msg)) => {
                drop(_guard);
                self.record_failure(
                    plan_id,
                    step_id,
                    look,
                    attempt,
                    CheckFailureKind::BadReport,
                    msg,
                    run_dir,
                )
                .await;
            }
            Err(StoreError::Conflict(_)) => {
                let _ = fs::remove_dir_all(run_dir);
                self.drop_waiters(plan_id, step_id, look);
            }
            Err(_) => {
                self.drop_waiters(plan_id, step_id, look);
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn record_failure(
        self: &Arc<Self>,
        plan_id: i64,
        step_id: &str,
        look: i64,
        attempt: i64,
        kind: CheckFailureKind,
        detail: String,
        run_dir: &Path,
    ) {
        let lock = self.plan_lock(plan_id);
        let _guard = lock.lock().await;
        let Some(rec) = get_plan(&self.store, plan_id).ok().flatten() else {
            let _ = fs::remove_dir_all(run_dir);
            self.drop_waiters(plan_id, step_id, look);
            return;
        };
        let owner = rec.owner;
        let res = update_flight_plan(
            &self.store,
            &self.events_tx,
            plan_id,
            |_| Ok(()),
            |p, at| {
                let cur = p.steps.iter().find(|s| s.id == step_id);
                if cur
                    .and_then(|s| s.check_state.as_ref())
                    .is_some_and(|c| c.look != look)
                {
                    return Err(StoreError::Conflict("stale check look".into()));
                }
                let out = apply_check_failure(p, step_id, attempt, kind, detail.clone(), at)?;
                Ok((Some(out.plan), out.next_action))
            },
        );
        match res {
            Ok((
                _,
                CheckNextAction::RetryCheck {
                    attempt: next_attempt,
                },
            )) => {
                let _ = fs::remove_dir_all(run_dir);
                drop(_guard);
                self.spawn_driver(plan_id, step_id.to_string(), look, next_attempt, None, true);
            }
            Ok((next_plan, CheckNextAction::HoldForController { .. })) => {
                let _ = fs::remove_dir_all(run_dir);
                let summary = next_plan.hold.as_ref().map(|h| h.text.clone());
                let resp = build_end_response(
                    next_plan,
                    step_id,
                    EndStepOutcome::HeldForController,
                    summary,
                    None,
                );
                self.deliver_or_enqueue(&owner, plan_id, step_id, look, resp);
            }
            Ok(_) | Err(StoreError::Conflict(_)) => {
                let _ = fs::remove_dir_all(run_dir);
                self.drop_waiters(plan_id, step_id, look);
            }
            Err(_) => {
                self.drop_waiters(plan_id, step_id, look);
            }
        }
    }
}

enum StartResult {
    Handle(CheckHandle),
    DiskResult(PathBuf),
}
