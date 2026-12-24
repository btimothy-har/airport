use airport_protocol::{AgentId, FlightId};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MessageSenderKind {
    Controller,
    Pilot,
    Program,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct DirectMessage {
    pub id: i64,
    pub tower_id: String,
    pub sender_kind: MessageSenderKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_agent_id: Option<AgentId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_flight_id: Option<FlightId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender: Option<String>,
    pub recipient_agent_id: AgentId,
    #[schema(min_length = 1)]
    pub text: String,
    pub at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct MessageEventData {
    pub message_id: i64,
    pub tower_id: String,
    pub sender_kind: MessageSenderKind,
}
