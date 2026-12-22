//! Startup recovery, Herdr label lookup, disk-result recovery, checker startup (with StartUncertain
//! grace re-start), and resilient terminal cleanup.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;

use airport_machine::herdr::{HerdrError, RpcErrorKind};

use crate::machine::checker::{
    self, CHECKER_ID_KEY, CHECKER_ROLE_KEY, CHECKER_ROLE_VAL, CheckHandle, CheckRequest,
    CheckerError,
};
use crate::machine::plan_checks::{
    CHECKER_TOOLS, CheckKey, LABEL_PLAN_ATTEMPT, LABEL_PLAN_ID, LABEL_PLAN_LOOK, LABEL_PLAN_STEP,
    PlanCheckCoordinator,
};
use crate::machine::plan_checks_apply::{BASE_FALLBACK_NOTE, check_current_key, clean_detail};
use crate::plans::checks::{record_check_started, record_check_tree};
use crate::plans::contract::{Plan, PlanStepState};
use crate::plans::flight_store::{list_checking_flight_plans, update_flight_plan};
use crate::plans::items::record_step_patch;
use crate::plans::seams::{CheckFailureKind, StepTypeProvider};
use crate::plans::step_types::BuiltinStepTypes;
use crate::plans::store::get_plan;
use crate::store::now_ms;

const DEFAULT_START_UNCERTAIN_GRACE_MS: i64 = 30_000;

fn start_uncertain_grace_ms() -> i64 {
    // Injectable grace window exists for fast deterministic tests; production uses 30s.
    std::env::var("AIRPORT_START_UNCERTAIN_GRACE_MS")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(DEFAULT_START_UNCERTAIN_GRACE_MS)
}

impl PlanCheckCoordinator {
    /// Takes up every active flight-keyed plan with a `Checking` step on server startup.
    /// Each key is registered in `active_drivers` immediately (before waiting for Herdr) so
    /// no concurrent caller can start a duplicate checker.
    pub async fn recover_on_startup(self: Arc<Self>) {
        let plans = match list_checking_flight_plans(&self.store) {
            Ok(p) => p,
            Err(_) => return,
        };
        for rec in plans {
            for step in &rec.plan.steps {
                if step.state != PlanStepState::Checking {
                    continue;
                }
                let Some(cs) = step.check_state.as_ref() else {
                    continue;
                };
                let key = CheckKey::new(rec.plan.id, &step.id, cs.look, cs.attempt);
                self.take_up_check(key, false);
            }
        }
    }

    pub(super) async fn recover_disk_result(
        self: &Arc<Self>,
        key: &CheckKey,
        worktree: &Path,
        result_file: &Path,
        run_dir: &Path,
    ) {
        if let Some(val) = checker::parse_result_file(result_file) {
            self.apply_collected_report(key, worktree, val, run_dir, false)
                .await;
        } else {
            self.record_failure(
                key,
                CheckFailureKind::Crashed,
                "checker terminal disappeared before writing a valid result".into(),
                run_dir,
                false,
            )
            .await;
        }
    }

