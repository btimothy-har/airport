use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

pub use airport_protocol::{
    SessionEndedReason, SessionListResponse, SessionPresence, SessionRecord,
    TakeUpControllerRequest,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum SessionActivity {
    Working,
    Idle,
    Blocked,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ReportSessionActivityRequest {
    pub activity: SessionActivity,
    #[serde(default)]
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SessionView {
    pub key: String,
    pub terminal: String,
    pub worktree: Option<String>,
    pub omp_session_id: Option<String>,
    pub run_id: String,
    pub presence: SessionPresence,
    pub presence_changed_at: Option<i64>,
    pub grace_until: Option<i64>,
    pub ended_reason: Option<SessionEndedReason>,
    pub activity: Option<SessionActivity>,
    pub activity_changed_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SessionViewListResponse {
    pub sessions: Vec<SessionView>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct RegisterSessionRequest {
    pub key: String,
    pub terminal: String,
    #[serde(default)]
    pub run_id: Option<String>,
    #[serde(default)]
    pub worktree: Option<String>,
    #[serde(default)]
    pub omp_session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct UpdateSessionRequest {
    pub terminal: String,
    #[serde(default)]
    pub worktree: Option<String>,
    #[serde(default)]
    pub omp_session_id: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
pub struct EndSessionRequest {
    #[serde(default)]
    pub run_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct SessionPresenceEventData {
    pub tower_id: String,
    pub session_key: String,
    pub terminal: String,
    pub run_id: String,
    pub presence: SessionPresence,
    pub grace_until: Option<i64>,
    pub ended_reason: Option<SessionEndedReason>,
}
