//! Server-internal seams for program-run flight plan checks.

use crate::plans::contract::{Plan, PlanHoldReason, PlanItem, PlanStep, PlanStepKind};
use crate::store::StoreError;
use serde_json::Value;

pub use crate::plans::checks::{
    apply_check_failure, apply_check_report, check_start_info, record_check_started,
};
pub use crate::plans::items::record_step_patch;

/// Check instructions and `--output-schema` JSON for a single checker run.
#[derive(Debug, Clone)]
pub struct StepCheckSpec {
    pub instructions: String,
    pub output_schema: Value,
    pub whole_change: bool,
}

/// The changes a check reads, as patch files, and the commit the whole change applies to.
#[derive(Debug, Clone)]
pub struct CheckPatches {
    pub step_file: String,
    pub whole_file: String,
    pub base_commit: String,
    /// The step's start was no longer known, so its own change is measured from the plan's base.
    pub step_from_base: bool,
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
        patches: &CheckPatches,
    ) -> Result<StepCheckSpec, StoreError>;
}

/// Why a checker run failed or was discarded before producing a usable report.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CheckFailureKind {
    Crashed,
    TimedOut,
    StartFailed,
    BadReport,
    PatchChanged,
    CompareFailed,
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
