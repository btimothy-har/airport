use crate::agents::flights::{ConditionEntry, PlaceRef};
use crate::message_board::MessageBoardPost;
use crate::tickets::TicketUpdate;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct Tower {
    pub id: String,
    pub place_key: String,
    pub place_path: String,
    pub repo_label: Option<String>,
    pub controller_terminal_key: Option<String>,
    pub taken_from: Option<String>,
    pub reports_enabled: bool,
    pub created_at: i64,
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub space_folder: Option<String>,
    #[serde(default)]
    pub repo: Option<PlaceRef>,
    #[serde(default)]
    pub controller: Option<ControllerRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreateTowerRequest {
    pub id: String,
    pub place_key: String,
    pub place_path: String,
    #[serde(default)]
    pub repo_label: Option<String>,
    #[serde(default)]
    pub controller_terminal_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TowerListResponse {
    pub towers: Vec<Tower>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ControllerRecord {
    pub terminal: String,
    pub tab: String,
    pub since: i64,
    pub launched: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct UpdateTowerRequest {
    #[serde(default)]
    pub label: Option<String>,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub space_folder: Option<String>,
    #[serde(default)]
    pub repo: Option<PlaceRef>,
    #[serde(default)]
    pub controller: Option<ControllerRecord>,
    #[serde(default)]
    pub reports_enabled: Option<bool>,
}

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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FolderClaim {
    pub place_key: String,
    pub tower_id: String,
    pub token_id: String,
    pub claimed_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct FolderClaimListResponse {
    pub claims: Vec<FolderClaim>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct FolderClaimHolder {
    pub place_key: String,
    pub tower_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct FolderClaimConflictResponse {
    pub error: String,
    pub message: String,
    pub claim: FolderClaimHolder,
}
