use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceAuthor {
    Human,
    Controller,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceMessage {
    pub id: i64,
    pub channel_id: i64,
    pub author_kind: WorkspaceAuthor,
    pub text: String,
    pub at: i64,
    pub seen: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceLastMessage {
    pub author_kind: WorkspaceAuthor,
    pub text: String,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceChannelSummary {
    pub id: i64,
    pub tower_id: String,
    pub subject: String,
    pub ticket_id: Option<i64>,
    pub count: i64,
    pub last_message: WorkspaceLastMessage,
    pub unread_for_human: i64,
    pub unread_for_controller: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceChannelListResponse {
    pub channels: Vec<WorkspaceChannelSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceChannelView {
    pub id: i64,
    pub tower_id: String,
    pub subject: String,
    pub ticket_id: Option<i64>,
    pub messages: Vec<WorkspaceMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct CreateWorkspaceChannelRequest {
    pub subject: String,
    pub text: String,
    pub ticket_id: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PostWorkspaceMessageRequest {
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WriteWorkspaceMessageResponse {
    pub channel_id: i64,
    pub message: WorkspaceMessage,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MarkWorkspaceSeenRequest {
    pub message_ids: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceUnseenItem {
    pub id: i64,
    pub channel_id: i64,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceUnreadResponse {
    pub unread_messages: i64,
    pub unread_channels: i64,
    pub items: Vec<WorkspaceUnseenItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceMessageEventData {
    pub channel_id: i64,
    pub message: WorkspaceMessage,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceChannelUpdatedData {
    pub channel_id: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceUnreadEventData {
    pub tower_id: String,
    pub unread_messages: i64,
    pub unread_channels: i64,
}
