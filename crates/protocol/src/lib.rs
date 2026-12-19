use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ErrorResponse {
    pub error: String,
    pub message: String,
}

pub const API_VERSION: u32 = 1;

fn unknown_commit() -> String {
    "unknown".into()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct HealthResponse {
    pub status: String,
    /// The commit the server was compiled from, or `unknown` when the build did not say.
    #[serde(default = "unknown_commit")]
    #[cfg_attr(feature = "openapi", schema(required = true))]
    pub commit: String,
    /// Monotonic HTTP API version, incremented when callers need a new server capability.
    #[serde(default)]
    #[cfg_attr(feature = "openapi", schema(required = true))]
    pub api_version: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlaceSettings {
    pub folder: String,
    pub worktree_folder: Option<String>,
    pub extra_paths: Vec<String>,
    pub setup_command: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PatchPlaceSettingsRequest {
    pub folder: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_folder: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear_worktree_folder: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_paths: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup_command: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clear_setup_command: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct PlaceSettingsListResponse {
    pub places: Vec<PlaceSettings>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ResolvePlaceSettingsResponse {
    pub place: Option<PlaceSettings>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ScratchpadEntry {
    pub id: i64,
    pub tower_id: String,
    #[cfg_attr(feature = "openapi", schema(min_length = 1, max_length = 1000))]
    pub text: String,
    pub at: i64,
    pub standing_rule: bool,
    pub struck_at: Option<i64>,
    #[cfg_attr(feature = "openapi", schema(max_length = 200))]
    pub reason: Option<String>,
    #[cfg_attr(feature = "openapi", schema(max_length = 3000))]
    pub evidence: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "openapi", derive(utoipa::ToSchema))]
pub struct ScratchpadListResponse {
    pub entries: Vec<ScratchpadEntry>,
    pub more: i64,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn health_response_decodes_older_body_without_commit_or_api_version() {
        let parsed: HealthResponse =
            serde_json::from_str(r#"{"status":"ok"}"#).expect("decode legacy health body");
        assert_eq!(parsed.status, "ok");
        assert_eq!(parsed.commit, "unknown");
        assert_eq!(parsed.api_version, 0);
    }
}
