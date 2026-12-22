use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlanStepKind {
    Research,
    Design,
    Spec,
    Build,
    Review,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlanStepState {
    Planned,
    Open,
    Held,
    Checking,
    Completed,
    Dropped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlanState {
    Active,
    Held,
    Complete,
    Ended,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlanHoldReason {
    Declined,
    BlockingStanding,
    CheckerFailed,
    Failed,
    Drop,
    Criteria,
    Objective,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlanActor {
    Pilot,
    Checker,
    Controller,
    Person,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub enum PlanPriority {
    P0,
    P1,
    P2,
    P3,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlanVerdict {
    Pass,
    Fail,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlanAnswerAction {
    Continue,
    Approve,
    Refuse,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlanFindingDisposition {
    Fixed,
    Declined,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanFindingAnswer {
    pub disposition: PlanFindingDisposition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
    pub reason: Option<String>,
}

/// Verdict finding (`core/store/plans.ts`: checker verdicts are never refused for text length).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanFinding {
    pub priority: PlanPriority,
    pub title: String,
    pub evidence: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub answer: Option<PlanFindingAnswer>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanCommandResult {
    #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
    pub command: String,
    pub exit_code: i32,
}

/// A single text item inside a flight plan, bounded by `MAX_TEXT = 4000` (`core/store/plans.ts`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(transparent)]
pub struct PlanText(pub String);

#[cfg(feature = "openapi")]
impl utoipa::PartialSchema for PlanText {
    fn schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
        utoipa::openapi::ObjectBuilder::new()
            .schema_type(utoipa::openapi::schema::Type::String)
            .max_length(Some(4000))
            .build()
            .into()
    }
}

#[cfg(feature = "openapi")]
impl utoipa::ToSchema for PlanText {}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanStep {
    #[cfg_attr(feature = "openapi", schema(pattern = "^[a-z0-9][a-z0-9-]*$"))]
    pub id: String,
    pub kind: PlanStepKind,
    pub state: PlanStepState,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 4000))]
    pub goal: String,
    pub criteria: Vec<PlanText>,
    #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
    pub spec: Option<String>,
    #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
    pub base_commit_at_start: Option<String>,
    pub result: Option<String>,
    #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
    pub dropped: Option<String>,
    pub fails: i64,
    pub holds_at: i64,
    pub started: Option<i64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub items: Vec<PlanItem>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check_state: Option<PlanStepCheckState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patch: Option<PlanStepPatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_tree: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub estimate_lines: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub looks: Option<i64>,
    pub finished: Option<i64>,
    pub checks: Vec<PlanCheck>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanLogEntry {
    pub seq: i64,
    pub at: i64,
    pub who: PlanActor,
    pub what: PlanLogWhat,
    pub step: Option<String>,
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanHold {
    pub reason: PlanHoldReason,
    pub step: Option<String>,
    #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
    pub text: String,
    pub value: Option<Vec<PlanText>>,
    pub since: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanEnded {
    pub by: PlanActor,
    #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct Plan {
    pub id: i64,
    pub omp_session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flight_id: Option<String>,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct NewPlanStep {
    #[cfg_attr(feature = "openapi", schema(pattern = "^[a-z0-9][a-z0-9-]*$"))]
    pub id: String,
    pub kind: PlanStepKind,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 4000))]
    pub goal: String,
    pub criteria: Vec<PlanText>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PlanAct {
    Start {
        id: String,
        #[serde(default)]
        #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
        spec: Option<String>,
        #[serde(default)]
        #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
        base_commit: Option<String>,
    },
    End {
        id: String,
        #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
        result: String,
        #[serde(default)]
        commits: Vec<PlanText>,
        #[serde(default)]
        answers: Vec<PlanFindingAnswer>,
    },
    Add {
        step: NewPlanStep,
        #[serde(default)]
        #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
        after: Option<String>,
        #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 4000))]
        reason: String,
    },
    Move {
        id: String,
        #[serde(default)]
        #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
        after: Option<String>,
        #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 4000))]
        reason: String,
    },
    Drop {
        id: String,
        #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 4000))]
        reason: String,
    },
    Criteria {
        id: String,
        criteria: Vec<PlanText>,
        #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 4000))]
        reason: String,
    },
    Objective {
        #[cfg_attr(feature = "openapi", schema(min_items = 1))]
        objectives: Vec<PlanText>,
        #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 4000))]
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
        #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
        words: String,
        holds: i64,
    },
    Stop {
        #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 4000))]
        reason: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanActRequest {
    pub by: PlanActor,
    pub act: PlanAct,
}

// --- Additive program-run flight plan check wire types ---

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlanItemKind {
    Blocking,
    Suggestion,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlanItemState {
    Open,
    Fixed,
    Declined,
    Accepted,
    Resolved,
    StillStanding,
    Actioned,
    Ignored,
    Duplicate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlanItemEvent {
    Raised,
    Fixed,
    Declined,
    Accepted,
    Reopened,
    Resolved,
    StillStanding,
    Actioned,
    Ignored,
    Duplicate,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanItemHistoryEntry {
    pub at: i64,
    pub by: PlanActor,
    pub event: PlanItemEvent,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub look: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanItem {
    pub id: String,
    pub kind: PlanItemKind,
    pub title: String,
    pub evidence: String,
    pub state: PlanItemState,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub history: Vec<PlanItemHistoryEntry>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duplicate_of: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum PlanItemDisposition {
    Fixed,
    Declined,
    Actioned,
    Ignored,
    Duplicate,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanItemAnswer {
    pub id: String,
    pub disposition: PlanItemDisposition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duplicate_of: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanStepCheckState {
    pub look: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result_file: Option<String>,
    pub attempt: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub patch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree: Option<String>,
    pub whole_change: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failure_notes: Vec<String>,
    pub started_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanStepPatch {
    pub patch_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tree: Option<String>,
    pub added: i64,
    pub deleted: i64,
    pub file: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CheckerFirstLookItem {
    pub kind: PlanItemKind,
    pub title: String,
    pub evidence: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CheckerFirstLookReport {
    pub summary: String,
    #[serde(default)]
    pub items: Vec<CheckerFirstLookItem>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub estimates: std::collections::BTreeMap<String, i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum CheckerItemStatus {
    Resolved,
    StillStanding,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CheckerLaterStatus {
    pub id: String,
    pub status: CheckerItemStatus,
    pub evidence: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CheckerNewBlocking {
    pub title: String,
    pub evidence: String,
    pub declared_new: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CheckerLaterLookReport {
    pub summary: String,
    #[serde(default)]
    pub statuses: Vec<CheckerLaterStatus>,
    #[serde(default)]
    pub new_blocking: Vec<CheckerNewBlocking>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(tag = "look_kind", rename_all = "snake_case")]
pub enum CheckerReport {
    FirstLook(CheckerFirstLookReport),
    LaterLook(CheckerLaterLookReport),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct StartPlanStepRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
    pub spec: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct StartPlanStepResponse {
    pub plan: Plan,
    pub prompt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct EndPlanStepRequest {
    #[cfg_attr(feature = "openapi", schema(max_length = 4000))]
    pub result: String,
    #[serde(default)]
    pub item_answers: Vec<PlanItemAnswer>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum EndStepOutcome {
    Completed,
    AwaitPilotAnswers,
    HeldForPilot,
    HeldForController,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanBlockingItemView {
    pub id: String,
    pub title: String,
    pub evidence: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlanSuggestionItemView {
    pub id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct EndPlanStepResponse {
    pub plan: Plan,
    pub outcome: EndStepOutcome,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocking: Vec<PlanBlockingItemView>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub suggestions: Vec<PlanSuggestionItemView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_notice: Option<String>,
}
