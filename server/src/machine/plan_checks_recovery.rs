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
