use crate::agents::flights::FlightEventData;
use crate::agents::towers::Tower;
use crate::deliveries::{DeliveryCreatedData, DeliveryUpdatedData};
use crate::message_board::{MessageBoardPostEventData, MessageBoardTopicEventData};
use crate::plans::PlanEventData;
use crate::scratchpad::ScratchpadEventData;
use crate::tickets::{
    Ticket, TicketAssignedEventData, TicketMetadataUpdatedEventData, TicketUpdatedEventData,
};
use crate::workspace::{
    WorkspaceChannelUpdatedData, WorkspaceMessageEventData, WorkspaceUnreadEventData,
};
use axum::{Json, http::StatusCode, response::IntoResponse};
use serde::{Deserialize, Serialize};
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
    MessageBoardTopicCreated,
    MessageBoardPostCreated,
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
            Self::MessageBoardTopicCreated => "message_board_topic_created",
            Self::MessageBoardPostCreated => "message_board_post_created",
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
    MessageBoardTopicCreated(MessageBoardTopicEventData),
    MessageBoardPostCreated(MessageBoardPostEventData),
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
