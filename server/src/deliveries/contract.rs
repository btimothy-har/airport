pub use airport_protocol::{
    AckMode, CreateDeliveryRequest, CreateDeliveryResponse, Delivery, DeliveryKind, DeliveryState,
    WaitOutcome,
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct DeliveryListResponse {
    pub deliveries: Vec<Delivery>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AckDeliveryRequest {
    pub mode: AckMode,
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
