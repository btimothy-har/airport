//! Server-owned coordinator for flight-keyed plan checks, waiters, and `end_step` orchestration.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use airport_machine::copies::mkdir_0700;
use airport_machine::host::write_file_0600;
use airport_machine::patch::capture_patch;
use airport_machine::run::SystemRunner;
use tokio::sync::{broadcast, oneshot, watch};

use crate::agents::flights::store as flights_store;
use crate::contract::ServerEvent;
use crate::machine::checker::CheckHandle;
use crate::machine::plan_notices::{
    build_end_response, enqueue_plan_check_delivery, post_size_notice,
};
use crate::machine::{HerdrFeed, MachineRuntime};
use crate::plans::checks::record_check_tree;
use crate::plans::contract::{
    EndPlanStepResponse, EndStepOutcome, PlanItemAnswer, PlanStepPatch, PlanStepState,
};
use crate::plans::flight_store::update_flight_plan;
use crate::plans::items::record_step_patch;
use crate::plans::rules::end_flight_step;
use crate::plans::seams::EndStepDecision;
use crate::plans::store::{PlanOwner, get_plan};
use crate::store::{Store, StoreError};

pub const DEFAULT_CHECK_TIMEOUT_MS: u64 = 60 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS: u64 = 200;
pub(super) const CHECKER_TOOLS: [&str; 5] = ["read", "grep", "glob", "find", "bash"];
pub(super) const LABEL_PLAN_ID: &str = "airport.plan_id";
pub(super) const LABEL_PLAN_STEP: &str = "airport.plan_step";
pub(super) const LABEL_PLAN_LOOK: &str = "airport.plan_look";
pub(super) const LABEL_PLAN_ATTEMPT: &str = "airport.plan_attempt";

type WaiterKey = (i64, String, i64);
type DriverKey = (i64, String, i64, i64);

pub struct PlanCheckCoordinator {
    pub(super) store: Arc<Store>,
    pub(super) events_tx: broadcast::Sender<ServerEvent>,
    pub(super) shutdown_tx: watch::Sender<bool>,
    pub(super) herdr: Arc<HerdrFeed>,
    pub(super) machine: Arc<MachineRuntime>,
    pub(super) timeout: Duration,
    pub(super) poll_interval: Duration,
    plan_locks: Mutex<HashMap<i64, Arc<tokio::sync::Mutex<()>>>>,
    waiters: Mutex<HashMap<WaiterKey, Vec<oneshot::Sender<EndPlanStepResponse>>>>,
    active_drivers: Mutex<HashSet<DriverKey>>,
}

