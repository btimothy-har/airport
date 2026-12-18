use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MessageBoardAuthorKind {
    Controller,
    Pilot,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MessageBoardPost {
    pub id: i64,
    pub topic_id: i64,
    pub author_kind: MessageBoardAuthorKind,
    pub author: String,
    #[schema(min_length = 1, max_length = 8000)]
    pub text: String,
    pub mentions: Vec<String>,
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MessageBoardTopicSummary {
    pub id: i64,
    pub tower_id: String,
    #[schema(min_length = 1, max_length = 120)]
    pub title: String,
    pub ticket_id: Option<i64>,
    pub post_count: i64,
    pub last_post_at: i64,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MessageBoardTopicListResponse {
    pub topics: Vec<MessageBoardTopicSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MessageBoardTopicView {
    pub id: i64,
    pub tower_id: String,
    #[schema(min_length = 1, max_length = 120)]
    pub title: String,
    pub ticket_id: Option<i64>,
    pub created_at: i64,
    pub posts: Vec<MessageBoardPost>,
    pub subscribers: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreateMessageBoardTopicRequest {
    #[schema(min_length = 1, max_length = 120)]
    pub title: String,
    #[schema(min_length = 1, max_length = 8000)]
    pub text: String,
    #[serde(default)]
    pub ticket_id: Option<i64>,
    #[serde(default)]
    pub mentions: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PostMessageBoardMessageRequest {
    #[schema(min_length = 1, max_length = 8000)]
    pub text: String,
    #[serde(default)]
    pub mentions: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MessageBoardTopicEventData {
    pub topic_id: i64,
    pub tower_id: String,
}
/// Count-only notification emitted when a post is added; carries no post text.
#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MessageBoardPostEventData {
    pub tower_id: String,
    pub topic_id: i64,
    pub post_id: i64,
    pub post_count: i64,
}
