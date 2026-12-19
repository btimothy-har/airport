use crate::deliveries::WaitOutcome;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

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

/// Explicit lifecycle event kind recorded on each `ticket_updates` row:
/// `filed` (initial creation), `note` (same-state text update), `promote` (`new -> ready`),
/// `rerank` (`ready -> ready` with explicit `rank`), `claim` (claiming or unblocking own ticket),
/// `takeover` (different session claiming a held ticket), `block` (`-> blocked`), `done` (`-> done`),
/// `release` (holder letting go `-> ready`), `release_session_end` / `release_workspace_gone`
/// (automatic `release-all` when a session ends or an earlier tower's workspace is gone),
/// `return` (`done -> ready`), and `close` (`-> closed`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TicketUpdateKind {
    Filed,
    Note,
    Promote,
    Rerank,
    Claim,
    Takeover,
    Block,
    Done,
    Release,
    ReleaseSessionEnd,
    ReleaseWorkspaceGone,
    Return,
    Close,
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

/// A ticket label name: 1 to 24 ASCII letters/digits joined by single hyphens.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(transparent)]
pub struct LabelName(pub String);

impl utoipa::PartialSchema for LabelName {
    fn schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
        utoipa::openapi::ObjectBuilder::new()
            .schema_type(utoipa::openapi::schema::Type::String)
            .min_length(Some(1))
            .max_length(Some(24))
            .pattern(Some("^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$"))
            .build()
            .into()
    }
}

impl utoipa::ToSchema for LabelName {}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketLabel {
    pub name: LabelName,
    pub colour: LabelColour,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct LabelInUse {
    pub name: LabelName,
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
    #[schema(min_length = 1, max_length = 120, pattern = "^[^\\r\\n]+$")]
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
    #[schema(max_length = 300)]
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
    pub kind: TicketUpdateKind,
    pub author: String,
    #[schema(max_length = 8000)]
    pub text: String,
    pub branch: Option<String>,
    #[schema(max_length = 300)]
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
    pub latest_update: Option<TicketUpdate>,
    pub done_by: Option<String>,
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
    #[schema(min_length = 1, max_length = 120, pattern = "^[^\\r\\n]+$")]
    pub title: String,
    #[schema(min_length = 1, max_length = 8000)]
    pub body: String,
    #[serde(default)]
    pub parent: Option<i64>,
    #[serde(default)]
    pub waits_for: Option<Vec<i64>>,
    #[serde(default)]
    #[schema(max_items = 8)]
    pub labels: Option<Vec<LabelName>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PostTicketUpdateRequest {
    pub state: TicketState,
    #[schema(max_length = 8000)]
    pub text: String,
    #[serde(default)]
    pub rank: Option<i64>,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    #[schema(max_length = 300)]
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
/// `parent` and `clear_parent` are mutually exclusive (sending both returns 400).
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
    pub labels: Option<Vec<LabelName>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AssignTicketRequest {
    pub terminal_key: String,
    #[serde(default)]
    #[schema(max_length = 2000)]
    pub text: Option<String>,
    #[serde(default)]
    pub seen_holder: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AssignTicketResponse {
    pub recorded: bool,
    pub sent_back: bool,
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

/// ID-only notification emitted when a ticket is created; carries no agent-written title or body.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TicketCreatedEventData {
    pub ticket_id: i64,
    pub state: TicketState,
    pub place_key: String,
}
