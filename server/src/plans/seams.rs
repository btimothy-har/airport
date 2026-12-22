//! Server-internal Rust seams for program-run flight plan checks.
//!
//! Each type and function below names which part produces it and which consumes it so
//! dependent flights (step types, pilot side, controller side, and Part 4 wiring) can
//! build against `feat/plan-checks` without renegotiating signatures.

use crate::plans::contract::{
    CheckerReport, Plan, PlanHoldReason, PlanItem, PlanStep, PlanStepKind, PlanStepPatch,
};
use crate::store::StoreError;
use serde_json::Value;

/// Check instructions and `--output-schema` JSON for a single checker run.
///
/// Produced by: step-types flight (`StepTypeProvider::check_spec`).
/// Consumed by: Part 4 (`server/src/machine/`) when launching the checker terminal.
#[derive(Debug, Clone)]
pub struct StepCheckSpec {
    pub instructions: String,
    pub output_schema: Value,
    pub whole_change: bool,
}

/// Server-owned step-type definitions (start prompts and check instructions/schemas).
///
/// Produced by: step-types flight (`server/src/plans/step_types.rs`).
/// Consumed by: Part 4 (`server/src/plans/routes.rs` on `start`, `server/src/machine/` on check launch).
pub trait StepTypeProvider: Send + Sync {
    /// Returns the start prompt injected into the pilot session when `step` opens.
    fn start_prompt(&self, plan: &Plan, step: &PlanStep) -> Result<String, StoreError>;

    /// Returns the checker instructions and `--output-schema` JSON for `look` (1 = first look, 2+ = later look).
    fn check_spec(
        &self,
        plan: &Plan,
        step: &PlanStep,
        look: i64,
        whole_change: bool,
    ) -> Result<StepCheckSpec, StoreError>;
}

/// Why a checker run failed or was discarded before producing a usable report.
///
/// Produced by: Part 4 (`server/src/machine/`) when collecting a finished checker terminal.
/// Consumed by: Part 3 (`apply_check_failure`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckFailureKind {
    Crashed,
    BadReport,
    PatchChanged,
}

/// Next step for the server after applying a collected checker report or check failure.
///
/// Produced by: Part 3 (`apply_check_report`, `apply_check_failure`).
/// Consumed by: Part 4 (`server/src/machine/` and `server/src/plans/routes.rs`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckNextAction {
    /// Step completed (0 blocking, 0 suggestions on look 1; or all blocking resolved and no open suggestions on look 2+).
    Completed,
    /// Check left only open suggestions (1..=5); step is `Open` and plan stays `Active` until pilot answers them.
    AwaitPilotAnswers,
    /// Look 1 or 2 left blocking items; step is `Held` for the pilot and plan stays `Active`.
    HoldForPilot,
    /// Look 3+ left blocking items or a second check failure/patch mismatch occurred; plan is `Held` for the controller.
    HoldForController { reason: PlanHoldReason },
    /// First crash, bad report, or patch mismatch: discard result and launch one replacement check (`attempt == 2`).
    RetryCheck { attempt: i64 },
}

/// Updated plan plus the action Part 4 must take after a check finishes or fails.
///
/// Produced by: Part 3 (`apply_check_report`, `apply_check_failure`).
/// Consumed by: Part 4 (`server/src/machine/`).
#[derive(Debug, Clone)]
pub struct CheckOutcome {
    pub plan: Plan,
    pub next_action: CheckNextAction,
}

/// Everything the machine area needs from the rules to build a checker brief and launch Herdr `terminal.run`.
///
/// Produced by: Part 3 (`check_start_info`, `end_flight_step`, `answer_flight_hold`).
/// Consumed by: Part 4 (`server/src/machine/`).
#[derive(Debug, Clone)]
pub struct CheckStartInfo {
    pub plan_id: i64,
    pub step_id: String,
    pub kind: PlanStepKind,
    pub look: i64,
    pub attempt: i64,
    pub whole_change: bool,
    pub base: String,
    pub criteria: Vec<String>,
    pub existing_items: Vec<PlanItem>,
    pub spec: Option<String>,
}

