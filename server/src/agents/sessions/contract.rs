use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

pub use airport_protocol::{SessionListResponse, SessionRecord};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct RegisterSessionRequest {
    pub key: String,
    pub terminal: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct UpdateSessionRequest {
    pub terminal: String,
    #[serde(default)]
    pub worktree: Option<String>,
    #[serde(default)]
    pub omp_session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TakeUpControllerRequest {
    pub from_tower_id: String,
}
