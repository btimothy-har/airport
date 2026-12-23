pub use airport_protocol::{
    AckMode, AgentId, CreateDeliveryRequest, CreateDeliveryResponse, Delivery, DeliveryKind,
    DeliveryListResponse, DeliverySenderKind, DeliveryState, WaitOutcome,
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AckDeliveryRequest {
    pub mode: AckMode,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct DeliveryCreatedData {
    pub delivery_id: i64,
    pub recipient_agent_id: AgentId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_agent_id: Option<AgentId>,
    pub kind: DeliveryKind,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct DeliveryUpdatedData {
    pub delivery_id: i64,
    pub state: DeliveryState,
    pub ack_mode: Option<AckMode>,
}
