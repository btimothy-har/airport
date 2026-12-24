//! Startup recovery, Herdr label lookup, disk-result recovery, Herdr-unavailable settling, and
//! resilient terminal cleanup.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::watch;

use airport_machine::herdr::{HerdrError, RpcErrorKind};

use crate::machine::checker::{
    self, CHECKER_ID_KEY, CHECKER_ROLE_KEY, CHECKER_ROLE_VAL, parse_result_file,
};
use crate::machine::checker_checkout;
pub(super) use crate::machine::checker_checkout::{entries, find_disk_result};
use crate::machine::plan_checks::{
    CheckKey, LABEL_PLAN_ATTEMPT, LABEL_PLAN_ID, LABEL_PLAN_LOOK, LABEL_PLAN_STEP,
    PlanCheckCoordinator,
};
use crate::plans::contract::{PlanState, PlanStepState};
use crate::plans::flight_store::list_checking_flight_plans;
use crate::plans::seams::CheckFailureKind;
use crate::plans::store::get_plan;
use crate::store::now_ms;
/// How long Herdr is given to show itself, or a terminal whose start it did not confirm.
pub(super) fn start_uncertain_grace_ms() -> i64 {
    std::env::var("AIRPORT_START_UNCERTAIN_GRACE_MS")
        .ok()
        .and_then(|s| s.parse::<i64>().ok())
        .filter(|&v| v > 0)
        .unwrap_or(30_000)
}

