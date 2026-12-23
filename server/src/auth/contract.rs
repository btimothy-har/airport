use airport_protocol::{AgentId, Callsign, FlightId};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

pub use airport_protocol::{MintTokenRequest, MintTokenResponse, TokenRole};

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct AuthIdentity {
    pub role: TokenRole,
    pub agent_id: Option<AgentId>,
    pub tower_id: Option<String>,
    pub flight_id: Option<FlightId>,
    pub flight_callsign: Option<Callsign>,
    pub terminal_key: Option<String>,
}

impl AuthIdentity {
    pub fn callsign(&self) -> Option<&str> {
        self.flight_callsign.as_ref().map(Callsign::as_str)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TokenRecord {
    pub token_id: String,
    pub role: TokenRole,
    pub agent_id: Option<AgentId>,
    pub tower_id: Option<String>,
    pub flight_id: Option<FlightId>,
    pub flight_callsign: Option<Callsign>,
    pub terminal_key: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, ToSchema)]
pub struct TokenListResponse {
    pub tokens: Vec<TokenRecord>,
}
