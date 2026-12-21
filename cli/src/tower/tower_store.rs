//! Read-only HTTP client for listing towers and flights (used by `install` / `old_files`).

use crate::AirportError;
use crate::http::{BaseUrl, HttpClient, RetryPolicy, ServerConfig, Transport, UreqTransport};
use crate::tower::folder_claim::FolderClaimError;
use airport_machine::text::encode_segment;
use airport_machine::{Clock, Env, SystemClock};
use airport_protocol::{FlightListResponse, FlightRecord, Tower, TowerListResponse};
use std::path::PathBuf;

/// Concrete HTTP client for listing towers and flights, generic over `Transport` and `Clock`
/// so unit tests inject a fake `Transport` without any extra trait layer.
pub struct TowerClient<T = UreqTransport, C = SystemClock> {
    admin: HttpClient<T, C>,
}

impl TowerClient<UreqTransport, SystemClock> {
    pub fn from_config_or_caller(cfg: &ServerConfig, env: &dyn Env) -> Result<Self, AirportError> {
        Ok(Self {
            admin: cfg.caller_client(env, "")?,
        })
    }
}

impl<T: Transport + Clone, C: Clock + Clone> TowerClient<T, C> {
    pub fn with_parts(
        transport: T,
        clock: C,
        base_url: BaseUrl,
        admin_token: Option<PathBuf>,
        retry: RetryPolicy,
    ) -> Self {
        Self {
            admin: HttpClient::with_parts(transport, clock, base_url, admin_token, retry),
        }
    }

    pub fn list_towers(&self) -> Result<Vec<Tower>, FolderClaimError> {
        let resp: TowerListResponse = self.admin.request_json("GET", "/api/v1/towers", true)?;
        Ok(resp.towers)
    }

    pub fn list_flights(&self, space: &str) -> Result<Vec<FlightRecord>, FolderClaimError> {
        let path = format!("/api/v1/towers/{}/flights", encode_segment(space));
        let resp: FlightListResponse = self.admin.request_json("GET", &path, true)?;
        Ok(resp.flights)
    }
}