impl PlanCheckCoordinator {
    pub fn new(
        store: Arc<Store>,
        events_tx: broadcast::Sender<ServerEvent>,
        shutdown_tx: watch::Sender<bool>,
        herdr: Arc<HerdrFeed>,
        machine: Arc<MachineRuntime>,
    ) -> Arc<Self> {
        let timeout_ms = std::env::var("AIRPORT_CHECK_TIMEOUT_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&ms| ms > 0)
            .unwrap_or(DEFAULT_CHECK_TIMEOUT_MS);
        let poll_ms = std::env::var("AIRPORT_CHECK_POLL_MS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&ms| ms > 0)
            .unwrap_or(DEFAULT_POLL_INTERVAL_MS);
        Arc::new(Self {
            store,
            events_tx,
            shutdown_tx,
            herdr,
            machine,
            timeout: Duration::from_millis(timeout_ms),
            poll_interval: Duration::from_millis(poll_ms),
            plan_locks: Mutex::new(HashMap::new()),
            waiters: Mutex::new(HashMap::new()),
            active_drivers: Mutex::new(HashSet::new()),
        })
    }

    pub(super) fn plan_lock(&self, plan_id: i64) -> Arc<tokio::sync::Mutex<()>> {
        let mut map = self.plan_locks.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(
            map.entry(plan_id)
                .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
        )
    }

    pub(super) fn run_dir_for(
        &self,
        plan_id: i64,
        step_id: &str,
        look: i64,
        attempt: i64,
    ) -> PathBuf {
        self.machine
            .server_home
            .join("plan-checks")
            .join(format!("p{plan_id}-{step_id}-l{look}-a{attempt}"))
    }

    pub(super) fn patch_file_for(&self, plan_id: i64, step_id: &str, look: i64) -> PathBuf {
        self.machine
            .server_home
            .join("plan-checks")
            .join(format!("p{plan_id}-{step_id}-l{look}.patch"))
    }

    fn register_waiter(
        &self,
        plan_id: i64,
        step_id: &str,
        look: i64,
    ) -> oneshot::Receiver<EndPlanStepResponse> {
        let (tx, rx) = oneshot::channel();
        let mut map = self.waiters.lock().unwrap_or_else(|e| e.into_inner());
        map.entry((plan_id, step_id.to_string(), look))
            .or_default()
            .push(tx);
        rx
    }

    async fn await_waiter(
        &self,
        rx: oneshot::Receiver<EndPlanStepResponse>,
    ) -> Result<EndPlanStepResponse, StoreError> {
        let mut shutdown_rx = self.shutdown_tx.subscribe();
        if *shutdown_rx.borrow() {
            return Err(StoreError::Internal(
                "server shutting down; check continues in background".into(),
            ));
        }
        tokio::select! {
            res = rx => res.map_err(|_| StoreError::Internal("check driver ended without a result".into())),
            _ = shutdown_rx.changed() => Err(StoreError::Internal(
                "server shutting down; check continues in background".into(),
            )),
        }
    }

    pub(super) fn drop_waiters(&self, plan_id: i64, step_id: &str, look: i64) {
        let mut map = self.waiters.lock().unwrap_or_else(|e| e.into_inner());
        map.remove(&(plan_id, step_id.to_string(), look));
    }

    pub(super) fn deliver_or_enqueue(
        &self,
        owner: &PlanOwner,
        plan_id: i64,
        step_id: &str,
        look: i64,
        resp: EndPlanStepResponse,
    ) {
        let senders = {
            let mut map = self.waiters.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(&(plan_id, step_id.to_string(), look))
                .unwrap_or_default()
        };
        let mut delivered = false;
        for tx in senders {
            if tx.send(resp.clone()).is_ok() {
                delivered = true;
            }
        }
        if !delivered
            && let (Some(tid), Some(term)) =
                (owner.tower_id.as_deref(), owner.terminal_key.as_deref())
        {
            let _ = enqueue_plan_check_delivery(
                &self.store,
                &self.events_tx,
                tid,
                term,
                step_id,
                &resp,
            );
        }
    }

    pub(super) fn flight_worktree(&self, owner: &PlanOwner) -> Result<PathBuf, StoreError> {
        let tid = owner
            .tower_id
            .as_deref()
            .ok_or_else(|| StoreError::Conflict("plan has no tower_id".into()))?;
        let fid = owner
            .flight_id
            .as_deref()
            .ok_or_else(|| StoreError::Conflict("plan has no flight_id".into()))?;
        let flights = flights_store::list_flights(&self.store, tid)?;
        let flight = flights
            .into_iter()
            .find(|f| f.id == fid)
            .ok_or_else(|| StoreError::NotFound(format!("flight {fid} not found")))?;
        Ok(PathBuf::from(flight.copy.path))
    }

    pub(super) async fn capture_step_patch(
        &self,
        worktree: PathBuf,
        base: String,
        patch_path: PathBuf,
    ) -> Result<(PlanStepPatch, String), StoreError> {
        tokio::task::spawn_blocking(move || {
            let runner = SystemRunner;
            let captured = capture_patch(&worktree, &base, &runner)
                .map_err(|e| StoreError::Internal(format!("capture patch: {e}")))?;
            if let Some(parent) = patch_path.parent() {
                mkdir_0700(parent)
                    .map_err(|e| StoreError::Internal(format!("create patch dir: {e}")))?;
            }
            let patch_str = String::from_utf8_lossy(&captured.patch);
            write_file_0600(&patch_path, &patch_str)
                .map_err(|e| StoreError::Internal(format!("write patch file: {e}")))?;
            let patch = PlanStepPatch {
                patch_id: captured.patch_id.unwrap_or_default(),
                tree: Some(captured.tree.clone()),
                added: captured.added as i64,
                deleted: captured.deleted as i64,
                file: patch_path.to_string_lossy().into_owned(),
            };
            Ok((patch, captured.tree))
        })
        .await
        .map_err(|e| StoreError::Internal(format!("capture task join: {e}")))?
    }

    /// Handles `POST /api/v1/plans/{plan_id}/steps/{step_id}/end` for a flight-keyed plan.
    pub async fn end_step(
        self: &Arc<Self>,
        plan_id: i64,
        step_id: String,
        result_text: String,
        item_answers: Vec<PlanItemAnswer>,
        authorize: impl FnOnce(&PlanOwner) -> Result<(), StoreError>,
    ) -> Result<EndPlanStepResponse, StoreError> {
        let lock = self.plan_lock(plan_id);
        let guard = lock.lock().await;

        let record = get_plan(&self.store, plan_id)?
            .ok_or_else(|| StoreError::NotFound(format!("plan {plan_id} not found")))?;
        authorize(&record.owner)?;
        let owner = record.owner.clone();

        let step_meta = record
            .plan
            .steps
            .iter()
            .find(|s| s.id == step_id)
            .ok_or_else(|| StoreError::NotFound(format!("step {step_id} not found")))?;
        if step_meta.state == PlanStepState::Checking
            && let Some(cs) = step_meta.check_state.as_ref()
        {
            if record.plan.state != airport_protocol::PlanState::Active {
                return Err(StoreError::Conflict("plan is not active".into()));
            }
            let rx = self.register_waiter(plan_id, &step_id, cs.look);
            let look = cs.look;
            let attempt = cs.attempt;
            let existing = match (cs.terminal.as_deref(), cs.result_file.as_deref()) {
                (Some(term), Some(rf)) if !term.is_empty() && !rf.is_empty() => {
                    let rf_path = PathBuf::from(rf);
                    let check_id = rf_path
                        .parent()
                        .and_then(|p| p.file_name())
                        .and_then(|n| n.to_str())
                        .and_then(|n| n.strip_prefix("check-"))
                        .unwrap_or("")
                        .to_string();
                    Some(CheckHandle {
                        check_id,
                        terminal: term.to_string(),
                        result_file: rf_path,
                    })
                }
                _ => None,
            };
            drop(guard);
            self.spawn_driver(plan_id, step_id, look, attempt, existing, false);
            return self.await_waiter(rx).await;
        }

        let worktree = self.flight_worktree(&owner)?;
        let next_look = step_meta.looks.unwrap_or(0) + 1;
        let had_patch = step_meta.patch.is_some();
        let patch_path = self.patch_file_for(plan_id, &step_id, next_look);
        let (captured_patch, captured_tree) = self
            .capture_step_patch(worktree, record.plan.base.clone(), patch_path)
            .await?;
        let step_id_tx = step_id.clone();
        let (next_plan, (decision_tag, size_notice)) = update_flight_plan(
            &self.store,
            &self.events_tx,
            plan_id,
            |_| Ok(()),
            |plan, at| {
                let decision = end_flight_step(
                    plan,
                    &step_id_tx,
                    result_text.clone(),
                    item_answers.clone(),
                    at,
                )?;
                match decision {
                    EndStepDecision::Completed { plan: p } => {
                        let (p, notice) =
                            record_step_patch(&p, &step_id_tx, captured_patch.clone())?;
                        Ok((
                            Some(p),
                            (
                                EndDecisionKind::Completed,
                                (!had_patch).then_some(notice).flatten(),
                            ),
                        ))
                    }
                    EndStepDecision::HeldForController { plan: p, .. } => {
                        let (p, _) = record_step_patch(&p, &step_id_tx, captured_patch.clone())?;
                        Ok((Some(p), (EndDecisionKind::HeldForController, None)))
                    }
                    EndStepDecision::StartCheck { plan: p, info } => {
                        let (p, notice) =
                            record_step_patch(&p, &step_id_tx, captured_patch.clone())?;
                        let p = record_check_tree(
                            &p,
                            &step_id_tx,
                            captured_patch.patch_id.clone(),
                            captured_tree.clone(),
                        )?;
                        Ok((
                            Some(p),
                            (
                                EndDecisionKind::StartCheck(info.look, info.attempt),
                                (!had_patch).then_some(notice).flatten(),
                            ),
                        ))
                    }
                }
            },
        )?;

        if let Some(notice) = &size_notice
            && let (Some(tid), Some(fid)) = (owner.tower_id.as_deref(), owner.flight_id.as_deref())
        {
            let _ = post_size_notice(&self.store, &self.events_tx, tid, fid, notice);
        }

        match decision_tag {
            EndDecisionKind::Completed => {
                drop(guard);
                Ok(build_end_response(
                    next_plan,
                    &step_id,
                    EndStepOutcome::Completed,
                    None,
                    size_notice.as_ref(),
                ))
            }
            EndDecisionKind::HeldForController => {
                drop(guard);
                Ok(build_end_response(
                    next_plan,
                    &step_id,
                    EndStepOutcome::HeldForController,
                    None,
                    size_notice.as_ref(),
                ))
            }
            EndDecisionKind::StartCheck(look, attempt) => {
                let rx = self.register_waiter(plan_id, &step_id, look);
                drop(guard);
                self.spawn_driver(plan_id, step_id, look, attempt, None, true);
                self.await_waiter(rx).await
            }
        }
    }

    pub(super) fn spawn_driver(
        self: &Arc<Self>,
        plan_id: i64,
        step_id: String,
        look: i64,
        attempt: i64,
        initial_handle: Option<CheckHandle>,
        clean_dir_first: bool,
    ) {
        let key = (plan_id, step_id.clone(), look, attempt);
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
            coord
                .run_driver(
                    plan_id,
                    &step_id,
                    look,
                    attempt,
                    initial_handle,
                    clean_dir_first,
                )
                .await;
            let mut active = coord
                .active_drivers
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            active.remove(&key);
        });
    }
}

enum EndDecisionKind {
    Completed,
    HeldForController,
    StartCheck(i64, i64),
}
