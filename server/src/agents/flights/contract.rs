use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

pub use airport_protocol::{
    Callsign, FlightEffort, FlightId, FlightListResponse, FlightRecord, InboxCondition, PlaceRef,
    UpsertFlightRequest, WorkingCopyKind, WorkingCopyRecord,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum FlightCondition {
    Ended,
    Blocked,
    Error,
    Unregistered,
    Held,
    Idle,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ConditionEntry {
    pub flight_id: FlightId,
    pub callsign: Callsign,
    pub terminal: String,
    pub condition: FlightCondition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hold_number: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct InboxConditionEntry {
    pub flight_id: FlightId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callsign: Option<Callsign>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal: Option<String>,
    pub condition: InboxCondition,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hold_number: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct FlightEventData {
    pub tower_id: String,
    pub flight_id: FlightId,
    pub callsign: Callsign,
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
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct FlightViewListResponse {
    pub flights: Vec<FlightView>,
}
