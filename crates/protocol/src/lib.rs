pub mod agents;
pub mod checkpoints;
pub mod deliveries;
pub mod ids;
pub mod machine;
pub mod plans;
pub mod token_path;
pub use agents::*;
pub use checkpoints::*;
pub use deliveries::*;
pub use ids::*;
pub use machine::*;
pub use plans::*;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ErrorResponse {
    pub error: String,
    pub message: String,
}

pub const API_VERSION: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct HealthResponse {
    pub status: String,
    /// The commit the server was compiled from, or `unknown` when the build did not say.
    #[cfg_attr(feature = "openapi", schema(required = true))]
    pub commit: String,
    /// Monotonic HTTP API version, incremented when callers need a new server capability.
    #[cfg_attr(feature = "openapi", schema(required = true))]
    pub api_version: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlaceSettings {
    pub folder: String,
    pub worktree_folder: Option<String>,
    pub extra_paths: Vec<String>,
    pub setup_command: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PatchPlaceSettingsRequest {
    pub folder: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_folder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear_worktree_folder: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear_setup_command: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlaceSettingsListResponse {
    pub places: Vec<PlaceSettings>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ResolvePlaceSettingsResponse {
    pub place: Option<PlaceSettings>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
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
/// `filed` (initial creation), `note` (text note with `state = null`), `promote` (`new -> ready`),
/// `rerank` (`ready -> ready` with explicit `rank`), `claim` (claiming or unblocking own ticket),
/// `takeover` (different session claiming a held ticket), `block` (`-> blocked`), `done` (`-> done`),
/// `release` (holder letting go `-> ready`), `release_session_end` (automatic `release-all` when a session ends),
/// `return` (`done -> ready`), and `close` (`-> closed`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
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
    Return,
    Close,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum CloseReason {
    Merged,
    Dropped,
    Completed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct LabelName(pub String);

#[cfg(feature = "openapi")]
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

#[cfg(feature = "openapi")]
impl utoipa::ToSchema for LabelName {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TicketLabel {
    pub name: LabelName,
    pub colour: LabelColour,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum HolderKind {
    Flight,
    Controller,
    Human,
}

impl HolderKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Flight => "flight",
            Self::Controller => "controller",
            Self::Human => "human",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "flight" => Some(Self::Flight),
            "controller" => Some(Self::Controller),
            "human" => Some(Self::Human),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct Ticket {
    pub id: i64,
    pub place_key: String,
    pub place_label: String,
    #[cfg_attr(
        feature = "openapi",
        schema(min_length = 1, max_length = 120, pattern = "^[^\\r\\n]+$")
    )]
    pub title: String,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 8000))]
    pub body: String,
    pub state: TicketState,
    pub rank: Option<i64>,
    pub filed_by: String,
    pub holder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holder_kind: Option<HolderKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holding_flight_id: Option<FlightId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub holding_agent_id: Option<AgentId>,
    pub assigned_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assigned_flight_id: Option<FlightId>,
    pub claimed_at: Option<i64>,
    pub branch: Option<String>,
    #[cfg_attr(feature = "openapi", schema(max_length = 300))]
    pub pull: Option<String>,
    pub closed_as: Option<CloseReason>,
    pub parent: Option<i64>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum TicketLinkKind {
    Branch,
    Pull,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TicketLink {
    pub id: i64,
    pub ticket_id: i64,
    pub kind: TicketLinkKind,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 300))]
    pub value: String,
    pub author: String,
    pub update_id: Option<i64>,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TicketUpdate {
    pub id: i64,
    pub ticket_id: i64,
    pub state: Option<TicketState>,
    pub kind: TicketUpdateKind,
    pub author: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_flight_id: Option<FlightId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_agent_id: Option<AgentId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_tower_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author_callsign: Option<crate::ids::Callsign>,
    #[cfg_attr(feature = "openapi", schema(max_length = 8000))]
    pub text: String,
    pub closed_as: Option<CloseReason>,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TicketRef {
    pub id: i64,
    pub state: TicketState,
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TicketWaitRef {
    pub id: i64,
    pub state: TicketState,
    pub title: String,
    pub closed_as: Option<CloseReason>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TicketUnderCount {
    pub all: i64,
    pub closed: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ListedTicket {
    pub ticket: Ticket,
    pub latest_update: Option<TicketUpdate>,
    pub done_by: Option<String>,
    pub under: Option<TicketUnderCount>,
    pub open_waits_for: Vec<i64>,
    pub labels: Vec<TicketLabel>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TicketListResponse {
    pub tickets: Vec<ListedTicket>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TicketView {
    pub ticket: Ticket,
    pub updates: Vec<TicketUpdate>,
    pub links: Vec<TicketLink>,
    pub children: Vec<TicketRef>,
    pub parent_ref: Option<TicketRef>,
    pub waits_for: Vec<TicketWaitRef>,
    pub labels: Vec<TicketLabel>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TicketPlace {
    pub key: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct TicketPlaceListResponse {
    pub places: Vec<TicketPlace>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ScratchpadEntry {
    pub id: i64,
    pub tower_id: String,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 1000))]
    pub text: String,
    pub at: i64,
    pub standing_rule: bool,
    pub struck_at: Option<i64>,
    #[cfg_attr(feature = "openapi", schema(max_length = 200))]
    pub reason: Option<String>,
    #[cfg_attr(feature = "openapi", schema(max_length = 3000))]
    pub evidence: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ScratchpadListResponse {
    pub entries: Vec<ScratchpadEntry>,
    pub more: i64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum TokenRole {
    Human,
    Controller,
    Pilot,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(deny_unknown_fields)]
pub struct MintTokenRequest {
    pub role: TokenRole,
    #[serde(default)]
    pub agent_id: Option<AgentId>,
    #[serde(default)]
    pub tower_id: Option<String>,
    #[serde(default)]
    pub flight_id: Option<FlightId>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct MintTokenResponse {
    pub token_id: String,
    pub token_file: String,
    pub role: TokenRole,
    pub agent_id: Option<AgentId>,
    pub terminal_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ReleaseAllTicketsRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flight_id: Option<FlightId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<AgentId>,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 8000))]
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ReleaseAllTicketsResponse {
    pub tickets: Vec<Ticket>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct AssignTicketRequest {
    pub flight_id: FlightId,
    #[serde(default)]
    #[cfg_attr(feature = "openapi", schema(max_length = 2000))]
    pub text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_holder_kind: Option<HolderKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_holding_flight_id: Option<FlightId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seen_holding_agent_id: Option<AgentId>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct AssignTicketResponse {
    pub recorded: bool,
    pub sent_back: bool,
    pub ticket: Ticket,
    pub delivery_id: Option<i64>,
    pub delivery_outcome: Option<WaitOutcome>,
}
