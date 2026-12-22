//! Server-side coordinator for program-run flight plan checks: check identity, patch capture,
//! per-plan serialization, single-waiter settlement, and closed-plan cleanup.

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tokio::sync::{Mutex as AsyncMutex, broadcast, oneshot, watch};

use airport_machine::copies::mkdir_0700;
use airport_machine::host::write_file_0600;
use airport_machine::patch::{capture_patch, capture_tree, diff_trees};
use airport_machine::run::SystemRunner;

use crate::agents::flights::store as flights_store;
use crate::contract::ServerEvent;
use crate::machine::plan_notices::{build_end_response, plan_check_delivery, post_size_notice};
use crate::machine::{HerdrFeed, MachineRuntime};
use crate::plans::checks::record_check_tree;
use crate::plans::contract::{
    EndPlanStepResponse, EndStepOutcome, PlanItemAnswer, PlanState, PlanStepPatch, PlanStepState,
};
use crate::plans::flight_store::{update_flight_plan, update_flight_plan_with_delivery};
use crate::plans::items::record_step_patch;
use crate::plans::rules::end_flight_step;
use crate::plans::seams::EndStepDecision;
use crate::plans::store::{PlanOwner, get_plan};
use crate::store::{Store, StoreError, now_ms};

pub const DEFAULT_CHECK_TIMEOUT_MS: u64 = 60 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS: u64 = 200;
// Only tools omp gives every session: `--tools` with one it leaves out (`find` without a judge model) fails the start.
pub(super) const CHECKER_TOOLS: [&str; 4] = ["read", "grep", "glob", "bash"];
pub(super) const LABEL_PLAN_ID: &str = "airport.plan_id";
pub(super) const LABEL_PLAN_STEP: &str = "airport.plan_step";
pub(super) const LABEL_PLAN_LOOK: &str = "airport.plan_look";
pub(super) const LABEL_PLAN_ATTEMPT: &str = "airport.plan_attempt";

/// Identity of one checker try `(plan_id, step_id, look, attempt)`.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct CheckKey {
    pub plan_id: i64,
    pub step_id: String,
    pub look: i64,
    pub attempt: i64,
}

impl CheckKey {
    pub fn new(plan_id: i64, step_id: impl Into<String>, look: i64, attempt: i64) -> Self {
        Self {
            plan_id,
            step_id: step_id.into(),
            look,
            attempt,
        }
    }

    pub fn with_attempt(&self, attempt: i64) -> Self {
        Self {
            attempt,
            ..self.clone()
        }
    }

    pub fn waiter_key(&self) -> (i64, String, i64) {
        (self.plan_id, self.step_id.clone(), self.look)
    }

    pub fn run_dir(&self, server_home: &Path) -> PathBuf {
        server_home.join("plan-checks").join(format!(
            "p{}-{}-l{}-a{}",
            self.plan_id, self.step_id, self.look, self.attempt
        ))
    }

    pub fn patch_file(&self, server_home: &Path) -> PathBuf {
        server_home.join("plan-checks").join(format!(
            "p{}-{}-l{}.patch",
            self.plan_id, self.step_id, self.look
        ))
    }

    pub fn whole_patch_file(&self, server_home: &Path) -> PathBuf {
        server_home.join("plan-checks").join(format!(
            "p{}-{}-l{}-whole.patch",
            self.plan_id, self.step_id, self.look
        ))
    }
}

type WaiterKey = (i64, String, i64);
type WaiterTx = oneshot::Sender<Result<EndPlanStepResponse, StoreError>>;

pub struct PlanCheckCoordinator {
    pub(super) store: Arc<Store>,
    pub(super) events_tx: broadcast::Sender<ServerEvent>,
    pub(super) shutdown_tx: watch::Sender<bool>,
    pub(super) herdr: Arc<HerdrFeed>,
    pub(super) machine: Arc<MachineRuntime>,
    pub(super) timeout: Duration,
    pub(super) poll_interval: Duration,
    plan_locks: Mutex<HashMap<i64, Arc<AsyncMutex<()>>>>,
    waiters: Mutex<HashMap<WaiterKey, WaiterTx>>,
    pub(super) active_drivers: Mutex<HashSet<CheckKey>>,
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
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(DEFAULT_CHECK_TIMEOUT_MS);
        // Injectable poll interval exists for fast deterministic tests; production uses 200ms.
        let poll_ms = std::env::var("AIRPORT_CHECK_POLL_MS")
            .ok()
            .and_then(|s| s.parse::<u64>().ok())
            .filter(|&v| v > 0)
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

    pub(super) fn plan_lock(&self, plan_id: i64) -> Arc<AsyncMutex<()>> {
        let mut map = self.plan_locks.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(
            map.entry(plan_id)
                .or_insert_with(|| Arc::new(AsyncMutex::new(()))),
        )
    }

