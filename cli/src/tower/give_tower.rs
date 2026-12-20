//! Server `api_version` preflight, install-folder check, and seams for `airport open tower`.

use crate::http::{HttpClient, Transport};
use crate::places::SERVER_OLDER_MESSAGE;
use crate::tower::controller_command::CONTROLLER_TEMPLATE;
use crate::{AirportError, Clock};
use airport_protocol::{API_VERSION, HealthResponse};
use std::path::Path;

/// Fail-closed check that the running server speaks at least `API_VERSION`.
/// Older servers omitting `api_version` decode to `0` and are refused with `SERVER_OLDER_MESSAGE`.
pub fn check_server_api_version<T: Transport, C: Clock>(
    admin: &HttpClient<T, C>,
) -> Result<(), AirportError> {
    match admin.request_json::<HealthResponse>("GET", "/api/v1/health", false) {
        Ok(health) if health.api_version >= API_VERSION => Ok(()),
        Ok(_) => Err(AirportError::new(SERVER_OLDER_MESSAGE)),
        Err(err) if err.status == 404 => Err(AirportError::new(SERVER_OLDER_MESSAGE)),
        Err(err) => Err(AirportError::new(err.message)),
    }
}

/// Requires an installed airport folder before touching the server or Herdr, matching `launch.rs`.
pub fn require_install_dir(install_dir: Option<&Path>) -> Result<&Path, AirportError> {
    install_dir.ok_or_else(|| {
        AirportError::new(format!(
            "cannot read {CONTROLLER_TEMPLATE}: airport is not installed"
        ))
    })
}

/// Layout-sync hook run before opening a tower.
pub fn sync_layout_seam(_herdr_home: &Path) -> Result<(), AirportError> {
    Ok(())
}

/// Post-lock hook for closing flights of earlier workspaces that are gone.
pub fn earlier_flights_sweep_seam() -> Vec<String> {
    Vec::new()
}
