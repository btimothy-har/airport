use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PlanStepKind {
    Research,
    Design,
    Spec,
    Build,
    Review,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PlanStepState {
    Planned,
    Open,
    Checking,
    Completed,
    Dropped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PlanState {
    Active,
    Held,
    Complete,
    Ended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PlanHoldReason {
    Failed,
    Drop,
    Criteria,
    Objective,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PlanActor {
    Pilot,
    Checker,
    Controller,
    Person,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub enum PlanPriority {
    P0,
    P1,
    P2,
    P3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PlanVerdict {
    Pass,
    Fail,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PlanAnswerAction {
    Continue,
    Approve,
    Refuse,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PlanFindingDisposition {
    Fixed,
    Declined,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PlanFindingAnswer {
    pub disposition: PlanFindingDisposition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(max_length = 4000)]
    pub reason: Option<String>,
}

/// Verdict finding (`core/store/plans.ts`: checker verdicts are never refused for text length).
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlanFinding {
    pub priority: PlanPriority,
    pub title: String,
    pub evidence: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<PlanFindingAnswer>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlanCommandResult {
    #[schema(max_length = 4000)]
    pub command: String,
    pub exit_code: i32,
}

/// A single text item inside a flight plan, bounded by `MAX_TEXT = 4000` (`core/store/plans.ts`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(transparent)]
pub struct PlanText(pub String);

impl utoipa::PartialSchema for PlanText {
    fn schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
        utoipa::openapi::ObjectBuilder::new()
            .schema_type(utoipa::openapi::schema::Type::String)
            .max_length(Some(4000))
            .build()
            .into()
    }
}

impl utoipa::ToSchema for PlanText {}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlanCheck {
    pub n: i64,
    pub started: i64,
    pub commits: Vec<String>,
    pub verdict: Option<PlanVerdict>,
    pub at: Option<i64>,
    pub explanation: Option<String>,
    pub findings: Vec<PlanFinding>,
    pub corrections: Vec<String>,
    pub commands: Vec<PlanCommandResult>,
    pub checker: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlanStep {
    #[schema(pattern = "^[a-z0-9][a-z0-9-]*$")]
    pub id: String,
    pub kind: PlanStepKind,
    pub state: PlanStepState,
    #[schema(min_length = 1, max_length = 4000)]
    pub goal: String,
    pub criteria: Vec<PlanText>,
    #[schema(max_length = 4000)]
    pub spec: Option<String>,
    #[schema(max_length = 4000)]
    pub base_commit_at_start: Option<String>,
    pub result: Option<String>,
    #[schema(max_length = 4000)]
    pub dropped: Option<String>,
    pub fails: i64,
    pub holds_at: i64,
    pub started: Option<i64>,
    pub finished: Option<i64>,
    pub checks: Vec<PlanCheck>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PlanLogWhat {
    Filed,
    Started,
    Checking,
    Passed,
    Failed,
    Held,
    Continued,
    Asked,
    Approved,
    Refused,
    Added,
    Moved,
    Dropped,
    Changed,
    Completed,
    Stopped,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlanLogEntry {
    pub seq: i64,
    pub at: i64,
    pub who: PlanActor,
    pub what: PlanLogWhat,
    pub step: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlanHold {
    pub reason: PlanHoldReason,
    pub step: Option<String>,
    #[schema(max_length = 4000)]
    pub text: String,
    pub value: Option<Vec<PlanText>>,
    pub since: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlanEnded {
    pub by: PlanActor,
    #[schema(max_length = 4000)]
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Plan {
    pub id: i64,
    pub omp_session_id: String,
    pub state: PlanState,
    pub base: String,
    pub filed: i64,
    pub closed: Option<i64>,
    pub ended: Option<PlanEnded>,
    pub hold: Option<PlanHold>,
    pub holds: i64,
    pub objectives: Vec<PlanText>,
    pub tickets: Vec<i64>,
    pub steps: Vec<PlanStep>,
    pub log: Vec<PlanLogEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct NewPlanStep {
    #[schema(pattern = "^[a-z0-9][a-z0-9-]*$")]
    pub id: String,
    pub kind: PlanStepKind,
    #[schema(min_length = 1, max_length = 4000)]
    pub goal: String,
    pub criteria: Vec<PlanText>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreatePlanRequest {
    #[serde(default)]
    #[schema(minimum = 1)]
    pub id: Option<i64>,
    pub omp_session_id: String,
    #[schema(max_length = 4000)]
    pub base: String,
    #[schema(min_items = 1)]
    pub objectives: Vec<PlanText>,
    #[serde(default)]
    pub tickets: Vec<i64>,
    #[schema(min_items = 2)]
    pub steps: Vec<NewPlanStep>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PlanAct {
    Start {
        id: String,
        #[serde(default)]
        #[schema(max_length = 4000)]
        spec: Option<String>,
        #[serde(default)]
        #[schema(max_length = 4000)]
        base_commit: Option<String>,
    },
    End {
        id: String,
        #[schema(max_length = 4000)]
        result: String,
        #[serde(default)]
        commits: Vec<PlanText>,
        #[serde(default)]
        answers: Vec<PlanFindingAnswer>,
    },
    Add {
        step: NewPlanStep,
        #[serde(default)]
        #[schema(max_length = 4000)]
        after: Option<String>,
        #[schema(min_length = 1, max_length = 4000)]
        reason: String,
    },
    Move {
        id: String,
        #[serde(default)]
        #[schema(max_length = 4000)]
        after: Option<String>,
        #[schema(min_length = 1, max_length = 4000)]
        reason: String,
    },
    Drop {
        id: String,
        #[schema(min_length = 1, max_length = 4000)]
        reason: String,
    },
    Criteria {
        id: String,
        criteria: Vec<PlanText>,
        #[schema(min_length = 1, max_length = 4000)]
        reason: String,
    },
    Objective {
        #[schema(min_items = 1)]
        objectives: Vec<PlanText>,
        #[schema(min_length = 1, max_length = 4000)]
        reason: String,
    },
    /// Checker verdict (`core/store/plans.ts`: verdicts are never refused for text length).
    Verdict {
        id: String,
        n: i64,
        verdict: PlanVerdict,
        explanation: String,
        #[serde(default)]
        findings: Vec<PlanFinding>,
        #[serde(default)]
        corrections: Vec<String>,
        #[serde(default)]
        commands: Vec<PlanCommandResult>,
        checker: String,
    },
    Answer {
        action: PlanAnswerAction,
        #[schema(max_length = 4000)]
        words: String,
        holds: i64,
    },
    Stop {
        #[schema(min_length = 1, max_length = 4000)]
        reason: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlanActRequest {
    pub by: PlanActor,
    pub act: PlanAct,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlanEventData {
    pub plan_id: i64,
    pub omp_session_id: String,
    pub state: PlanState,
    pub holds: i64,
}
