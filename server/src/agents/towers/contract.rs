use crate::agents::flights::{ConditionEntry, InboxConditionEntry};
use crate::messages::DirectMessage;
use crate::tickets::TicketUpdate;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

pub use airport_protocol::{
    ControllerRecord, CreateTowerRequest, EndTowerResponse, FolderClaim,
    FolderClaimConflictResponse, FolderClaimHolder, FolderClaimListResponse, Tower,
    TowerListResponse, TowerStatusFlight, TowerStatusPlanSummary, TowerStatusQueue,
    TowerStatusResponse, TowerStatusTicketRef, UpdateTowerRequest,
};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ControllerState {
    pub tower_id: String,
    #[schema(minimum = 0, maximum = 86400)]
    pub watch_seconds: i64,
    pub log_cursor: i64,
    pub message_cursor: i64,
    pub conditions: Vec<ConditionEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct UpdateControllerStateRequest {
    #[serde(default)]
    #[schema(minimum = 0, maximum = 86400)]
    pub watch_seconds: Option<i64>,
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
pub struct ControllerInboxResponse {
    pub counts: InboxUnreadCounts,
    pub updates: Vec<TicketUpdate>,
    pub messages: Vec<DirectMessage>,
    pub conditions: Vec<InboxConditionEntry>,
    pub cursor: i64,
    pub message_cursor: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<TowerStatusResponse>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct MarkInboxReadRequest {
    pub cursor: Option<i64>,
    #[serde(default)]
    pub message_cursor: Option<i64>,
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

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TowerCreatedEventData {
    pub place_key: String,
    pub label: String,
    #[serde(default)]
    pub ended_at: Option<i64>,
    #[serde(default)]
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub space_folder: Option<String>,
    #[serde(default)]
    pub repo: Option<airport_protocol::PlaceRef>,
    pub reports_enabled: bool,
    #[serde(default)]
    pub controller: Option<ControllerRecord>,
}

impl From<&Tower> for TowerCreatedEventData {
    fn from(t: &Tower) -> Self {
        Self {
            place_key: t.place_key.clone(),
            label: t.label.clone(),
            ended_at: t.ended_at,
            workspace_id: t.workspace_id.clone(),
            space_folder: t.space_folder.clone(),
            repo: t.repo.clone(),
            reports_enabled: t.reports_enabled,
            controller: t.controller.clone(),
        }
    }
}
