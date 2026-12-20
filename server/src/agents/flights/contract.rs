use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

pub use airport_protocol::{
    FlightEffort, FlightListResponse, FlightRecord, PlaceRef, WorkingCopyKind, WorkingCopyRecord,
};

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
pub struct ConditionEntry {
    pub flight_terminal: String,
    pub condition: FlightCondition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hold_number: Option<i64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum InboxCondition {
    Ended,
    OutOfContact,
    Blocked,
    Error,
    Unregistered,
    Held,
    Idle,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct InboxConditionEntry {
    pub flight_terminal: String,
    pub condition: InboxCondition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hold_number: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct FlightEventData {
    pub tower_id: String,
    pub flight_id: String,
    pub removed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct FlightView {
    #[serde(flatten)]
    pub flight: FlightRecord,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presence: Option<airport_protocol::SessionPresence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub presence_changed_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grace_until: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct FlightViewListResponse {
    pub flights: Vec<FlightView>,
}
