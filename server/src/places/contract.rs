pub use airport_protocol::{
    PatchPlaceSettingsRequest, PlaceSettings, PlaceSettingsListResponse,
    ResolvePlaceSettingsResponse,
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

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
