//! Startup recovery and filesystem/Herdr lookup helpers for `PlanCheckCoordinator`.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use airport_machine::{HerdrError, RpcErrorKind, TerminalState};

use crate::machine::checker::CheckHandle;
use crate::machine::plan_checks::{
    LABEL_CHECKER_ID, LABEL_CHECKER_ROLE, LABEL_PLAN_ATTEMPT, LABEL_PLAN_ID, LABEL_PLAN_LOOK,
    LABEL_PLAN_STEP, PlanCheckCoordinator,
};
use crate::plans::contract::{PlanState, PlanStepState};
use crate::plans::flight_store::list_checking_flight_plans;
use crate::plans::seams::CheckFailureKind;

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
            if rec.plan.state != PlanState::Active {
                continue;
            }
            for step in &rec.plan.steps {
                if step.state != PlanStepState::Checking {
                    continue;
                }
                let Some(cs) = step.check_state.as_ref() else {
                    continue;
                };
                let run_dir = self.run_dir_for(rec.plan.id, &step.id, cs.look, cs.attempt);
                if let (Some(term), Some(file)) = (cs.terminal.as_ref(), cs.result_file.as_ref()) {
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
                if let Some((check_id, result_file)) = find_disk_check_dir(&run_dir) {
                    if result_file.is_file() {
                        let handle = CheckHandle {
                            terminal: String::new(),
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
                    } else {
                        self.record_failure(
                            rec.plan.id,
                            &step.id,
                            cs.look,
                            cs.attempt,
                            CheckFailureKind::Crashed,
                            "checker ended before producing a result".into(),
                            &run_dir,
                        )
                        .await;
                    }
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

    fn find_herdr_checker(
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
                    term.state != TerminalState::Finished
                        && term.labels.get(LABEL_CHECKER_ROLE).map(String::as_str)
                            == Some("checker")
                        && term.labels.get(LABEL_PLAN_ID).map(String::as_str)
                            == Some(pid_s.as_str())
                        && term.labels.get(LABEL_PLAN_STEP).map(String::as_str) == Some(step_id)
                        && term.labels.get(LABEL_PLAN_LOOK).map(String::as_str)
                            == Some(look_s.as_str())
                        && term.labels.get(LABEL_PLAN_ATTEMPT).map(String::as_str)
                            == Some(att_s.as_str())
                })
                .and_then(|term| {
                    let cid = term.labels.get(LABEL_CHECKER_ID)?.clone();
                    Some((term.address.clone(), cid))
                })
        })
    }
}

pub(crate) async fn end_if_present(client: &airport_machine::HerdrClient, terminal: &str) {
    if terminal.is_empty() {
        return;
    }
    match client.end_terminal(terminal, Duration::from_secs(5)).await {
        Ok(_)
        | Err(HerdrError::Rpc {
            kind: RpcErrorKind::NotFound,
            ..
        }) => {}
        Err(_) => {}
    }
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
