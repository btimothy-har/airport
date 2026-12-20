use crate::agents::flights::{
    ConditionEntry, FlightEffort, InboxCondition, InboxConditionEntry, PlaceRef, WorkingCopyRecord,
};
use crate::agents::sessions::{SessionActivity, SessionPresence};
use crate::message_board::MessageBoardPost;
use crate::places::PlaceSettings;
use crate::plans::PlanState;
use crate::tickets::{TicketState, TicketUpdate};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

pub use airport_protocol::{
    ControllerRecord, CreateTowerRequest, FolderClaim, FolderClaimConflictResponse,
    FolderClaimHolder, FolderClaimListResponse, Tower, TowerListResponse, UpdateTowerRequest,
};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ControllerState {
    pub tower_id: String,
    #[schema(minimum = 0, maximum = 86400)]
    pub watch_seconds: i64,
    pub log_cursor: i64,
    pub post_cursor: i64,
    pub conditions: Vec<ConditionEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct UpdateControllerStateRequest {
    #[serde(default)]
    #[schema(minimum = 0, maximum = 86400)]
    pub watch_seconds: Option<i64>,
    #[serde(default)]
    pub start_news: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ControllerNewsResponse {
    pub updates: Vec<TicketUpdate>,
    pub cursor: i64,
    pub posts: Vec<MessageBoardPost>,
    pub post_cursor: i64,
    pub conditions: Vec<ConditionEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MarkControllerReadRequest {
    pub cursor: i64,
    #[serde(default)]
    pub post_cursor: Option<i64>,
    #[serde(default)]
    pub conditions: Vec<ConditionEntry>,
    #[serde(default)]
    pub cleared_conditions: Vec<ConditionEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, ToSchema)]
pub struct InboxUnreadCounts {
    pub total: usize,
    pub updates: usize,
    pub messages: usize,
    pub conditions: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct InboxUnreadEventData {
    pub tower_id: String,
    pub total: usize,
    pub updates: usize,
    pub messages: usize,
    pub conditions: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TowerStatusTicketRef {
    pub id: i64,
    pub title: String,
    pub state: TicketState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assigned_to: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub done_by: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TowerStatusPlanSummary {
    pub id: i64,
    pub state: PlanState,
    pub holds: i64,
    pub active_step: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TowerStatusFlight {
    pub id: String,
    pub title: String,
    pub terminal: String,
    pub effort: Option<FlightEffort>,
    pub launched: i64,
    pub repo: PlaceRef,
    pub copy: WorkingCopyRecord,
    pub presence: Option<SessionPresence>,
    pub run_id: Option<String>,
    pub worktree: Option<String>,
    pub omp_session_id: Option<String>,
    pub presence_changed_at: Option<i64>,
    pub grace_until: Option<i64>,
    pub activity: Option<SessionActivity>,
    pub activity_changed_at: Option<i64>,
    pub condition: Option<InboxCondition>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hold_number: Option<i64>,
    pub plan: Option<TowerStatusPlanSummary>,
    pub holds: Vec<TowerStatusTicketRef>,
    pub assigned: Vec<TowerStatusTicketRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TowerStatusQueue {
    pub ready: Vec<TowerStatusTicketRef>,
    pub fresh: Vec<TowerStatusTicketRef>,
    pub done: Vec<TowerStatusTicketRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TowerStatusResponse {
    pub tower_id: String,
    pub label: Option<String>,
    pub place_key: String,
    pub place_path: String,
    pub server_commit: String,
    pub controller_presence: Option<SessionPresence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<PlaceSettings>,
    pub flights: Vec<TowerStatusFlight>,
    pub queue: TowerStatusQueue,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ControllerInboxResponse {
    pub counts: InboxUnreadCounts,
    pub updates: Vec<TicketUpdate>,
    pub messages: Vec<MessageBoardPost>,
    pub conditions: Vec<InboxConditionEntry>,
    pub cursor: i64,
    pub post_cursor: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<TowerStatusResponse>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
pub struct MarkInboxReadRequest {
    #[serde(default)]
    pub cursor: Option<i64>,
    #[serde(default)]
    pub post_cursor: Option<i64>,
    #[serde(default)]
    pub conditions: Vec<InboxConditionEntry>,
    #[serde(default)]
    pub cleared_conditions: Vec<InboxConditionEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ScrubContextResponse {
    pub reports_enabled: bool,
    pub place_paths: Vec<String>,
    pub worktrees: Vec<String>,
    pub flight_titles: Vec<String>,
    pub ticket_titles: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TowerView {
    #[serde(flatten)]
    pub tower: Tower,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub controller_presence: Option<airport_protocol::SessionPresence>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TowerViewListResponse {
    pub towers: Vec<TowerView>,
}
