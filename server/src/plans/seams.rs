//! Server-internal seams for program-run flight plan checks.

use crate::plans::contract::{
    CheckerReport, Plan, PlanHoldReason, PlanItem, PlanStep, PlanStepKind, PlanStepPatch,
};
use crate::store::StoreError;
use serde_json::Value;

/// Check instructions and `--output-schema` JSON for a single checker run.
#[derive(Debug, Clone)]
pub struct StepCheckSpec {
    pub instructions: String,
    pub output_schema: Value,
    pub whole_change: bool,
}

/// Server-owned step-type definitions providing start prompts and check instructions/schemas.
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
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckFailureKind {
    Crashed,
    BadReport,
    PatchChanged,
}

/// Next action the server must take after applying a collected checker report or check failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckNextAction {
    /// Step completed with no open items remaining.
    Completed,
    /// Check left only open suggestions (1..=5); step stays `Open` and plan stays `Active` until pilot answers them.
    AwaitPilotAnswers,
    /// Look 1 or 2 left blocking items; step is `Held` for the pilot while plan stays `Active`.
    HoldForPilot,
    /// Look 3+ left blocking items or a second check failure/patch mismatch occurred; plan is `Held` for the controller.
    HoldForController { reason: PlanHoldReason },
    /// First crash, bad report, or patch mismatch: discard result and launch one replacement check (`attempt == 2`).
    RetryCheck { attempt: i64 },
}

/// Updated plan plus the action to take after a check finishes or fails.
#[derive(Debug, Clone)]
pub struct CheckOutcome {
    pub plan: Plan,
    pub next_action: CheckNextAction,
}

/// Context needed by the machine area to build a checker brief and launch a checker terminal.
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
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SizeNotice {
    pub step_id: String,
    pub estimate_lines: i64,
    pub actual_lines: i64,
}

/// Result of ending a step on a flight-keyed plan.
#[derive(Debug, Clone)]
pub enum EndStepDecision {
    Completed { plan: Plan },
    StartCheck { plan: Plan, info: CheckStartInfo },
    HeldForController { plan: Plan, reason: PlanHoldReason },
}

/// Result of answering a controller or person hold on a flight-keyed plan.
#[derive(Debug, Clone)]
pub enum HoldAnswerDecision {
    Completed { plan: Plan },
    StartCheck { plan: Plan, info: CheckStartInfo },
    ReturnToPilot { plan: Plan },
    Active { plan: Plan },
}

/// Applies a collected first-look or later-look checker report to a checking step.
pub fn apply_check_report(
    plan: &Plan,
    step_id: &str,
    report: CheckerReport,
    at: i64,
) -> Result<CheckOutcome, StoreError> {
    crate::plans::checks::apply_check_report(plan, step_id, report, at)
}

/// Applies a failed or discarded checker run (crash, bad JSON, or patch changed during check).
///
/// Retries once (`attempt` 1 -> 2), then holds the plan for the controller (`checker_failed`).
pub fn apply_check_failure(
    plan: &Plan,
    step_id: &str,
    kind: CheckFailureKind,
    detail: String,
    at: i64,
) -> Result<CheckOutcome, StoreError> {
    crate::plans::checks::apply_check_failure(plan, step_id, kind, detail, at)
}

/// Extracts the check-start context for a checking step so the machine area can launch a checker terminal.
pub fn check_start_info(plan: &Plan, step_id: &str) -> Result<CheckStartInfo, StoreError> {
    crate::plans::checks::check_start_info(plan, step_id)
}

/// Records the live terminal id, result-file path, and pre-check `patch_id` on a checking step.
pub fn record_check_started(
    plan: &Plan,
    step_id: &str,
    terminal: String,
    result_file: String,
    patch_id: String,
    at: i64,
) -> Result<Plan, StoreError> {
    crate::plans::checks::record_check_started(plan, step_id, terminal, result_file, patch_id, at)
}
/// Records a step's closing patch metadata and returns a `SizeNotice` if changed lines exceed 1.5x estimate (min 200).
pub fn record_step_patch(
    plan: &Plan,
    step_id: &str,
    patch: PlanStepPatch,
) -> Result<(Plan, Option<SizeNotice>), StoreError> {
    crate::plans::items::record_step_patch(plan, step_id, patch)
}