/// Advisory notice emitted when a build step's patch exceeds 1.5x its design estimate (floor 200 lines).
///
/// Produced by: Part 3 (`record_step_patch`).
/// Consumed by: Part 4 (`server/src/plans/routes.rs` / controller notification); never blocks the plan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SizeNotice {
    pub step_id: String,
    pub estimate_lines: i64,
    pub actual_lines: i64,
}

/// Result of calling `end_flight_step` on a flight-keyed plan.
///
/// Produced by: Part 3 (`server/src/plans/rules`).
/// Consumed by: Part 4 (`POST /api/v1/plans/{plan_id}/steps/{step_id}/end`).
#[derive(Debug, Clone)]
pub enum EndStepDecision {
    Completed { plan: Plan },
    StartCheck { plan: Plan, info: CheckStartInfo },
    HeldForController { plan: Plan, reason: PlanHoldReason },
}

/// Result of calling `answer_flight_hold` when the controller or person answers a hold.
///
/// Produced by: Part 3 (`server/src/plans/rules`).
/// Consumed by: Part 4 (`POST /api/v1/machine/towers/{tower_id}/flights/{flight_id}/plan-answer`).
#[derive(Debug, Clone)]
pub enum HoldAnswerDecision {
    Completed { plan: Plan },
    StartCheck { plan: Plan, info: CheckStartInfo },
    ReturnToPilot { plan: Plan },
    Active { plan: Plan },
}

/// Applies a collected first-look or later-look checker report to a checking step.
///
/// Produced by: Part 3 (`server/src/plans/items.rs`).
/// Consumed by: Part 4 (`server/src/machine/`) after reading the checker's JSON result file.
pub fn apply_check_report(
    _plan: &Plan,
    _step_id: &str,
    _report: CheckerReport,
    _at: i64,
) -> Result<CheckOutcome, StoreError> {
    Err(StoreError::Internal(
        "apply_check_report not yet implemented".into(),
    ))
}

/// Applies a failed or discarded checker run (crash, bad JSON, or patch changed during check).
///
/// Retries once (`attempt` 1 -> 2), then holds the plan for the controller (`checker_failed`).
/// Produced by: Part 3 (`server/src/plans/items.rs`).
/// Consumed by: Part 4 (`server/src/machine/`).
pub fn apply_check_failure(
    _plan: &Plan,
    _step_id: &str,
    _kind: CheckFailureKind,
    _detail: String,
    _at: i64,
) -> Result<CheckOutcome, StoreError> {
    Err(StoreError::Internal(
        "apply_check_failure not yet implemented".into(),
    ))
}

/// Extracts the check-start context for a checking step so the machine area can launch Herdr `terminal.run`.
///
/// Produced by: Part 3 (`server/src/plans/items.rs`).
/// Consumed by: Part 4 (`server/src/machine/`).
pub fn check_start_info(_plan: &Plan, _step_id: &str) -> Result<CheckStartInfo, StoreError> {
    Err(StoreError::Internal(
        "check_start_info not yet implemented".into(),
    ))
}

/// Records the live Herdr terminal id, result-file path, and pre-check `patch_id` on a checking step.
///
/// Produced by: Part 3 (`server/src/plans/items.rs`).
/// Consumed by: Part 4 (`server/src/machine/`) right after `terminal.run` succeeds.
pub fn record_check_started(
    _plan: &Plan,
    _step_id: &str,
    _terminal: String,
    _result_file: String,
    _patch_id: String,
    _at: i64,
) -> Result<Plan, StoreError> {
    Err(StoreError::Internal(
        "record_check_started not yet implemented".into(),
    ))
}

/// Records a step's closing patch metadata and returns a `SizeNotice` if changed lines exceed 1.5x estimate (min 200).
///
/// Produced by: Part 3 (`server/src/plans/items.rs`).
/// Consumed by: Part 4 (`server/src/plans/routes.rs` / `server/src/machine/`) when a step closes.
pub fn record_step_patch(
    _plan: &Plan,
    _step_id: &str,
    _patch: PlanStepPatch,
) -> Result<(Plan, Option<SizeNotice>), StoreError> {
    Err(StoreError::Internal(
        "record_step_patch not yet implemented".into(),
    ))
}
