use crate::deliveries::WaitOutcome;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceAuthor {
    Human,
    Controller,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceAsk {
    None,
    Waits,
    Answered,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceShowFilter {
    Inbox,
    Archived,
    All,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceMovedFrom {
    pub channel_id: i64,
    pub subject: String,
    pub by: WorkspaceAuthor,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceMovedOut {
    pub message_id: i64,
    pub to_channel_id: i64,
    pub to_subject: String,
    pub by: WorkspaceAuthor,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceMessage {
    pub id: i64,
    pub channel_id: i64,
    pub author_kind: WorkspaceAuthor,
    pub text: String,
    pub at: i64,
    pub ask: WorkspaceAsk,
    pub sent_now: bool,
    pub seen: bool,
    pub moved_from: Option<WorkspaceMovedFrom>,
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
    pub labels: Vec<String>,
    pub count: i64,
    pub last_message: WorkspaceLastMessage,
    pub waits: bool,
    pub unread_for_human: i64,
    pub unread_for_controller: i64,
    pub archived: bool,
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
    pub labels: Vec<String>,
    pub waits: bool,
    pub archived: bool,
    pub messages: Vec<WorkspaceMessage>,
    pub moved: Vec<WorkspaceMovedOut>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreateWorkspaceChannelRequest {
    pub subject: String,
    pub text: String,
    pub ticket_id: Option<i64>,
    pub ask: Option<bool>,
    pub sent_now: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PostWorkspaceMessageRequest {
    pub text: String,
    pub ask: Option<bool>,
    pub sent_now: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WriteWorkspaceMessageResponse {
    pub channel_id: i64,
    pub message: WorkspaceMessage,
    pub delivery_id: Option<i64>,
    pub delivery_outcome: Option<WaitOutcome>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct UpdateWorkspaceChannelRequest {
    pub labels: Option<Vec<String>>,
    pub archive_through: Option<i64>,
    pub answered: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ArchiveWorkspaceChannelResponse {
    pub through: i64,
    pub stays: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MoveWorkspaceMessageRequest {
    pub subject: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MoveWorkspaceMessageResponse {
    pub channel_id: i64,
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
    pub sent_now: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct WorkspaceUnreadResponse {
    pub unread_messages: i64,
    pub unread_channels: i64,
    pub waiting_channels: i64,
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
    pub waiting_channels: i64,
}