    /// Removes patch files and the in-memory lock entry once a plan reaches `Complete` or `Ended`.
    pub fn cleanup_closed_plan(&self, plan_id: i64) {
        self.plan_locks
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&plan_id);
        let dir = self.machine.server_home.join("plan-checks");
        let prefix = format!("p{plan_id}-");
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let p = entry.path();
                if let Some(name) = p.file_name().and_then(|n| n.to_str())
                    && name.starts_with(&prefix)
                    && name.ends_with(".patch")
                {
                    let _ = fs::remove_file(p);
                }
            }
        }
    }

    /// A plan may close while a patch is being written: that patch goes with the plan's others.
    pub(super) fn cleanup_if_closed(&self, plan_id: i64) {
        if let Ok(Some(rec)) = get_plan(&self.store, plan_id)
            && matches!(rec.plan.state, PlanState::Complete | PlanState::Ended)
        {
            self.cleanup_closed_plan(plan_id);
        }
    }

    pub(super) fn register_waiter(
        &self,
        key: &CheckKey,
    ) -> oneshot::Receiver<Result<EndPlanStepResponse, StoreError>> {
        let (tx, rx) = oneshot::channel();
        self.waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(key.waiter_key(), tx);
        rx
    }

    async fn await_waiter(
        &self,
        rx: oneshot::Receiver<Result<EndPlanStepResponse, StoreError>>,
    ) -> Result<EndPlanStepResponse, StoreError> {
        let mut shutdown_rx = self.shutdown_tx.subscribe();
        if *shutdown_rx.borrow() {
            return Err(StoreError::Internal(
                "server shutting down; check continues in background".into(),
            ));
        }
        tokio::select! {
            res = rx => match res {
                Ok(inner) => inner,
                Err(_) => Err(StoreError::Internal("check ended without a result".into())),
            },
            _ = shutdown_rx.changed() => Err(StoreError::Internal(
                "server shutting down; check continues in background".into(),
            )),
        }
    }

    pub(super) fn fail_waiter(&self, key: &CheckKey, err: StoreError) {
        if let Some(tx) = self
            .waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key.waiter_key())
        {
            let _ = tx.send(Err(err));
        }
    }

    /// Whether an `end` call still waits for this look's result.
    pub(super) fn has_waiter(&self, key: &CheckKey) -> bool {
        self.waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&key.waiter_key())
            .is_some_and(|tx| !tx.is_closed())
    }

    /// Hands `resp` to the waiting `end` call. `messaged` says it was stored as a message already,
    /// because nobody waited then; a call that went away since gets it as a message now.
    pub(super) fn hand_over(&self, key: &CheckKey, resp: EndPlanStepResponse, messaged: bool) {
        let waiter = self
            .waiters
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&key.waiter_key());
        if messaged {
            return;
        }
        let missed = match waiter {
            Some(tx) => tx.send(Ok(resp)).err().and_then(Result::ok),
            None => Some(resp),
        };
        if let Some(resp) = missed {
            let _ = update_flight_plan_with_delivery(
                &self.store,
                &self.events_tx,
                key.plan_id,
                |_| Ok(()),
                |p, _| {
                    let message = plan_check_delivery(&key.step_id, &resp);
                    Ok((Some(p.clone()), (), Some(message)))
                },
            );
        }
    }

    pub(crate) fn flight_worktree(&self, owner: &PlanOwner) -> Result<PathBuf, StoreError> {
        let (Some(tower_id), Some(flight_id)) =
            (owner.tower_id.as_deref(), owner.flight_id.as_deref())
        else {
            return Err(StoreError::Internal(
                "plan missing tower or flight scope".into(),
            ));
        };
        let flights = flights_store::list_flights(&self.store, tower_id)?;
        let flight = flights
            .into_iter()
            .find(|f| f.id == flight_id)
            .ok_or_else(|| {
                StoreError::NotFound(format!("flight {flight_id} not found in tower {tower_id}"))
            })?;
        Ok(PathBuf::from(flight.copy.path))
    }

    /// Captures the step's own diff (from `start_tree` to current tree, or from `base_ref` if no
    /// start tree was recorded) and, when `whole_change` is true, writes the whole-change patch
    /// against `base_ref` to `whole_patch_path`.
    pub(super) async fn capture_step_patch(
        &self,
        worktree: PathBuf,
        start_tree: Option<String>,
        base_ref: String,
        whole_change: bool,
        patch_path: PathBuf,
        whole_patch_path: PathBuf,
    ) -> Result<(PlanStepPatch, String, Option<String>, bool), StoreError> {
        let patch_file_str = patch_path.to_string_lossy().into_owned();
        let (captured, whole_file, fell_back) = tokio::task::spawn_blocking(move || {
            let (step_cap, fell_back) = match start_tree.as_deref() {
                Some(from_tree) => {
                    let end_tree = capture_tree(&worktree, &SystemRunner)?;
                    match diff_trees(&worktree, from_tree, &end_tree, &SystemRunner) {
                        Ok(cap) => (cap, false),
                        Err(_) => (capture_patch(&worktree, &base_ref, &SystemRunner)?, true),
                    }
                }
                None => (capture_patch(&worktree, &base_ref, &SystemRunner)?, false),
            };
            if let Some(parent) = patch_path.parent() {
                mkdir_0700(parent).map_err(|e| airport_machine::patch::PatchError {
                    message: format!("patch dir: {e}"),
                })?;
            }
            let step_str = String::from_utf8_lossy(&step_cap.patch);
            write_file_0600(&patch_path, &step_str).map_err(|e| {
                airport_machine::patch::PatchError {
                    message: format!("write patch: {e}"),
                }
            })?;
            let whole_file = if whole_change {
                let whole_cap = capture_patch(&worktree, &base_ref, &SystemRunner)?;
                let whole_str = String::from_utf8_lossy(&whole_cap.patch);
                write_file_0600(&whole_patch_path, &whole_str).map_err(|e| {
                    airport_machine::patch::PatchError {
                        message: format!("write whole patch: {e}"),
                    }
                })?;
                Some(whole_patch_path.to_string_lossy().into_owned())
            } else {
                None
            };
            Ok::<_, airport_machine::patch::PatchError>((step_cap, whole_file, fell_back))
        })
        .await
        .map_err(|e| StoreError::Internal(format!("patch capture join: {e}")))?
        .map_err(|e| StoreError::Internal(format!("patch capture: {e}")))?;

        let step_patch = PlanStepPatch {
            file: patch_file_str,
            patch_id: captured.patch_id.unwrap_or_default(),
            tree: Some(captured.tree.clone()),
            added: captured.added as i64,
            deleted: captured.deleted as i64,
        };
        Ok((step_patch, captured.tree, whole_file, fell_back))
    }

    /// Handles `POST /api/v1/plans/{plan_id}/steps/{step_id}/end`.
    pub async fn end_step(
        self: &Arc<Self>,
        plan_id: i64,
        step_id: String,
        result_text: String,
        item_answers: Vec<PlanItemAnswer>,
        authorize: impl Fn(&PlanOwner) -> Result<(), StoreError>,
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
        if step_meta.state == PlanStepState::Checking {
            return Err(StoreError::Conflict(
                "step check is already running; its result will arrive as a message".into(),
            ));
        }

        // Validate before touching git or writing any patch file.
        let preview = end_flight_step(
            &record.plan,
            &step_id,
            result_text.clone(),
            item_answers.clone(),
            now_ms(),
        )?;
        let whole_change = matches!(
            &preview,
            EndStepDecision::StartCheck { info, .. } if info.whole_change
        );

        let worktree = self.flight_worktree(&owner)?;
        let next_look = step_meta.looks.unwrap_or(0) + 1;
        let tmp_key = CheckKey::new(plan_id, &step_id, next_look, 1);
        let (captured_patch, captured_tree, _, fell_back_to_base) = self
            .capture_step_patch(
                worktree,
                step_meta.start_tree.clone(),
                record.plan.base.clone(),
                whole_change,
                tmp_key.patch_file(&self.machine.server_home),
                tmp_key.whole_patch_file(&self.machine.server_home),
            )
            .await?;

        let step_id_tx = step_id.clone();
        let (next_plan, (start_check, done_outcome, size_notice)) = update_flight_plan(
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
                        Ok((Some(p), (None, Some(EndStepOutcome::Completed), notice)))
                    }
                    EndStepDecision::HeldForController { plan: p, .. } => {
                        let (p, notice) =
                            record_step_patch(&p, &step_id_tx, captured_patch.clone())?;
                        Ok((
                            Some(p),
                            (None, Some(EndStepOutcome::HeldForController), notice),
                        ))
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
                                Some(CheckKey::new(plan_id, &step_id_tx, info.look, info.attempt)),
                                None,
                                notice,
                            ),
                        ))
                    }
                }
            },
        )
        .inspect_err(|_| self.cleanup_if_closed(plan_id))?;

        if let Some(notice) = size_notice.as_ref() {
            post_size_notice(&self.store, &self.events_tx, &owner, notice);
        }

        if let Some(key) = start_check {
            let rx = self.register_waiter(&key);
            drop(guard);
            self.take_up_check_with_fallback(key, true, fell_back_to_base);
            return self.await_waiter(rx).await;
        }

        let plan_closed = matches!(next_plan.state, PlanState::Complete | PlanState::Ended);
        drop(guard);
        if plan_closed {
            self.cleanup_closed_plan(plan_id);
        }
        let summary = fell_back_to_base.then(|| {
            "Note: step start tree was no longer available; measured change from plan base."
                .to_string()
        });
        Ok(build_end_response(
            next_plan,
            &step_id,
            done_outcome.expect("non-check decision always yields outcome"),
            summary,
            size_notice.as_ref(),
        ))
    }
}
