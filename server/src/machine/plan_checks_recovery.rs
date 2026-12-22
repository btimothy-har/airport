//! Startup recovery and filesystem/Herdr lookup helpers for `PlanCheckCoordinator`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use crate::machine::checker::{CHECKER_ID_KEY, CHECKER_ROLE_KEY, CHECKER_ROLE_VAL, CheckHandle};
use crate::machine::plan_checks::{
    LABEL_PLAN_ATTEMPT, LABEL_PLAN_ID, LABEL_PLAN_LOOK, LABEL_PLAN_STEP, PlanCheckCoordinator,
};
use crate::plans::contract::PlanStepState;
use crate::plans::flight_store::list_checking_flight_plans;
use crate::plans::seams::CheckFailureKind;
use crate::plans::store::PlanOwner;

impl PlanCheckCoordinator {
    /// Waits for `HerdrFeed`'s initial `Connected` snapshot, then resumes or collects every
    /// flight-keyed plan step left in `Checking` across a server restart without double-starting.
    pub async fn recover_on_startup(self: Arc<Self>) {
        let mut shutdown_rx = self.shutdown_tx.subscribe();
        loop {
            if *shutdown_rx.borrow() {
                return;
            }
            if self.herdr.read_table(|t| t.is_connected()) {
                break;
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(50)) => {}
                _ = shutdown_rx.changed() => return,
            }
        }

        let records = match list_checking_flight_plans(&self.store) {
            Ok(r) => r,
            Err(_) => return,
        };
        for rec in records {
            for step in &rec.plan.steps {
                if step.state != PlanStepState::Checking {
                    continue;
                }
                let Some(cs) = step.check_state.as_ref() else {
                    continue;
                };
                let run_dir = self.run_dir_for(rec.plan.id, &step.id, cs.look, cs.attempt);
                if let (Some(term), Some(file)) = (cs.terminal.as_ref(), cs.result_file.as_ref())
                    && !term.is_empty()
                {
                    let check_id = extract_check_id(Path::new(file));
                    let handle = CheckHandle {
                        terminal: term.clone(),
                        result_file: PathBuf::from(file),
                        check_id,
                    };
                    self.spawn_driver(
                        rec.plan.id,
                        step.id.clone(),
                        cs.look,
                        cs.attempt,
                        Some(handle),
                        false,
                    );
                    continue;
                }
                if let Some((term_addr, check_id)) =
                    self.find_herdr_checker(rec.plan.id, &step.id, cs.look, cs.attempt)
                {
                    let result_file = run_dir
                        .join(format!("check-{check_id}"))
                        .join("result.json");
                    let handle = CheckHandle {
                        terminal: term_addr,
                        result_file,
                        check_id,
                    };
                    self.spawn_driver(
                        rec.plan.id,
                        step.id.clone(),
                        cs.look,
                        cs.attempt,
                        Some(handle),
                        false,
                    );
                    continue;
                }
                if let Some((_check_id, result_file)) = find_disk_check_dir(&run_dir) {
                    self.recover_disk_result(
                        rec.plan.id,
                        &rec.owner,
                        &step.id,
                        cs.look,
                        cs.attempt,
                        &result_file,
                        &run_dir,
                    )
                    .await;
                    continue;
                }
                self.spawn_driver(
                    rec.plan.id,
                    step.id.clone(),
                    cs.look,
                    cs.attempt,
                    None,
                    false,
                );
            }
        }
    }

    /// Applies a result file left on disk when no Herdr terminal remains (never passing an empty
    /// terminal string to `collect_check`).
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn recover_disk_result(
        self: &Arc<Self>,
        plan_id: i64,
        owner: &PlanOwner,
        step_id: &str,
        look: i64,
        attempt: i64,
        result_file: &Path,
        run_dir: &Path,
    ) {
        if let Some(val) = read_result_json(result_file) {
            if let Ok(worktree) = self.flight_worktree(owner) {
                self.apply_collected_report(
                    plan_id, owner, &worktree, step_id, look, attempt, val, run_dir,
                )
                .await;
            } else {
                self.record_failure(
                    plan_id,
                    step_id,
                    look,
                    attempt,
                    CheckFailureKind::Crashed,
                    "flight worktree not found".into(),
                    run_dir,
                )
                .await;
            }
        } else {
            self.record_failure(
                plan_id,
                step_id,
                look,
                attempt,
                CheckFailureKind::Crashed,
                "checker ended before producing a result".into(),
                run_dir,
            )
            .await;
        }
    }

    /// Matches any Herdr terminal (live or finished) carrying this check's labels so finished
    /// unrecorded checkers are collected and removed rather than leaked.
    pub(super) fn find_herdr_checker(
        &self,
        plan_id: i64,
        step_id: &str,
        look: i64,
        attempt: i64,
    ) -> Option<(String, String)> {
        let pid_s = plan_id.to_string();
        let look_s = look.to_string();
        let att_s = attempt.to_string();
        self.herdr.read_table(|t| {
            t.terminals()
                .find(|term| {
                    term.labels.get(CHECKER_ROLE_KEY).map(String::as_str) == Some(CHECKER_ROLE_VAL)
                        && term.labels.get(LABEL_PLAN_ID).map(String::as_str)
                            == Some(pid_s.as_str())
                        && term.labels.get(LABEL_PLAN_STEP).map(String::as_str) == Some(step_id)
                        && term.labels.get(LABEL_PLAN_LOOK).map(String::as_str)
                            == Some(look_s.as_str())
                        && term.labels.get(LABEL_PLAN_ATTEMPT).map(String::as_str)
                            == Some(att_s.as_str())
                })
                .and_then(|term| {
                    let cid = term.labels.get(CHECKER_ID_KEY)?.clone();
                    Some((term.address.clone(), cid))
                })
        })
    }
}

pub(crate) async fn end_if_present(client: &airport_machine::HerdrClient, terminal: &str) {
    if terminal.is_empty() {
        return;
    }
    let _ = client.end_terminal(terminal, Duration::from_secs(5)).await;
    let _ = client.remove_terminal(terminal).await;
}

pub(crate) fn read_result_json(path: &Path) -> Option<serde_json::Value> {
    let raw = fs::read_to_string(path).ok()?;
    (!raw.trim().is_empty())
        .then(|| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .flatten()
}

fn extract_check_id(result_file: &Path) -> String {
    result_file
        .parent()
        .and_then(|p| p.file_name())
        .and_then(|n| n.to_str())
        .and_then(|n| n.strip_prefix("check-"))
        .unwrap_or("")
        .to_string()
}

fn find_disk_check_dir(run_dir: &Path) -> Option<(String, PathBuf)> {
    let entries = fs::read_dir(run_dir).ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if let Some(check_id) = name_str.strip_prefix("check-")
            && entry.path().is_dir()
        {
            return Some((check_id.to_string(), entry.path().join("result.json")));
        }
    }
    None
}
