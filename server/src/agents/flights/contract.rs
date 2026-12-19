use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum FlightEffort {
    Lo,
    Med,
    Hi,
}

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
pub struct PlaceRef {
    pub key: String,
    pub label: String,
    pub main: String,
    #[serde(default)]
    pub folder: Option<bool>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkingCopyKind {
    #[default]
    Full,
    Partial,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkingCopyRecord {
    #[serde(default)]
    pub kind: WorkingCopyKind,
    pub path: String,
    pub branch: String,
    pub base: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subfolder: Option<String>,
    #[serde(default)]
    pub custom: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct FlightRecord {
    #[schema(pattern = "^[a-z][a-z0-9-]{0,23}$")]
    pub id: String,
    pub title: String,
    pub charter: String,
    pub repo: PlaceRef,
    #[serde(default)]
    pub effort: Option<FlightEffort>,
    pub terminal: String,
    pub launched: i64,
    pub copy: WorkingCopyRecord,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct FlightListResponse {
    pub flights: Vec<FlightRecord>,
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
