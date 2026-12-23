use crate::ids::{AgentId, Callsign, FlightId, SessionId};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
#[serde(rename_all = "snake_case")]
pub enum CompactionReason {
    Threshold,
    Overflow,
    Idle,
    Incomplete,
}

impl CompactionReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Threshold => "threshold",
            Self::Overflow => "overflow",
            Self::Idle => "idle",
            Self::Incomplete => "incomplete",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "threshold" => Some(Self::Threshold),
            "overflow" => Some(Self::Overflow),
            "idle" => Some(Self::Idle),
            "incomplete" => Some(Self::Incomplete),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CompactionCheckpoint {
    pub tower_id: String,
    pub seq: i64,
    pub session_id: SessionId,
    pub agent_id: AgentId,
    pub at: i64,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 128))]
    pub session_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flight_id: Option<FlightId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callsign: Option<Callsign>,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 128))]
    pub omp_session_id: Option<String>,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 128))]
    pub compaction_entry_id: String,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 128))]
    pub first_kept_entry_id: Option<String>,
    pub reason: CompactionReason,
    #[cfg_attr(feature = "openapi", schema(minimum = 0))]
    pub tokens_before: i64,
    #[cfg_attr(feature = "openapi", schema(minimum = 0))]
    pub tokens_after: Option<i64>,
    #[cfg_attr(feature = "openapi", schema(max_length = 2000))]
    pub short_summary: Option<String>,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 32000))]
    pub summary: String,
    #[serde(default)]
    pub summary_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CompactionCheckpointSummary {
    pub tower_id: String,
    pub seq: i64,
    pub session_id: SessionId,
    pub agent_id: AgentId,
    pub at: i64,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 128))]
    pub session_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flight_id: Option<FlightId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callsign: Option<Callsign>,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 128))]
    pub omp_session_id: Option<String>,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 128))]
    pub compaction_entry_id: String,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 128))]
    pub first_kept_entry_id: Option<String>,
    pub reason: CompactionReason,
    #[cfg_attr(feature = "openapi", schema(minimum = 0))]
    pub tokens_before: i64,
    #[cfg_attr(feature = "openapi", schema(minimum = 0))]
    pub tokens_after: Option<i64>,
    #[cfg_attr(feature = "openapi", schema(max_length = 2000))]
    pub short_summary: Option<String>,
    pub summary_preview: String,
    #[serde(default)]
    pub summary_truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CompactionCheckpointListResponse {
    pub checkpoints: Vec<CompactionCheckpointSummary>,
    pub more: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct CreateCompactionCheckpointRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<SessionId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 128))]
    pub session_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flight_id: Option<FlightId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 128))]
    pub omp_session_id: Option<String>,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 128))]
    pub compaction_entry_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 128))]
    pub first_kept_entry_id: Option<String>,
    pub reason: CompactionReason,
    #[cfg_attr(feature = "openapi", schema(minimum = 0))]
    pub tokens_before: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "openapi", schema(minimum = 0))]
    pub tokens_after: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "openapi", schema(max_length = 2000))]
    pub short_summary: Option<String>,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 32000))]
    pub summary: String,
    #[serde(default)]
    pub summary_truncated: bool,
}
