use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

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