    pub(crate) fn find_herdr_checker(&self, key: &CheckKey) -> Option<(String, String)> {
        let pid = key.plan_id.to_string();
        let look_s = key.look.to_string();
        let att_s = key.attempt.to_string();
        self.herdr.read_table(|table| {
            for term in table.terminals() {
                if term.labels.get(CHECKER_ROLE_KEY).map(String::as_str) != Some(CHECKER_ROLE_VAL) {
                    continue;
                }
                if term.labels.get(LABEL_PLAN_ID).map(String::as_str) == Some(pid.as_str())
                    && term.labels.get(LABEL_PLAN_STEP).map(String::as_str)
                        == Some(key.step_id.as_str())
                    && term.labels.get(LABEL_PLAN_LOOK).map(String::as_str) == Some(look_s.as_str())
                    && term.labels.get(LABEL_PLAN_ATTEMPT).map(String::as_str)
                        == Some(att_s.as_str())
                {
                    let check_id = term.labels.get(CHECKER_ID_KEY).cloned().unwrap_or_default();
                    return Some((term.address.clone(), check_id));
                }
            }
            None
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn start_checker(
        &self,
        client: &airport_machine::HerdrClient,
        plan: &Plan,
        key: &CheckKey,
        worktree: &Path,
        run_dir: &Path,
        deadline_ms: i64,
        mut fell_back: bool,
    ) -> Result<Option<(CheckHandle, bool)>, (CheckFailureKind, String, bool)> {
        let step = plan
            .steps
            .iter()
            .find(|s| s.id == key.step_id)
            .ok_or_else(|| {
                (
                    CheckFailureKind::StartFailed,
                    format!("step {} missing", key.step_id),
                    false,
                )
            })?;
        let cs = step.check_state.as_ref().ok_or_else(|| {
            (
                CheckFailureKind::StartFailed,
                "missing check state".into(),
                false,
            )
        })?;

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
                let (captured_patch, captured_tree, whole_file, fb) = self
                    .capture_step_patch(
                        worktree.to_path_buf(),
                        step.start_tree.clone(),
                        plan.base.clone(),
                        cs.whole_change,
                        key.patch_file(&self.machine.server_home),
                        key.whole_patch_file(&self.machine.server_home),
                    )
                    .await
                    .map_err(|e| {
                        (
                            CheckFailureKind::StartFailed,
                            e.message().to_string(),
                            false,
                        )
                    })?;
                fell_back = fell_back || fb;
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
            .map_err(|e| {
                (
                    CheckFailureKind::StartFailed,
                    e.message().to_string(),
                    false,
                )
            })?;
        let mut instructions = spec.instructions;
        if let Some(pf) = prompt_patch_file {
            instructions.push_str(&format!("\n\nCaptured step patch file: {pf}\n"));
        }
        if fell_back {
            instructions.push_str(&format!("\n{BASE_FALLBACK_NOTE}\n"));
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
        let grace_ms = start_uncertain_grace_ms();
        let handle = 'start: loop {
            if *shutdown_rx.borrow() {
                return Ok(None);
            }
            if let Some(r) = get_plan(&self.store, key.plan_id).ok().flatten()
                && self.answer_waiter_if_not_current(key, &r.plan)
            {
                return Ok(None);
            }
            if now_ms() >= deadline_ms {
                return Err((
                    CheckFailureKind::StartFailed,
                    "Herdr unreachable".into(),
                    true,
                ));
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
                    let mut connected_since: Option<i64> = None;
                    loop {
                        if *shutdown_rx.borrow() {
                            return Ok(None);
                        }
                        if let Some(r) = get_plan(&self.store, key.plan_id).ok().flatten()
                            && check_current_key(&r.plan, key).is_err()
                        {
                            if let Some((term, _)) = self.find_herdr_checker(key) {
                                end_if_present(
                                    client,
                                    &term,
                                    &self.shutdown_tx,
                                    self.poll_interval,
                                )
                                .await;
                            }
                            self.answer_waiter_if_not_current(key, &r.plan);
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
                        let now = now_ms();
                        if now >= deadline_ms {
                            return Err((
                                CheckFailureKind::StartFailed,
                                "Herdr unreachable".into(),
                                true,
                            ));
                        }
                        if self.herdr.read_table(|t| t.is_connected()) {
                            let since = *connected_since.get_or_insert(now);
                            if now.saturating_sub(since) >= grace_ms {
                                let _ = fs::remove_dir_all(&per_run_dir);
                                continue 'start;
                            }
                        } else {
                            connected_since = None;
                        }
                        tokio::select! {
                            _ = tokio::time::sleep(self.poll_interval) => {}
                            _ = shutdown_rx.changed() => return Ok(None),
                        }
                    }
                }
                Err(e) => {
                    return Err((
                        CheckFailureKind::StartFailed,
                        clean_detail(&e.to_string()),
                        false,
                    ));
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
        Ok(Some((handle, fell_back)))
    }
}

/// Ends and removes a checker terminal, retrying on transient Herdr errors until confirmed or
/// the server shuts down so discarded checkers never leak.
pub(crate) async fn end_if_present(
    client: &airport_machine::HerdrClient,
    terminal: &str,
    shutdown_tx: &watch::Sender<bool>,
    retry_interval: Duration,
) {
    if terminal.is_empty() {
        return;
    }
    let mut shutdown_rx = shutdown_tx.subscribe();
    loop {
        if *shutdown_rx.borrow() {
            return;
        }
        let end_ok = match client.end_terminal(terminal, Duration::from_secs(5)).await {
            Ok(())
            | Err(HerdrError::Rpc {
                kind: RpcErrorKind::NotFound,
                ..
            }) => true,
            Err(_) => false,
        };
        if end_ok {
            match client.remove_terminal(terminal).await {
                Ok(_)
                | Err(HerdrError::Rpc {
                    kind: RpcErrorKind::NotFound,
                    ..
                }) => return,
                Err(_) => {}
            }
        }
        tokio::select! {
            _ = tokio::time::sleep(retry_interval) => {}
            _ = shutdown_rx.changed() => return,
        }
    }
}

pub(super) fn find_disk_result(run_dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(run_dir).ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with("check-") && entry.path().is_dir() {
            return Some(entry.path().join("result.json"));
        }
    }
    None
}
