use crate::agents::flights::ConditionEntry;
use crate::message_board::MessageBoardPost;
use crate::tickets::TicketUpdate;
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
