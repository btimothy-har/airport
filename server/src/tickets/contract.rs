use crate::deliveries::WaitOutcome;
pub use airport_protocol::{
    CloseReason, LabelColour, LabelName, ListedTicket, Ticket, TicketLabel, TicketListResponse,
    TicketPlace, TicketPlaceListResponse, TicketRef, TicketState, TicketUnderCount, TicketUpdate,
    TicketUpdateKind, TicketView, TicketWaitRef,
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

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
