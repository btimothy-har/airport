//! Background checker driver: single take-up path, Herdr-error retry until recorded-start
//! deadline, and checker startup.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::machine::checker::{
    self, CheckHandle, CheckOutcome as RunnerOutcome, CheckRequest, CheckerError,
};
use crate::machine::plan_checks::{
    CHECKER_TOOLS, CheckKey, LABEL_PLAN_ATTEMPT, LABEL_PLAN_ID, LABEL_PLAN_LOOK, LABEL_PLAN_STEP,
    PlanCheckCoordinator,
};
use crate::machine::plan_checks_apply::{check_current_key, clean_detail};
use crate::machine::plan_checks_recovery::{end_if_present, find_disk_result};
use crate::plans::checks::{record_check_started, record_check_tree};
use crate::plans::contract::{Plan, PlanState};
use crate::plans::flight_store::update_flight_plan;
use crate::plans::items::record_step_patch;
use crate::plans::seams::{CheckFailureKind, StepTypeProvider};
use crate::plans::step_types::BuiltinStepTypes;
use crate::plans::store::get_plan;
use crate::store::{StoreError, now_ms};

fn is_bad_report_failure(exit_code: Option<i32>, reason: &str) -> bool {
    exit_code == Some(0)
        && (reason.contains("unreadable JSON")
            || reason.contains("empty result file")
            || reason.contains("no result file"))
}