/// Why a try got no checker: `HerdrUnreachable` when Herdr was asked and the limit passed before
/// it answered, `TimedOut` when the limit passed before Herdr was asked, or `Failed`.
pub(super) enum StartError {
    HerdrUnreachable,
    TimedOut,
    Failed(String),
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
        self.sweep_leftovers().await;
    }

    /// Ends the checkers and removes the files that no check needs any more, once Herdr is connected:
    /// a closed plan's files, and every run folder but that of a try still being checked. A checker is
    /// known by its run folder under this server's home, which goes only with the checker.
    pub(super) async fn sweep_leftovers(self: Arc<Self>) {
        let Some(client) = self.herdr_until_stop().await else {
            return;
        };
        for path in entries(&self.machine.server_home.join("plan-checks")) {
            let plan_id = path
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_prefix('p')?.split('-').next()?.parse::<i64>().ok());
            let Some(plan_id) = plan_id else { continue };
            let Ok(rec) = get_plan(&self.store, plan_id) else {
                continue;
            };
            let wt = rec
                .as_ref()
                .and_then(|r| self.flight_worktree(&r.owner).ok());
            let open = rec
                .map(|r| r.plan)
                .filter(|p| !matches!(p.state, PlanState::Complete | PlanState::Ended));
            if path.is_file() {
                if open.is_none() {
                    let _ = fs::remove_file(path);
                }
                continue;
            }
            let being_checked = open.iter().flat_map(|p| &p.steps).any(|s| {
                s.check_state.as_ref().is_some_and(|cs| {
                    CheckKey::new(plan_id, &s.id, cs.look, cs.attempt)
                        .run_dir(&self.machine.server_home)
                        == path
                })
            });
            if !being_checked {
                self.end_checkers(&client, entries(&path), wt.as_deref())
                    .await;
                let _ = fs::remove_dir(path);
            }
        }
    }

    /// Waits for Herdr's connection; `None` when the server stops first.
    pub(super) async fn herdr_until_stop(&self) -> Option<airport_machine::HerdrClient> {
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
            tokio::select! {
                _ = tokio::time::sleep(self.poll_interval) => {}
                _ = shutdown_rx.changed() => return None,
            }
        }
    }

    /// Ends the checkers of `checks` (the `check-<id>` folders of one run) and removes each folder
    /// whose checker is known to be gone, and the run's own when it is empty then.
    pub(super) async fn end_checkers(
        &self,
        client: &airport_machine::HerdrClient,
        checks: Vec<PathBuf>,
        worktree: Option<&Path>,
    ) {
        for check in checks {
            let check_id = check
                .file_name()
                .and_then(|n| n.to_str())
                .and_then(|n| n.strip_prefix("check-"));
            let (connected, terminal) = self.herdr.read_table(|table| {
                let terminal = table
                    .terminals()
                    .find(|t| {
                        check_id.is_some()
                            && t.labels.get(CHECKER_ID_KEY).map(String::as_str) == check_id
                    })
                    .map(|t| t.address.clone());
                (table.is_connected(), terminal)
            });
            let gone = match terminal {
                Some(terminal) => {
                    end_if_present(client, &terminal, &self.shutdown_tx, self.poll_interval).await
                }
                None => connected,
            };
            if gone {
                let _ = fs::remove_dir_all(&check);
                if let (Some(wt), Some(id)) = (worktree, check_id) {
                    checker_checkout::remove_checkout(wt.to_path_buf(), id.to_string()).await;
                }
                if let Some(run_dir) = check.parent() {
                    let _ = fs::remove_dir(run_dir);
                }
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
            self.apply_collected_report(key, worktree, val, Some(run_dir), false)
                .await;
        } else {
            self.record_failure(
                key,
                CheckFailureKind::Crashed,
                "checker terminal disappeared before writing a valid result".into(),
                Some(run_dir),
                false,
            )
            .await;
        }
    }

    /// The terminal of a checker this try started: labelled for it, and with its folder in the try's.
    pub(crate) fn find_herdr_checker(&self, key: &CheckKey) -> Option<(String, String)> {
        let pid = key.plan_id.to_string();
        let look_s = key.look.to_string();
        let att_s = key.attempt.to_string();
        let run_dir = key.run_dir(&self.machine.server_home);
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
                    if run_dir.join(format!("check-{check_id}")).is_dir() {
                        return Some((term.address.clone(), check_id));
                    }
                }
            }
            None
        })
    }

    /// Settles a try whose limit passed with Herdr unreachable, and ends its checker once Herdr
    /// answers again: until then its folder stays, so that a later start finds it.
    pub(super) async fn settle_without_herdr(
        self: &Arc<Self>,
        key: &CheckKey,
        run_dir: &Path,
        fresh: bool,
        base_fallback: bool,
    ) {
        self.settle_from_disk(key, run_dir, fresh, base_fallback)
            .await;
        // Out of the try's own name: after a continue the same look and try can run again, and must
        // not take this checker or its report for its own.
        let mut left = run_dir.as_os_str().to_owned();
        left.push(format!("-left-{}", now_ms()));
        let left = PathBuf::from(left);
        if fs::rename(run_dir, &left).is_err() || fs::remove_dir(&left).is_ok() {
            return; // no checker was started
        }
        let worktree = get_plan(&self.store, key.plan_id)
            .ok()
            .flatten()
            .and_then(|r| self.flight_worktree(&r.owner).ok());
        let checks = entries(&left);
        let coord = Arc::clone(self);
        tokio::spawn(async move {
            if let Some(client) = coord.herdr_until_stop().await {
                coord
                    .end_checkers(&client, checks, worktree.as_deref())
                    .await;
            }
        });
    }

    /// Applies a report the checker already wrote; only without one is the plan held. A `fresh` try
    /// started nothing: what lies in its folder is an earlier one's.
    async fn settle_from_disk(
        self: &Arc<Self>,
        key: &CheckKey,
        run_dir: &Path,
        fresh: bool,
        base_fallback: bool,
    ) {
        let Some(rec) = get_plan(&self.store, key.plan_id).ok().flatten() else {
            return;
        };
        if self.answer_waiter_if_not_current(key, &rec.plan) {
            return;
        }
        let step = rec
            .plan
            .steps
            .iter()
            .find(|s| s.id == key.step_id)
            .expect("checked above");
        let cs = step.check_state.clone().expect("checked above");
        let has_terminal = step
            .checker_agent_id
            .as_ref()
            .and_then(|aid| {
                crate::agents::identities::store::agent_terminal(&self.store, aid)
                    .ok()
                    .flatten()
            })
            .is_some();
        let report = cs
            .result_file
            .map(PathBuf::from)
            .or_else(|| (!fresh).then(|| find_disk_result(run_dir)).flatten())
            .and_then(|file| parse_result_file(&file));
        match (report, self.flight_worktree(&rec.owner)) {
            (Some(report), Ok(worktree)) => {
                self.apply_collected_report(key, &worktree, report, None, base_fallback)
                    .await;
            }
            _ => {
                let kind = if has_terminal {
                    CheckFailureKind::TimedOut
                } else {
                    CheckFailureKind::StartFailed
                };
                self.record_failure(key, kind, "Herdr unreachable".into(), None, true)
                    .await;
            }
        }
    }

    pub(super) async fn wait_herdr_client(
        &self,
        key: &CheckKey,
        deadline_ms: i64,
    ) -> Option<airport_machine::HerdrClient> {
        // A server that starts after the limit still gives its connection to Herdr time to come up.
        let give_up_ms = deadline_ms.max(now_ms().saturating_add(start_uncertain_grace_ms()));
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
            if now_ms() >= give_up_ms {
                return None;
            }
            tokio::select! {
                _ = tokio::time::sleep(self.poll_interval) => {}
                _ = shutdown_rx.changed() => return None,
            }
        }
    }
}

/// Ends and removes a checker terminal, retrying on transient Herdr errors until confirmed or
/// the server shuts down so discarded checkers never leak. Returns whether it is confirmed gone.
pub(crate) async fn end_if_present(
    client: &airport_machine::HerdrClient,
    terminal: &str,
    shutdown_tx: &watch::Sender<bool>,
    retry_interval: Duration,
) -> bool {
    if terminal.is_empty() {
        return true;
    }
    let mut shutdown_rx = shutdown_tx.subscribe();
    loop {
        if *shutdown_rx.borrow() {
            return false;
        }
        let gone = |r: Result<(), HerdrError>| {
            matches!(
                r,
                Ok(())
                    | Err(HerdrError::Rpc {
                        kind: RpcErrorKind::NotFound,
                        ..
                    })
            )
        };
        if gone(client.end_terminal(terminal, Duration::from_secs(5)).await)
            && gone(client.remove_terminal(terminal).await.map(|_| ()))
        {
            return true;
        }
        tokio::select! {
            _ = tokio::time::sleep(retry_interval) => {}
            _ = shutdown_rx.changed() => return false,
        }
    }
}
