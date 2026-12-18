pub use crate::contract_mvp::*;
use axum::{Json, http::StatusCode, response::IntoResponse};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ErrorResponse {
    pub error: String,
    pub message: String,
}

pub fn api_error(
    status: StatusCode,
    code: &str,
    msg: impl Into<String>,
) -> axum::response::Response {
    (
        status,
        Json(ErrorResponse {
            error: code.to_string(),
            message: msg.into(),
        }),
    )
        .into_response()
}

pub async fn not_implemented() -> axum::response::Response {
    api_error(
        StatusCode::NOT_IMPLEMENTED,
        "not_implemented",
        "not implemented in this stage",
    )
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct HealthResponse {
    pub status: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Tower {
    pub id: String,
    pub place_key: String,
    pub place_path: String,
    pub repo_label: Option<String>,
    pub controller_terminal_key: Option<String>,
    pub taken_from: Option<String>,
    pub reports_enabled: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreateTowerRequest {
    pub id: String,
    pub place_key: String,
    pub place_path: String,
    #[serde(default)]
    pub repo_label: Option<String>,
    #[serde(default)]
    pub controller_terminal_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TowerListResponse {
    pub towers: Vec<Tower>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum EventType {
    TowerCreated,
    DeliveryCreated,
    DeliveryUpdated,
    WorkspaceMessage,
    WorkspaceChannelUpdated,
    WorkspaceUnread,
    TicketCreated,
    TicketUpdated,
    TicketMetadataUpdated,
    TicketAssigned,
    BoardTopicCreated,
    BoardPostCreated,
    ScratchpadUpdated,
    FlightUpdated,
    PlanUpdated,
    Resync,
}

impl EventType {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::TowerCreated => "tower_created",
            Self::DeliveryCreated => "delivery_created",
            Self::DeliveryUpdated => "delivery_updated",
            Self::WorkspaceMessage => "workspace_message",
            Self::WorkspaceChannelUpdated => "workspace_channel_updated",
            Self::WorkspaceUnread => "workspace_unread",
            Self::TicketCreated => "ticket_created",
            Self::TicketUpdated => "ticket_updated",
            Self::TicketMetadataUpdated => "ticket_metadata_updated",
            Self::TicketAssigned => "ticket_assigned",
            Self::BoardTopicCreated => "board_topic_created",
            Self::BoardPostCreated => "board_post_created",
            Self::ScratchpadUpdated => "scratchpad_updated",
            Self::FlightUpdated => "flight_updated",
            Self::PlanUpdated => "plan_updated",
            Self::Resync => "resync",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ResyncReason {
    HistoryPruned,
    InvalidCursor,
    Lagged,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ResyncData {
    pub reason: ResyncReason,
    pub latest_id: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct DeliveryCreatedData {
    pub delivery_id: i64,
    pub terminal_key: String,
    pub kind: DeliveryKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct DeliveryUpdatedData {
    pub delivery_id: i64,
    pub state: DeliveryState,
    pub ack_mode: Option<AckMode>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceMessageEventData {
    pub channel_id: i64,
    pub message: WorkspaceMessage,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceChannelUpdatedData {
    pub channel_id: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceUnreadEventData {
    pub tower_id: String,
    pub unread_messages: i64,
    pub unread_channels: i64,
    pub waiting_channels: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(untagged)]
pub enum ServerEventData {
    TowerCreated(Tower),
    DeliveryCreated(DeliveryCreatedData),
    DeliveryUpdated(DeliveryUpdatedData),
    WorkspaceMessage(WorkspaceMessageEventData),
    WorkspaceChannelUpdated(WorkspaceChannelUpdatedData),
    WorkspaceUnread(WorkspaceUnreadEventData),
    TicketCreated(Ticket),
    TicketUpdated(TicketUpdatedEventData),
    TicketMetadataUpdated(TicketMetadataUpdatedEventData),
    TicketAssigned(TicketAssignedEventData),
    BoardTopicCreated(BoardTopicEventData),
    BoardPostCreated(BoardPostEventData),
    ScratchpadUpdated(ScratchpadEventData),
    FlightUpdated(FlightEventData),
    PlanUpdated(PlanEventData),
    Resync(ResyncData),
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ServerEvent {
    pub id: i64,
    #[serde(rename = "type")]
    pub event_type: EventType,
    pub tower_id: Option<String>,
    pub at: i64,
    pub data: ServerEventData,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TokenRole {
    Human,
    Controller,
    Pilot,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AuthIdentity {
    pub role: TokenRole,
    pub tower_id: Option<String>,
    pub flight_id: Option<String>,
    pub terminal_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TokenRecord {
    pub token_id: String,
    pub role: TokenRole,
    pub tower_id: Option<String>,
    pub flight_id: Option<String>,
    pub terminal_key: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TokenListResponse {
    pub tokens: Vec<TokenRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MintTokenRequest {
    pub role: TokenRole,
    pub tower_id: Option<String>,
    pub flight_id: Option<String>,
    pub terminal_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MintTokenResponse {
    pub token_id: String,
    pub token_file: String,
    pub role: TokenRole,
    pub terminal_key: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryKind {
    Assignment,
    Direct,
    Board,
    WorkspaceSendNow,
    PlanHold,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryState {
    Pending,
    Claimed,
    Delivered,
    Failed,
    Withdrawn,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum AckMode {
    IdleStarted,
    QueuedAside,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WaitOutcome {
    IdleStarted,
    QueuedAside,
    Unconfirmed,
    Withdrawn,
    Failed,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Delivery {
    pub id: i64,
    pub tower_id: String,
    pub terminal_key: String,
    pub kind: DeliveryKind,
    pub sender: String,
    pub nonce: String,
    pub payload: Value,
    pub state: DeliveryState,
    pub ack_mode: Option<AckMode>,
    pub expect_report: bool,
    pub created_at: i64,
    pub expires_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreateDeliveryRequest {
    pub tower_id: String,
    pub terminal_key: String,
    pub kind: DeliveryKind,
    pub sender: String,
    pub payload: Value,
    pub ttl_ms: Option<i64>,
    pub expect_report: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreateDeliveryResponse {
    pub delivery: Delivery,
    pub outcome: Option<WaitOutcome>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct DeliveryListResponse {
    pub deliveries: Vec<Delivery>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AckDeliveryRequest {
    pub mode: AckMode,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceAuthor {
    Human,
    Controller,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceAsk {
    None,
    Waits,
    Answered,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceShowFilter {
    Inbox,
    Archived,
    All,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceMovedFrom {
    pub channel_id: i64,
    pub subject: String,
    pub by: WorkspaceAuthor,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceMovedOut {
    pub message_id: i64,
    pub to_channel_id: i64,
    pub to_subject: String,
    pub by: WorkspaceAuthor,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceMessage {
    pub id: i64,
    pub channel_id: i64,
    pub author_kind: WorkspaceAuthor,
    pub text: String,
    pub at: i64,
    pub ask: WorkspaceAsk,
    pub sent_now: bool,
    pub seen: bool,
    pub moved_from: Option<WorkspaceMovedFrom>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceLastMessage {
    pub author_kind: WorkspaceAuthor,
    pub text: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceChannelSummary {
    pub id: i64,
    pub tower_id: String,
    pub subject: String,
    pub ticket_id: Option<i64>,
    pub labels: Vec<String>,
    pub count: i64,
    pub last_message: WorkspaceLastMessage,
    pub waits: bool,
    pub unread_for_human: i64,
    pub unread_for_controller: i64,
    pub archived: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceChannelListResponse {
    pub channels: Vec<WorkspaceChannelSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceChannelView {
    pub id: i64,
    pub tower_id: String,
    pub subject: String,
    pub ticket_id: Option<i64>,
    pub labels: Vec<String>,
    pub waits: bool,
    pub archived: bool,
    pub messages: Vec<WorkspaceMessage>,
    pub moved: Vec<WorkspaceMovedOut>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreateWorkspaceChannelRequest {
    pub subject: String,
    pub text: String,
    pub ticket_id: Option<i64>,
    pub ask: Option<bool>,
    pub sent_now: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PostWorkspaceMessageRequest {
    pub text: String,
    pub ask: Option<bool>,
    pub sent_now: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WriteWorkspaceMessageResponse {
    pub channel_id: i64,
    pub message: WorkspaceMessage,
    pub delivery_id: Option<i64>,
    pub delivery_outcome: Option<WaitOutcome>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct UpdateWorkspaceChannelRequest {
    pub labels: Option<Vec<String>>,
    pub archive_through: Option<i64>,
    pub answered: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ArchiveWorkspaceChannelResponse {
    pub through: i64,
    pub stays: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MoveWorkspaceMessageRequest {
    pub subject: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MoveWorkspaceMessageResponse {
    pub channel_id: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MarkWorkspaceSeenRequest {
    pub message_ids: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceUnseenItem {
    pub id: i64,
    pub channel_id: i64,
    pub at: i64,
    pub sent_now: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceUnreadResponse {
    pub unread_messages: i64,
    pub unread_channels: i64,
    pub waiting_channels: i64,
    pub items: Vec<WorkspaceUnseenItem>,
}
