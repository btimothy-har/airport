pub use airport_protocol::{ScratchpadEntry, ScratchpadListResponse};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct CreateScratchpadEntryRequest {
    /// Optional explicit entry ID for the one-off importer so existing numbers survive.
    #[serde(default)]
    #[schema(minimum = 1)]
    pub id: Option<i64>,
    #[schema(min_length = 1, max_length = 1000)]
    pub text: String,
    pub standing_rule: bool,
    #[serde(default)]
    #[schema(min_length = 1, max_length = 3000)]
    pub evidence: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct StrikeScratchpadEntryRequest {
    #[schema(min_length = 1, max_length = 200)]
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TakeUpScratchpadRequest {
    pub from_tower_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TakeUpScratchpadResponse {
    pub moved: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ScratchpadEventData {
    pub tower_id: String,
    pub entry_id: i64,
}
