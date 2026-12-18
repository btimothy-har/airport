use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TokenRole {
    Human,
    Controller,
    Pilot,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AuthIdentity {
    pub role: TokenRole,
    pub tower_id: Option<String>,
    pub flight_id: Option<String>,
    pub terminal_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TokenRecord {
    pub token_id: String,
    pub role: TokenRole,
    pub tower_id: Option<String>,
    pub flight_id: Option<String>,
    pub terminal_key: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TokenListResponse {
    pub tokens: Vec<TokenRecord>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MintTokenRequest {
    pub role: TokenRole,
    pub tower_id: Option<String>,
    pub flight_id: Option<String>,
    pub terminal_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct MintTokenResponse {
    pub token_id: String,
    pub token_file: String,
    pub role: TokenRole,
    pub terminal_key: Option<String>,
}
