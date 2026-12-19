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

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct FlightEventData {
    pub tower_id: String,
    pub flight_id: String,
    pub removed: bool,
}
