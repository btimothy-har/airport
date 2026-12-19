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
