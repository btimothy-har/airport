use crate::contract::WaitOutcome;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

// ---------------------------------------------------------------------------
// Tickets & Labels
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TicketState {
    New,
    Ready,
    Claimed,
    Blocked,
    Done,
    Closed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CloseReason {
    Merged,
    Dropped,
    Completed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum LabelColour {
    Red,
    Green,
    Yellow,
    Blue,
    Magenta,
    Cyan,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketLabel {
    #[schema(
        min_length = 1,
        max_length = 24,
        pattern = "^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$"
    )]
    pub name: String,
    pub colour: LabelColour,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct LabelInUse {
    #[schema(
        min_length = 1,
        max_length = 24,
        pattern = "^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$"
    )]
    pub name: String,
    pub colour: LabelColour,
    pub open: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct LabelListResponse {
    pub labels: Vec<LabelInUse>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct UpdateLabelColourRequest {
    pub colour: LabelColour,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Ticket {
    pub id: i64,
    pub place_key: String,
    pub place_label: String,
    #[schema(min_length = 1, max_length = 120)]
    pub title: String,
    #[schema(min_length = 1, max_length = 8000)]
    pub body: String,
    pub state: TicketState,
    pub rank: Option<i64>,
    pub filed_by: String,
    pub holder: Option<String>,
    pub assigned_to: Option<String>,
    pub claimed_at: Option<i64>,
    pub branch: Option<String>,
    pub pull: Option<String>,
    pub closed_as: Option<CloseReason>,
    pub parent: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketUpdate {
    pub id: i64,
    pub ticket_id: i64,
    pub state: TicketState,
    pub author: String,
    #[schema(min_length = 1, max_length = 8000)]
    pub text: String,
    pub branch: Option<String>,
    pub pull: Option<String>,
    pub closed_as: Option<CloseReason>,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketRef {
    pub id: i64,
    pub state: TicketState,
    pub title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketWaitRef {
    pub id: i64,
    pub state: TicketState,
    pub title: String,
    pub closed_as: Option<CloseReason>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketUnderCount {
    pub all: i64,
    pub closed: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ListedTicket {
    pub ticket: Ticket,
    pub latest_update: TicketUpdate,
    pub under: Option<TicketUnderCount>,
    pub open_waits_for: Vec<i64>,
    pub labels: Vec<TicketLabel>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketListResponse {
    pub tickets: Vec<ListedTicket>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketView {
    pub ticket: Ticket,
    pub updates: Vec<TicketUpdate>,
    pub children: Vec<TicketRef>,
    pub parent_ref: Option<TicketRef>,
    pub waits_for: Vec<TicketWaitRef>,
    pub labels: Vec<TicketLabel>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketPlace {
    pub key: String,
    pub label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketPlaceListResponse {
    pub places: Vec<TicketPlace>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreateTicketRequest {
    /// Optional explicit ticket ID for the one-off importer so existing numbers survive.
    #[serde(default)]
    #[schema(minimum = 1)]
    pub id: Option<i64>,
    pub place_key: String,
    pub place_label: String,
    #[schema(min_length = 1, max_length = 120)]
    pub title: String,
    #[schema(min_length = 1, max_length = 8000)]
    pub body: String,
    #[serde(default)]
    pub parent: Option<i64>,
    #[serde(default)]
    pub waits_for: Option<Vec<i64>>,
    #[serde(default)]
    #[schema(max_items = 8)]
    pub labels: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PostTicketUpdateRequest {
    pub state: TicketState,
    #[schema(min_length = 1, max_length = 8000)]
    pub text: String,
    #[serde(default)]
    pub rank: Option<i64>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub pull: Option<String>,
    #[serde(default)]
    pub closed_as: Option<CloseReason>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PostTicketUpdateResponse {
    pub ticket: Ticket,
    pub update: TicketUpdate,
}

/// Second door for ticket structural metadata (labels, waits-for order, parent); posts no state-and-text update.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketMetadataUpdateRequest {
    #[serde(default)]
    pub parent: Option<i64>,
    #[serde(default)]
    pub clear_parent: Option<bool>,
    #[serde(default)]
    pub waits_for: Option<Vec<i64>>,
    #[serde(default)]
    #[schema(max_items = 8)]
    pub labels: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AssignTicketRequest {
    pub terminal_key: String,
    #[serde(default)]
    pub sent_back: Option<bool>,
    #[serde(default)]
    #[schema(max_length = 2000)]
    pub text: Option<String>,
    #[serde(default)]
    pub seen_holder: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AssignTicketResponse {
    pub recorded: bool,
    pub ticket: Ticket,
    pub delivery_id: Option<i64>,
    pub delivery_outcome: Option<WaitOutcome>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ReleaseAllTicketsRequest {
    pub holder: String,
    #[schema(min_length = 1, max_length = 8000)]
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ReleaseAllTicketsResponse {
    pub tickets: Vec<Ticket>,
}

// ---------------------------------------------------------------------------
// Message Board (agents talk; human reads only, 403 on write)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum BoardAuthorKind {
    Controller,
    Pilot,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct BoardPost {
    pub id: i64,
    pub topic_id: i64,
    pub author_kind: BoardAuthorKind,
    pub author: String,
    #[schema(min_length = 1, max_length = 8000)]
    pub text: String,
    pub mentions: Vec<String>,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct BoardTopicSummary {
    pub id: i64,
    pub tower_id: String,
    #[schema(min_length = 1, max_length = 120)]
    pub title: String,
    pub ticket_id: Option<i64>,
    pub post_count: i64,
    pub last_post_at: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct BoardTopicListResponse {
    pub topics: Vec<BoardTopicSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct BoardTopicView {
    pub id: i64,
    pub tower_id: String,
    #[schema(min_length = 1, max_length = 120)]
    pub title: String,
    pub ticket_id: Option<i64>,
    pub created_at: i64,
    pub posts: Vec<BoardPost>,
    pub subscribers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreateBoardTopicRequest {
    #[schema(min_length = 1, max_length = 120)]
    pub title: String,
    #[schema(min_length = 1, max_length = 8000)]
    pub text: String,
    #[serde(default)]
    pub ticket_id: Option<i64>,
    #[serde(default)]
    pub mentions: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PostBoardMessageRequest {
    #[schema(min_length = 1, max_length = 8000)]
    pub text: String,
    #[serde(default)]
    pub mentions: Option<Vec<String>>,
}

// ---------------------------------------------------------------------------
// Scratchpad (controller-only; max 50 unstruck entries per tower)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ScratchpadEntry {
    pub id: i64,
    pub tower_id: String,
    #[schema(min_length = 1, max_length = 1000)]
    pub text: String,
    pub at: i64,
    pub standing_rule: bool,
    pub struck_at: Option<i64>,
    #[schema(max_length = 200)]
    pub reason: Option<String>,
    #[schema(max_length = 3000)]
    pub evidence: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ScratchpadListResponse {
    pub entries: Vec<ScratchpadEntry>,
    pub more: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreateScratchpadEntryRequest {
    /// Optional explicit entry ID for the one-off importer so existing numbers survive.
    #[serde(default)]
    #[schema(minimum = 1)]
    pub id: Option<i64>,
    #[schema(min_length = 1, max_length = 1000)]
    pub text: String,
    pub standing_rule: bool,
    #[serde(default)]
    #[schema(min_length = 1, max_length = 3000)]
    pub evidence: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct StrikeScratchpadEntryRequest {
    #[schema(min_length = 1, max_length = 200)]
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TakeUpScratchpadRequest {
    pub from_tower_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TakeUpScratchpadResponse {
    pub moved: i64,
}

// ---------------------------------------------------------------------------
// Flights, Sessions, Controller State & Scrub Context
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum FlightEffort {
    Lo,
    Med,
    Hi,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum FlightCondition {
    Ended,
    Blocked,
    Error,
    Unplaced,
    Shared,
    Unregistered,
    Held,
    Idle,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlaceRef {
    pub key: String,
    pub label: String,
    pub main: String,
    #[serde(default)]
    pub folder: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkingCopyRecord {
    pub path: String,
    pub branch: String,
    pub base: String,
    #[serde(default)]
    pub custom: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct FlightRecord {
    #[schema(pattern = "^[a-z][a-z0-9-]{0,23}$")]
    pub id: String,
    pub title: String,
    pub charter: String,
    pub repo: PlaceRef,
    #[serde(default)]
    pub effort: Option<FlightEffort>,
    pub terminal: String,
    pub launched: i64,
    pub copy: WorkingCopyRecord,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct FlightListResponse {
    pub flights: Vec<FlightRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ControllerRecord {
    pub terminal: String,
    pub tab: String,
    pub since: i64,
    pub launched: i64,
    #[serde(default)]
    pub inbox_pane: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct UpdateTowerRequest {
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub space_folder: Option<String>,
    #[serde(default)]
    pub repo: Option<PlaceRef>,
    #[serde(default)]
    pub controller: Option<ControllerRecord>,
    #[serde(default)]
    pub reports_enabled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SessionRecord {
    pub key: String,
    pub terminal: String,
    pub worktree: Option<String>,
    pub omp_session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SessionListResponse {
    pub sessions: Vec<SessionRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct RegisterSessionRequest {
    pub key: String,
    pub terminal: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct UpdateSessionRequest {
    pub terminal: String,
    #[serde(default)]
    pub worktree: Option<String>,
    #[serde(default)]
    pub omp_session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ConditionEntry {
    pub flight_terminal: String,
    pub condition: FlightCondition,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ControllerState {
    pub tower_id: String,
    #[schema(minimum = 0, maximum = 86400)]
    pub watch_seconds: i64,
    pub log_cursor: i64,
    pub conditions: Vec<ConditionEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct UpdateControllerStateRequest {
    #[serde(default)]
    #[schema(minimum = 0, maximum = 86400)]
    pub watch_seconds: Option<i64>,
    #[serde(default)]
    pub start_news: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ControllerNewsResponse {
    pub updates: Vec<TicketUpdate>,
    pub cursor: i64,
    pub conditions: Vec<ConditionEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MarkControllerReadRequest {
    pub cursor: i64,
    #[serde(default)]
    pub conditions: Vec<ConditionEntry>,
    #[serde(default)]
    pub cleared_conditions: Vec<ConditionEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TakeUpControllerRequest {
    pub from_tower_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ScrubContextResponse {
    pub reports_enabled: bool,
    pub place_paths: Vec<String>,
    pub worktrees: Vec<String>,
    pub flight_titles: Vec<String>,
    pub ticket_titles: Vec<String>,
}

// ---------------------------------------------------------------------------
// Flight Plans
// ---------------------------------------------------------------------------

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

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlanFinding {
    pub priority: PlanPriority,
    #[schema(max_length = 4000)]
    pub title: String,
    #[schema(max_length = 4000)]
    pub evidence: String,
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
    #[schema(max_length = 4000)]
    pub explanation: Option<String>,
    pub findings: Vec<PlanFinding>,
    pub corrections: Vec<PlanText>,
    #[serde(default)]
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
    pub spec: Option<String>,
    pub base_commit_at_start: Option<String>,
    #[schema(max_length = 4000)]
    pub result: Option<String>,
    #[schema(max_length = 4000)]
    pub dropped: Option<String>,
    pub fails: i64,
    pub holds_at: i64,
    pub started: Option<i64>,
    pub finished: Option<i64>,
    pub checks: Vec<PlanCheck>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlanLogEntry {
    pub seq: i64,
    pub at: i64,
    pub who: PlanActor,
    pub what: String,
    pub step: Option<String>,
    #[schema(max_length = 4000)]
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
        spec: Option<String>,
        #[serde(default)]
        base_commit: Option<String>,
    },
    End {
        id: String,
        #[schema(max_length = 4000)]
        result: String,
        #[serde(default)]
        commits: Vec<String>,
    },
    Add {
        step: NewPlanStep,
        #[serde(default)]
        after: Option<String>,
        #[schema(min_length = 1, max_length = 4000)]
        reason: String,
    },
    Move {
        id: String,
        #[serde(default)]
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
    Verdict {
        id: String,
        n: i64,
        verdict: PlanVerdict,
        #[schema(max_length = 4000)]
        explanation: String,
        #[serde(default)]
        findings: Vec<PlanFinding>,
        #[serde(default)]
        corrections: Vec<PlanText>,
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

// ---------------------------------------------------------------------------
// MVP SSE Event Payloads
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketUpdatedEventData {
    pub ticket_id: i64,
    pub state: TicketState,
    pub update_id: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketMetadataUpdatedEventData {
    pub ticket_id: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketAssignedEventData {
    pub ticket_id: i64,
    pub assigned_to: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct BoardTopicEventData {
    pub topic_id: i64,
    pub tower_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct BoardPostEventData {
    pub topic_id: i64,
    pub post: BoardPost,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ScratchpadEventData {
    pub tower_id: String,
    pub entry_id: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct FlightEventData {
    pub tower_id: String,
    pub flight_id: String,
    pub removed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlanEventData {
    pub plan_id: i64,
    pub omp_session_id: String,
    pub state: PlanState,
    pub holds: i64,
}
