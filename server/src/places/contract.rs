use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct PlaceSettings {
    pub folder: String,
    pub worktree_folder: Option<String>,
    pub extra_paths: Vec<String>,
    pub setup_command: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PutPlaceSettingsRequest {
    pub folder: String,
    #[serde(default)]
    pub worktree_folder: Option<String>,
    #[serde(default)]
    pub extra_paths: Vec<String>,
    #[serde(default)]
    pub setup_command: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct PlaceSettingsListResponse {
    pub places: Vec<PlaceSettings>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct ResolvePlaceSettingsResponse {
    pub place: Option<PlaceSettings>,
}
