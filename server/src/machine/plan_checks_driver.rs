//! Background checker driver: single take-up path, Herdr-error retry until recorded-start
//! deadline, and poll loop.

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use crate::machine::checker::{self, CheckHandle, CheckOutcome as RunnerOutcome, CheckerError};
use crate::machine::plan_checks::{CheckKey, PlanCheckCoordinator};
use crate::machine::plan_checks_apply::{check_current_key, clean_detail};
use crate::machine::plan_checks_recovery::{end_if_present, find_disk_result};
use crate::plans::checks::record_check_started;
use crate::plans::contract::{Plan, PlanState};
use crate::plans::flight_store::update_flight_plan;
use crate::plans::seams::CheckFailureKind;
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
    /// a fresh checker.
    pub fn take_up_check(self: &Arc<Self>, key: CheckKey, clean_dir_first: bool) {
        self.take_up_check_with_fallback(key, clean_dir_first, false);
    }

    pub(super) fn take_up_check_with_fallback(
        self: &Arc<Self>,
        key: CheckKey,
        clean_dir_first: bool,
        base_fallback: bool,
    ) {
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
            coord.run_driver(&key, clean_dir_first, base_fallback).await;
            coord
                .active_drivers
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&key);
        });
    }

    pub(super) fn answer_waiter_if_not_current(&self, key: &CheckKey, plan: &Plan) -> bool {
        if plan.state == PlanState::Ended {
            self.fail_waiter(
                key,
                StoreError::Conflict("plan was stopped while check was running".into()),
            );
            self.cleanup_closed_plan(key.plan_id);
            return true;
        }
        if check_current_key(plan, key).is_err() {
            self.fail_waiter(key, StoreError::Conflict("check was superseded".into()));
            return true;
        }
        false
    }

    async fn run_driver(
        self: &Arc<Self>,
        key: &CheckKey,
        clean_dir_first: bool,
        mut base_fallback: bool,
    ) {
        let run_dir = key.run_dir(&self.machine.server_home);
        let Some(rec) = get_plan(&self.store, key.plan_id).ok().flatten() else {
            self.fail_waiter(
                key,
                StoreError::NotFound(format!("plan {} not found", key.plan_id)),
            );
            return;
        };
        if self.answer_waiter_if_not_current(key, &rec.plan) {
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

        let Some(client) = self.wait_herdr_client(key, deadline_ms).await else {
            if *self.shutdown_tx.borrow() {
                return;
            }
            if let Some(cur) = get_plan(&self.store, key.plan_id).ok().flatten()
                && !self.answer_waiter_if_not_current(key, &cur.plan)
            {
                self.record_failure(
                    key,
                    CheckFailureKind::StartFailed,
                    "Herdr unreachable".into(),
                    &run_dir,
                    true,
                )
                .await;
            }
            return;
        };

        let worktree = match self.flight_worktree(&rec.owner) {
            Ok(w) => w,
            Err(e) => {
                self.record_failure(
                    key,
                    CheckFailureKind::StartFailed,
                    e.message().to_string(),
                    &run_dir,
                    false,
                )
                .await;
                return;
            }
        };

        let Some(rec) = get_plan(&self.store, key.plan_id).ok().flatten() else {
            self.fail_waiter(key, StoreError::NotFound("plan not found".into()));
            return;
        };
        if check_current_key(&rec.plan, key).is_err() {
            if let Some((term, _)) = self.find_herdr_checker(key) {
                end_if_present(&client, &term, &self.shutdown_tx, self.poll_interval).await;
            }
            self.answer_waiter_if_not_current(key, &rec.plan);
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
                .start_checker(
                    &client,
                    &rec.plan,
                    key,
                    &worktree,
                    &run_dir,
                    deadline_ms,
                    base_fallback,
                )
                .await
            {
                Ok(Some((h, fell_back))) => {
                    base_fallback = base_fallback || fell_back;
                    h
                }
                Ok(None) => return,
                Err((kind, detail, immediate)) => {
                    self.record_failure(key, kind, detail, &run_dir, immediate)
                        .await;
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
                Some(r) if check_current_key(&r.plan, key).is_err() => {
                    end_if_present(
                        &client,
                        &handle.terminal,
                        &self.shutdown_tx,
                        self.poll_interval,
                    )
                    .await;
                    let _ = fs::remove_dir_all(&run_dir);
                    self.answer_waiter_if_not_current(key, &r.plan);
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
                self.record_failure(
                    key,
                    CheckFailureKind::TimedOut,
                    String::new(),
                    &run_dir,
                    false,
                )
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
                    self.apply_collected_report(key, &worktree, value, &run_dir, base_fallback)
                        .await;
                    return;
                }
                Ok(RunnerOutcome::Failed { exit_code, reason }) => {
                    let kind = if is_bad_report_failure(exit_code, &reason) {
                        CheckFailureKind::BadReport
                    } else {
                        CheckFailureKind::Crashed
                    };
                    self.record_failure(key, kind, clean_detail(&reason), &run_dir, false)
                        .await;
                    return;
                }
                Err(e) => {
                    self.record_failure(
                        key,
                        CheckFailureKind::Crashed,
                        clean_detail(&e.to_string()),
                        &run_dir,
                        false,
                    )
                    .await;
                    return;
                }
            }
        }
    }

    async fn wait_herdr_client(
        &self,
        key: &CheckKey,
        deadline_ms: i64,
    ) -> Option<airport_machine::HerdrClient> {
        let mut shutdown_rx = self.shutdown_tx.subscribe();
        loop {
            if *shutdown_rx.borrow() {
                return None;
            }
            if let Some(r) = get_plan(&self.store, key.plan_id).ok().flatten()
                && self.answer_waiter_if_not_current(key, &r.plan)
            {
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
}