impl PlanCheckCoordinator {
    /// Single take-up entry point for a checking try: registers `key` before waiting for Herdr,
    /// then takes up a recorded terminal, a Herdr-labelled terminal, an on-disk result, or starts
    /// a fresh checker. Used by `end_step`, `answer_flight_plan_hold`, and `recover_on_startup`.
    pub fn take_up_check(self: &Arc<Self>, key: CheckKey, clean_dir_first: bool) {
        {
            let mut active = self
                .active_drivers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            if !active.insert(key.clone()) {
                return;
            }
        }
        let coord = Arc::clone(self);
        tokio::spawn(async move {
            coord.run_driver(&key, clean_dir_first).await;
            coord
                .active_drivers
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&key);
        });
    }

    async fn run_driver(self: &Arc<Self>, key: &CheckKey, clean_dir_first: bool) {
        let run_dir = key.run_dir(&self.machine.server_home);
        let Some(rec) = get_plan(&self.store, key.plan_id).ok().flatten() else {
            self.fail_waiter(
                key,
                StoreError::NotFound(format!("plan {} not found", key.plan_id)),
            );
            return;
        };
        if check_current_key(&rec.plan, key).is_err() {
            return;
        }
        let cs_start = rec
            .plan
            .steps
            .iter()
            .find(|s| s.id == key.step_id)
            .and_then(|s| s.check_state.as_ref())
            .expect("checked above");
        let deadline_ms = cs_start
            .started_at
            .saturating_add(self.timeout.as_millis() as i64);

        let Some(client) = self.wait_herdr_client(deadline_ms).await else {
            if *self.shutdown_tx.borrow() {
                return;
            }
            self.record_failure(key, CheckFailureKind::TimedOut, String::new(), &run_dir)
                .await;
            return;
        };

        let worktree = match self.flight_worktree(&rec.owner) {
            Ok(w) => w,
            Err(e) => {
                self.record_failure(
                    key,
                    CheckFailureKind::StartFailed,
                    format!("{e:?}"),
                    &run_dir,
                )
                .await;
                return;
            }
        };

        let Some(rec) = get_plan(&self.store, key.plan_id).ok().flatten() else {
            return;
        };
        if check_current_key(&rec.plan, key).is_err() {
            return;
        }
        let cs = rec
            .plan
            .steps
            .iter()
            .find(|s| s.id == key.step_id)
            .and_then(|s| s.check_state.as_ref())
            .expect("checked above");

        let handle = if let (Some(term), Some(rf)) =
            (cs.terminal.as_deref(), cs.result_file.as_deref())
            && !term.is_empty()
            && !rf.is_empty()
        {
            let rf_path = PathBuf::from(rf);
            let check_id = rf_path
                .parent()
                .and_then(|p| p.file_name())
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_prefix("check-"))
                .unwrap_or("")
                .to_string();
            CheckHandle {
                terminal: term.to_string(),
                result_file: rf_path,
                check_id,
            }
        } else if let Some((term, check_id)) = self.find_herdr_checker(key) {
            let rf = run_dir
                .join(format!("check-{check_id}"))
                .join("result.json");
            let pid = cs.patch_id.clone().unwrap_or_default();
            let tree = cs.tree.clone().unwrap_or_default();
            let _ = update_flight_plan(
                &self.store,
                &self.events_tx,
                key.plan_id,
                |_| Ok(()),
                |p, at| {
                    check_current_key(p, key)?;
                    Ok((
                        Some(record_check_started(
                            p,
                            &key.step_id,
                            term.clone(),
                            rf.to_string_lossy().into_owned(),
                            pid.clone(),
                            tree.clone(),
                            at,
                        )?),
                        (),
                    ))
                },
            );
            CheckHandle {
                terminal: term,
                result_file: rf,
                check_id,
            }
        } else if !clean_dir_first && let Some(rf) = find_disk_result(&run_dir) {
            self.recover_disk_result(key, &worktree, &rf, &run_dir)
                .await;
            return;
        } else {
            if clean_dir_first {
                let _ = fs::remove_dir_all(&run_dir);
            }
            match self
                .start_checker(&client, &rec.plan, key, &worktree, &run_dir, deadline_ms)
                .await
            {
                Ok(Some(h)) => h,
                Ok(None) => return,
                Err((kind, detail)) => {
                    self.record_failure(key, kind, detail, &run_dir).await;
                    return;
                }
            }
        };

        let mut shutdown_rx = self.shutdown_tx.subscribe();
        loop {
            if *shutdown_rx.borrow() {
                return;
            }
            match get_plan(&self.store, key.plan_id).ok().flatten() {
                Some(r) if r.plan.state == PlanState::Ended => {
                    end_if_present(
                        &client,
                        &handle.terminal,
                        &self.shutdown_tx,
                        self.poll_interval,
                    )
                    .await;
                    let _ = fs::remove_dir_all(&run_dir);
                    self.fail_waiter(
                        key,
                        StoreError::Conflict("plan was stopped while check was running".into()),
                    );
                    self.cleanup_closed_plan(key.plan_id);
                    return;
                }
                Some(r) if check_current_key(&r.plan, key).is_err() => {
                    end_if_present(
                        &client,
                        &handle.terminal,
                        &self.shutdown_tx,
                        self.poll_interval,
                    )
                    .await;
                    let _ = fs::remove_dir_all(&run_dir);
                    self.fail_waiter(key, StoreError::Conflict("check was superseded".into()));
                    return;
                }
                None => {
                    end_if_present(
                        &client,
                        &handle.terminal,
                        &self.shutdown_tx,
                        self.poll_interval,
                    )
                    .await;
                    let _ = fs::remove_dir_all(&run_dir);
                    self.fail_waiter(key, StoreError::NotFound("plan not found".into()));
                    return;
                }
                _ => {}
            }
            if now_ms() >= deadline_ms {
                end_if_present(
                    &client,
                    &handle.terminal,
                    &self.shutdown_tx,
                    self.poll_interval,
                )
                .await;
                self.record_failure(key, CheckFailureKind::TimedOut, String::new(), &run_dir)
                    .await;
                return;
            }
            match checker::collect_check(&client, &handle).await {
                Ok(RunnerOutcome::Running) | Err(CheckerError::Herdr(_)) => {
                    tokio::select! {
                        _ = tokio::time::sleep(self.poll_interval) => {}
                        _ = shutdown_rx.changed() => return,
                    }
                }
                Ok(RunnerOutcome::Report(value)) => {
                    self.apply_collected_report(key, &worktree, value, &run_dir)
                        .await;
                    return;
                }
                Ok(RunnerOutcome::Failed { exit_code, reason }) => {
                    let kind = if is_bad_report_failure(exit_code, &reason) {
                        CheckFailureKind::BadReport
                    } else {
                        CheckFailureKind::Crashed
                    };
                    self.record_failure(key, kind, clean_detail(&reason), &run_dir)
                        .await;
                    return;
                }
                Err(e) => {
                    self.record_failure(
                        key,
                        CheckFailureKind::Crashed,
                        clean_detail(&e.to_string()),
                        &run_dir,
                    )
                    .await;
                    return;
                }
            }
        }
    }

    async fn wait_herdr_client(&self, deadline_ms: i64) -> Option<airport_machine::HerdrClient> {
        let mut shutdown_rx = self.shutdown_tx.subscribe();
        loop {
            if *shutdown_rx.borrow() {
                return None;
            }
            if self.herdr.read_table(|t| t.is_connected())
                && let Ok(client) = self.machine.herdr_client()
            {
                return Some(client);
            }
            if now_ms() >= deadline_ms {
                return None;
            }
            tokio::select! {
                _ = tokio::time::sleep(self.poll_interval) => {}
                _ = shutdown_rx.changed() => return None,
            }
        }
    }

    async fn start_checker(
        &self,
        client: &airport_machine::HerdrClient,
        plan: &Plan,
        key: &CheckKey,
        worktree: &Path,
        run_dir: &Path,
        deadline_ms: i64,
    ) -> Result<Option<CheckHandle>, (CheckFailureKind, String)> {
        let step = plan
            .steps
            .iter()
            .find(|s| s.id == key.step_id)
            .ok_or_else(|| {
                (
                    CheckFailureKind::StartFailed,
                    format!("step {} missing", key.step_id),
                )
            })?;
        let cs = step
            .check_state
            .as_ref()
            .ok_or_else(|| (CheckFailureKind::StartFailed, "missing check state".into()))?;

        let (tree, patch_id, prompt_patch_file) = match cs.tree.clone() {
            Some(t) => {
                let pf = if cs.whole_change {
                    let wp = key.whole_patch_file(&self.machine.server_home);
                    if wp.exists() {
                        Some(wp.to_string_lossy().into_owned())
                    } else {
                        step.patch.as_ref().map(|p| p.file.clone())
                    }
                } else {
                    step.patch.as_ref().map(|p| p.file.clone())
                };
                (t, cs.patch_id.clone().unwrap_or_default(), pf)
            }
            None => {
                let (captured_patch, captured_tree, whole_file) = self
                    .capture_step_patch(
                        worktree.to_path_buf(),
                        step.start_tree.clone(),
                        plan.base.clone(),
                        cs.whole_change,
                        key.patch_file(&self.machine.server_home),
                        key.whole_patch_file(&self.machine.server_home),
                    )
                    .await
                    .map_err(|e| (CheckFailureKind::StartFailed, format!("{e:?}")))?;
                let pid = captured_patch.patch_id.clone();
                let pf = whole_file.unwrap_or_else(|| captured_patch.file.clone());
                let _ = update_flight_plan(
                    &self.store,
                    &self.events_tx,
                    plan.id,
                    |_| Ok(()),
                    |p, _| {
                        check_current_key(p, key)?;
                        let (p, _) = record_step_patch(p, &key.step_id, captured_patch.clone())?;
                        let p = record_check_tree(
                            &p,
                            &key.step_id,
                            pid.clone(),
                            captured_tree.clone(),
                        )?;
                        Ok((Some(p), ()))
                    },
                );
                (captured_tree, pid, Some(pf))
            }
        };

        let spec = BuiltinStepTypes
            .check_spec(plan, step, key.look, cs.whole_change)
            .map_err(|e| (CheckFailureKind::StartFailed, format!("{e:?}")))?;
        let mut instructions = spec.instructions;
        if let Some(pf) = prompt_patch_file {
            instructions.push_str(&format!("\n\nCaptured step patch file: {pf}\n"));
        }
        let labels = BTreeMap::from([
            (LABEL_PLAN_ID.into(), plan.id.to_string()),
            (LABEL_PLAN_STEP.into(), key.step_id.clone()),
            (LABEL_PLAN_LOOK.into(), key.look.to_string()),
            (LABEL_PLAN_ATTEMPT.into(), key.attempt.to_string()),
        ]);
        let req = CheckRequest {
            worktree: worktree.to_path_buf(),
            run_dir: run_dir.to_path_buf(),
            instructions,
            schema: spec.output_schema,
            model: None,
            tools: CHECKER_TOOLS.iter().map(|s| (*s).to_string()).collect(),
            labels,
            env: BTreeMap::new(),
        };

        let mut shutdown_rx = self.shutdown_tx.subscribe();
        let handle = 'start: loop {
            if *shutdown_rx.borrow() {
                return Ok(None);
            }
            if now_ms() >= deadline_ms {
                return Err((CheckFailureKind::TimedOut, String::new()));
            }
            match checker::start_check(client, &req).await {
                Ok(h) => break h,
                Err(CheckerError::Herdr(_)) => {
                    tokio::select! {
                        _ = tokio::time::sleep(self.poll_interval) => {}
                        _ = shutdown_rx.changed() => return Ok(None),
                    }
                }
                Err(CheckerError::StartUncertain {
                    check_id,
                    per_run_dir,
                    ..
                }) => {
                    let result_file = per_run_dir.join("result.json");
                    loop {
                        if *shutdown_rx.borrow() {
                            return Ok(None);
                        }
                        if let Some((term_addr, found_id)) = self.find_herdr_checker(key) {
                            break 'start CheckHandle {
                                terminal: term_addr,
                                result_file,
                                check_id: if found_id.is_empty() {
                                    check_id
                                } else {
                                    found_id
                                },
                            };
                        }
                        if now_ms() >= deadline_ms {
                            return Err((CheckFailureKind::TimedOut, String::new()));
                        }
                        tokio::select! {
                            _ = tokio::time::sleep(self.poll_interval) => {}
                            _ = shutdown_rx.changed() => return Ok(None),
                        }
                    }
                }
                Err(e) => {
                    return Err((CheckFailureKind::StartFailed, clean_detail(&e.to_string())));
                }
            }
        };

        let h_term = handle.terminal.clone();
        let h_file = handle.result_file.to_string_lossy().into_owned();
        let _ = update_flight_plan(
            &self.store,
            &self.events_tx,
            plan.id,
            |_| Ok(()),
            |p, at| {
                check_current_key(p, key)?;
                Ok((
                    Some(record_check_started(
                        p,
                        &key.step_id,
                        h_term.clone(),
                        h_file.clone(),
                        patch_id.clone(),
                        tree.clone(),
                        at,
                    )?),
                    (),
                ))
            },
        );
        Ok(Some(handle))
    }
}
