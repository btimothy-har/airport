//! Background checker driver: single take-up path, Herdr-error retry until recorded-start
//! deadline, and poll loop.

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;

use crate::machine::checker::{
    self, CheckHandle, CheckOutcome as RunnerOutcome, CheckerError, parse_result_file,
};
use crate::machine::checker_checkout;
use crate::machine::plan_checks::{CheckKey, PlanCheckCoordinator};
use crate::machine::plan_checks_apply::{check_current_key, clean_detail};
use crate::machine::plan_checks_recovery::{StartError, end_if_present, find_disk_result};
use crate::plans::checks::{record_check_started, restart_check_clock};
use crate::plans::contract::{Plan, PlanState};
use crate::plans::flight_store::update_flight_plan;
use crate::plans::seams::CheckFailureKind;
use crate::plans::store::get_plan;
use crate::store::{StoreError, now_ms};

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
        let mut deadline_ms = cs_start
            .started_at
            .saturating_add(self.timeout.as_millis() as i64);

        let Some(client) = self.wait_herdr_client(key, deadline_ms).await else {
            if *self.shutdown_tx.borrow() {
                return;
            }
            self.settle_without_herdr(key, &run_dir, clean_dir_first, base_fallback)
                .await;
            return;
        };

        let Some(rec) = get_plan(&self.store, key.plan_id).ok().flatten() else {
            self.fail_waiter(key, StoreError::NotFound("plan not found".into()));
            return;
        };
        if check_current_key(&rec.plan, key).is_err() {
            if let Some((term, check_id)) = self.find_herdr_checker(key)
                && end_if_present(&client, &term, &self.shutdown_tx, self.poll_interval).await
            {
                let _ = fs::remove_dir_all(&run_dir);
                if let Ok(wt) = self.flight_worktree(&rec.owner) {
                    checker_checkout::remove_checkout(wt, check_id).await;
                }
            }
            self.answer_waiter_if_not_current(key, &rec.plan);
            return;
        }
        let worktree = match self.flight_worktree(&rec.owner) {
            Ok(w) => w,
            Err(e) => {
                self.record_failure(
                    key,
                    CheckFailureKind::StartFailed,
                    e.message().to_string(),
                    Some(&run_dir),
                    false,
                )
                .await;
                return;
            }
        };
        let step = rec
            .plan
            .steps
            .iter()
            .find(|s| s.id == key.step_id)
            .expect("checked above");
        let cs = step.check_state.as_ref().expect("checked above");
        let recorded_terminal = match step.checker_agent_id.as_ref() {
            Some(aid) => match crate::agents::identities::store::agent_terminal(&self.store, aid) {
                Ok(term) => term,
                Err(e) => {
                    self.record_failure(
                        key,
                        CheckFailureKind::StartFailed,
                        e.message().to_string(),
                        Some(&run_dir),
                        false,
                    )
                    .await;
                    return;
                }
            },
            None => None,
        };

        let handle = if let (Some(term), Some(rf)) =
            (recorded_terminal.as_deref(), cs.result_file.as_deref())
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
            let checker_agent_id = match self.create_checker_agent(key.plan_id, &term) {
                Ok(id) => id,
                Err(reason) => {
                    self.record_failure(
                        key,
                        CheckFailureKind::StartFailed,
                        reason,
                        Some(&run_dir),
                        false,
                    )
                    .await;
                    return;
                }
            };
            let _ = update_flight_plan(
                &self.store,
                &self.events_tx,
                key.plan_id,
                |_| Ok(()),
                |p, _| {
                    check_current_key(p, key)?;
                    Ok((
                        Some(record_check_started(
                            p,
                            &key.step_id,
                            rf.to_string_lossy().into_owned(),
                            checker_agent_id.clone(),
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
            // No checker ran yet, so none of its time is spent: a server that was down past the limit
            // gives it the whole limit.
            if now_ms() >= deadline_ms {
                let restarted = update_flight_plan(
                    &self.store,
                    &self.events_tx,
                    key.plan_id,
                    |_| Ok(()),
                    |p, at| {
                        check_current_key(p, key)?;
                        Ok((Some(restart_check_clock(p, &key.step_id, at)?), at))
                    },
                );
                if let Ok((_, at)) = restarted {
                    deadline_ms = at.saturating_add(self.timeout.as_millis() as i64);
                }
            }
            match self
                .start_checker(
                    &client,
                    &rec,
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
                Err(StartError::HerdrUnreachable) => {
                    self.settle_without_herdr(key, &run_dir, false, base_fallback)
                        .await;
                    return;
                }
                Err(StartError::TimedOut) => {
                    self.record_failure(
                        key,
                        CheckFailureKind::TimedOut,
                        String::new(),
                        Some(&run_dir),
                        false,
                    )
                    .await;
                    return;
                }
                Err(StartError::Failed(detail)) => {
                    self.record_failure(
                        key,
                        CheckFailureKind::StartFailed,
                        detail,
                        Some(&run_dir),
                        false,
                    )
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
                    if end_if_present(
                        &client,
                        &handle.terminal,
                        &self.shutdown_tx,
                        self.poll_interval,
                    )
                    .await
                    {
                        let _ = fs::remove_dir_all(&run_dir);
                        checker_checkout::remove_checkout(
                            worktree.clone(),
                            handle.check_id.clone(),
                        )
                        .await;
                    }
                    self.answer_waiter_if_not_current(key, &r.plan);
                    return;
                }
                None => {
                    if end_if_present(
                        &client,
                        &handle.terminal,
                        &self.shutdown_tx,
                        self.poll_interval,
                    )
                    .await
                    {
                        let _ = fs::remove_dir_all(&run_dir);
                        checker_checkout::remove_checkout(
                            worktree.clone(),
                            handle.check_id.clone(),
                        )
                        .await;
                    }
                    self.fail_waiter(key, StoreError::NotFound("plan not found".into()));
                    return;
                }
                _ => {}
            }
            // The result first, the limit second: only a checker that still runs is out of time.
            match checker::collect_check(&client, &handle).await {
                Err(CheckerError::Herdr(_)) if now_ms() >= deadline_ms => {
                    // One refused call is no absence: only a Herdr that stays away settles the try.
                    if self.wait_herdr_client(key, deadline_ms).await.is_none() {
                        if !*shutdown_rx.borrow() {
                            self.settle_without_herdr(key, &run_dir, false, base_fallback)
                                .await;
                        }
                        return;
                    }
                    tokio::select! {
                        _ = tokio::time::sleep(self.poll_interval) => {}
                        _ = shutdown_rx.changed() => return,
                    }
                }
                Ok(RunnerOutcome::Running) if now_ms() >= deadline_ms => {
                    // Not ended as the server stops: the next start takes this checker up again.
                    if !end_if_present(
                        &client,
                        &handle.terminal,
                        &self.shutdown_tx,
                        self.poll_interval,
                    )
                    .await
                    {
                        return;
                    }
                    // It may have written its report just before it was ended.
                    if let Some(report) = parse_result_file(&handle.result_file) {
                        self.apply_collected_report(
                            key,
                            &worktree,
                            report,
                            Some(&run_dir),
                            base_fallback,
                        )
                        .await;
                        return;
                    }
                    self.record_failure(
                        key,
                        CheckFailureKind::TimedOut,
                        String::new(),
                        Some(&run_dir),
                        false,
                    )
                    .await;
                    return;
                }
                Ok(RunnerOutcome::Running) | Err(CheckerError::Herdr(_)) => {
                    tokio::select! {
                        _ = tokio::time::sleep(self.poll_interval) => {}
                        _ = shutdown_rx.changed() => return,
                    }
                }
                Ok(RunnerOutcome::Report(value)) => {
                    self.apply_collected_report(
                        key,
                        &worktree,
                        value,
                        Some(&run_dir),
                        base_fallback,
                    )
                    .await;
                    return;
                }
                Ok(RunnerOutcome::Failed { exit_code, reason }) => {
                    let kind = if exit_code == Some(0) {
                        CheckFailureKind::BadReport
                    } else {
                        CheckFailureKind::Crashed
                    };
                    self.record_failure(key, kind, clean_detail(&reason), Some(&run_dir), false)
                        .await;
                    return;
                }
                Err(e) => {
                    self.record_failure(
                        key,
                        CheckFailureKind::Crashed,
                        clean_detail(&e.to_string()),
                        Some(&run_dir),
                        false,
                    )
                    .await;
                    return;
                }
            }
        }
    }
}
