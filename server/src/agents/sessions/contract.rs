use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

pub use airport_protocol::{
    AgentId, Callsign, FlightId, SessionActivity, SessionEndedReason, SessionId,
    SessionListResponse, SessionPresence, SessionRecord,
};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SessionView {
    pub id: SessionId,
    pub agent_id: AgentId,
    pub key: String,
    pub terminal: Option<String>,
    pub worktree: Option<String>,
    pub omp_session_id: Option<String>,
    pub transcript_path: Option<String>,
    pub run_id: String,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub presence: SessionPresence,
    pub presence_changed_at: Option<i64>,
    pub ended_reason: Option<SessionEndedReason>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SessionViewListResponse {
    pub sessions: Vec<SessionView>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct RegisterSessionRequest {
    #[serde(default)]
    pub agent_id: Option<AgentId>,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub terminal: Option<String>,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub worktree: Option<String>,
    #[serde(default)]
    pub omp_session_id: Option<String>,
    #[serde(default)]
    pub transcript_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct UpdateSessionRequest {
    #[serde(default)]
    pub terminal: Option<String>,
    #[serde(default)]
    pub worktree: Option<String>,
    #[serde(default)]
    pub omp_session_id: Option<String>,
    #[serde(default)]
    pub transcript_path: Option<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SessionPresenceEventData {
    pub tower_id: String,
    pub agent_id: AgentId,
    pub session_id: SessionId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub flight_id: Option<FlightId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub callsign: Option<Callsign>,
    pub session_key: String,
    pub terminal: String,
    pub run_id: String,
    pub presence: SessionPresence,
    pub ended_reason: Option<SessionEndedReason>,
}
