//! Checker startup (with StartUncertain grace re-start) and checker agent creation.

use std::fs;
use std::path::Path;

use airport_machine::host::ProcessEnv;
use airport_machine::patch::base_commit;
use airport_machine::run::SystemRunner;

use crate::machine::checker::{self, CheckHandle, CheckerError};
use crate::machine::checker_checkout;
use crate::machine::checker_config;
use crate::machine::plan_checks::{CheckKey, PlanCheckCoordinator};
use crate::machine::plan_checks_apply::{check_current_key, clean_detail};
use crate::machine::plan_checks_recovery::{StartError, end_if_present, start_uncertain_grace_ms};
use crate::machine::plan_notices::post_size_notice;
use crate::plans::checks::{record_check_started, record_check_tree};
use crate::plans::flight_store::update_flight_plan;
use crate::plans::items::record_step_patch;
use crate::plans::seams::{CheckPatches, StepTypeProvider};
use crate::plans::step_types::BuiltinStepTypes;
use crate::plans::store::{PlanRecord, get_plan};
use crate::store::now_ms;
impl PlanCheckCoordinator {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn start_checker(
        &self,
        client: &airport_machine::HerdrClient,
        rec: &PlanRecord,
        key: &CheckKey,
        worktree: &Path,
        run_dir: &Path,
        deadline_ms: i64,
        mut fell_back: bool,
    ) -> Result<Option<(CheckHandle, bool)>, StartError> {
        let plan = &rec.plan;
        let step = plan
            .steps
            .iter()
            .find(|s| s.id == key.step_id)
            .ok_or_else(|| StartError::Failed(format!("step {} missing", key.step_id)))?;
        let cs = step
            .check_state
            .as_ref()
            .ok_or_else(|| StartError::Failed("missing check state".into()))?;

        let step_file = key.patch_file(&self.machine.server_home);
        let whole_file = key.whole_patch_file(&self.machine.server_home);
        let tree_oid = if let Some(tree) = cs.tree.clone() {
            tree
        } else {
            checker_checkout::ensure_exclude(worktree.to_path_buf())
                .await
                .map_err(StartError::Failed)?;
            let (captured_patch, captured_tree, fb) = self
                .capture_step_patch(
                    worktree.to_path_buf(),
                    step.start_tree.clone(),
                    plan.base.clone(),
                    step_file.clone(),
                    whole_file.clone(),
                )
                .await
                .map_err(|e| StartError::Failed(e.message().to_string()))?;
            fell_back = fell_back || fb;
            let pid = captured_patch.patch_id.clone();
            let (_, notice) = update_flight_plan(
                &self.store,
                &self.events_tx,
                plan.id,
                |_| Ok(()),
                |p, _| {
                    check_current_key(p, key)?;
                    let (p, notice) = record_step_patch(p, &key.step_id, captured_patch.clone())?;
                    let p =
                        record_check_tree(&p, &key.step_id, pid.clone(), captured_tree.clone())?;
                    Ok((Some(p), notice))
                },
            )
            .map_err(|e| StartError::Failed(e.message().to_string()))?;
            if let Some(notice) = notice.as_ref() {
                post_size_notice(&self.store, &self.events_tx, &rec.owner, notice);
            }
            captured_tree
        };
        let base_commit = {
            let (wt, base) = (worktree.to_path_buf(), plan.base.clone());
            tokio::task::spawn_blocking(move || base_commit(&wt, &base, &SystemRunner))
                .await
                .map_err(|e| e.to_string())
                .and_then(|r| r.map_err(|e| e.to_string()))
                .map_err(StartError::Failed)?
        };
        let patches = CheckPatches {
            step_file: step_file.to_string_lossy().into_owned(),
            whole_file: whole_file.to_string_lossy().into_owned(),
            base_commit,
            step_from_base: fell_back,
        };

        let spec = BuiltinStepTypes
            .check_spec(plan, step, key.look, cs.whole_change, &patches)
            .map_err(|e| StartError::Failed(e.message().to_string()))?;
        let (mut check_id, checkout_dir) = checker_checkout::allocate_checkout(
            &self.machine.server_home,
            plan.id,
            worktree,
            &tree_oid,
        )
        .await
        .map_err(StartError::Failed)?;
        let mut req = checker_config::plan_check_request(
            &self.machine.install_dir,
            checkout_dir,
            run_dir,
            check_id.clone(),
            spec,
            key,
        );

        let mut shutdown_rx = self.shutdown_tx.subscribe();
        let (grace_ms, mut asked_herdr) = (start_uncertain_grace_ms(), false);
        let handle = 'start: loop {
            if *shutdown_rx.borrow() {
                return Ok(None);
            }
            if let Some(r) = get_plan(&self.store, key.plan_id).ok().flatten()
                && self.answer_waiter_if_not_current(key, &r.plan)
            {
                checker_checkout::remove_checkout(worktree.to_path_buf(), check_id).await;
                return Ok(None);
            }
            if now_ms() >= deadline_ms {
                checker_checkout::remove_checkout(worktree.to_path_buf(), check_id).await;
                return Err(if asked_herdr {
                    StartError::HerdrUnreachable
                } else {
                    StartError::TimedOut
                });
            }
            asked_herdr = true;
            match checker::start_check(client, &req, &ProcessEnv).await {
                Ok(h) => break h,
                Err(CheckerError::Herdr(_)) => {
                    tokio::select! {
                        _ = tokio::time::sleep(self.poll_interval) => {}
                        _ = shutdown_rx.changed() => return Ok(None),
                    }
                }
                Err(CheckerError::StartUncertain { per_run_dir, .. }) => {
                    let result_file = per_run_dir.join("result.json");
                    let mut connected_since: Option<i64> = None;
                    loop {
                        if *shutdown_rx.borrow() {
                            return Ok(None);
                        }
                        if let Some(r) = get_plan(&self.store, key.plan_id).ok().flatten()
                            && check_current_key(&r.plan, key).is_err()
                        {
                            let ended = match self.find_herdr_checker(key) {
                                Some((term, _)) => {
                                    end_if_present(
                                        client,
                                        &term,
                                        &self.shutdown_tx,
                                        self.poll_interval,
                                    )
                                    .await
                                }
                                None => true,
                            };
                            if ended {
                                let _ = fs::remove_dir_all(&per_run_dir);
                                checker_checkout::remove_checkout(worktree.to_path_buf(), check_id)
                                    .await;
                            }
                            self.answer_waiter_if_not_current(key, &r.plan);
                            return Ok(None);
                        }
                        if let Some((term_addr, found_id)) = self.find_herdr_checker(key) {
                            break 'start CheckHandle {
                                terminal: term_addr,
                                result_file,
                                check_id: found_id,
                            };
                        }
                        let now = now_ms();
                        if now >= deadline_ms {
                            return Err(StartError::HerdrUnreachable);
                        }
                        if self.herdr.read_table(|t| t.is_connected()) {
                            let since = *connected_since.get_or_insert(now);
                            if now.saturating_sub(since) >= grace_ms {
                                check_id = checker_checkout::replace_checkout(
                                    &self.machine.server_home,
                                    plan.id,
                                    worktree,
                                    &tree_oid,
                                    &per_run_dir,
                                    check_id,
                                    &mut req,
                                )
                                .await
                                .map_err(StartError::Failed)?;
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
                    checker_checkout::remove_checkout(worktree.to_path_buf(), check_id).await;
                    return Err(StartError::Failed(clean_detail(&e.to_string())));
                }
            }
        };

        let h_term = handle.terminal.clone();
        let h_file = handle.result_file.to_string_lossy().into_owned();
        let checker_agent_id = Some(
            self.create_checker_agent(plan.id, &h_term)
                .map_err(StartError::Failed)?,
        );
        let _ = update_flight_plan(
            &self.store,
            &self.events_tx,
            plan.id,
            |_| Ok(()),
            |p, _| {
                check_current_key(p, key)?;
                Ok((
                    Some(record_check_started(
                        p,
                        &key.step_id,
                        h_term.clone(),
                        h_file.clone(),
                        checker_agent_id.clone(),
                    )?),
                    (),
                ))
            },
        );
        Ok(Some((handle, fell_back)))
    }

    /// Creates the `AgentKind::Checker` identity for a plan check run, propagating any error so
    /// callers fail the check start into the retry path instead of recording `checker_agent_id = None`.
    pub(super) fn create_checker_agent(
        &self,
        plan_id: i64,
        terminal: &str,
    ) -> Result<airport_protocol::AgentId, String> {
        let rec = get_plan(&self.store, plan_id)
            .map_err(|e| format!("could not read plan {plan_id}: {e:?}"))?
            .ok_or_else(|| format!("plan {plan_id} not found"))?;
        let (Some(tid), Some(fid)) = (rec.owner.tower_id, rec.owner.flight_id) else {
            return Err("plan missing tower or flight scope for checker agent".into());
        };
        crate::agents::identities::store::create_agent(
            &self.store,
            &tid,
            airport_protocol::CreateAgentRequest {
                kind: airport_protocol::AgentKind::Checker,
                flight_id: Some(fid),
                terminal: Some(terminal.to_string()),
                tab: None,
            },
        )
        .map(|a| a.id)
        .map_err(|e| format!("could not create checker agent: {e:?}"))
    }
}
