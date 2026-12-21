//! Thin HTTP calls and local layout sync for `airport open tower` and `airport choose`.

use crate::AirportError;
use crate::http::{HttpClient, RetryPolicy, ServerConfig, Transport, UreqTransport};
use airport_machine::controller::CONTROLLER_TEMPLATE;
use airport_machine::{Clock, Env, SystemClock};
use airport_protocol::{OpenTowerRequest, OpenTowerResponse};
use std::path::Path;
use std::time::Duration;

const OPEN_TOWER_TIMEOUT: Duration = Duration::from_secs(120);

/// Requires an installed airport folder before touching the server or Herdr, matching `launch.rs`.
pub fn require_install_dir(install_dir: Option<&Path>) -> Result<&Path, AirportError> {
    install_dir.ok_or_else(|| {
        AirportError::new(format!(
            "cannot read {CONTROLLER_TEMPLATE}: airport is not installed"
        ))
    })
}

/// Syncs `<herdr_home>/layouts/airport.json` from `main.json`.
pub fn sync_layout_seam(herdr_home: &Path) -> Result<(), AirportError> {
    crate::install::layout::sync_layout(herdr_home).map(|_| ())
}

fn open_tower_client(env: &dyn Env) -> Result<HttpClient, AirportError> {
    let cfg = ServerConfig::require_from_env(env)?;
    let base = cfg.admin_client(env)?;
    Ok(HttpClient::with_parts(
        UreqTransport::with_timeouts(Duration::from_secs(5), OPEN_TOWER_TIMEOUT),
        SystemClock,
        cfg.base_url(),
        base.token_file().map(Path::to_path_buf),
        RetryPolicy::default(),
    ))
}

pub(crate) fn post_open_tower<T: Transport, C: Clock>(
    client: &HttpClient<T, C>,
    req: &OpenTowerRequest,
) -> Result<OpenTowerResponse, AirportError> {
    client
        .post_json("/api/v1/machine/towers/open", req, true)
        .map_err(|err| AirportError::new(err.message))
}

pub(crate) fn run_open_tower_with<T, C, L>(
    install_dir: Option<&Path>,
    make_client: impl FnOnce() -> Result<HttpClient<T, C>, AirportError>,
    layout_sync: L,
) -> Result<Vec<String>, AirportError>
where
    T: Transport,
    C: Clock,
    L: FnOnce(&Path) -> Result<(), AirportError>,
{
    let install = require_install_dir(install_dir)?;
    let layout_error = install
        .parent()
        .and_then(|herdr_home| layout_sync(herdr_home).err())
        .map(|err| format!("layout: {}", err.message));

    let client = make_client()?;
    let resp = post_open_tower(&client, &OpenTowerRequest::default())?;
    let mut lines = Vec::new();
    if !resp.text.is_empty() {
        lines.push(resp.text);
    }
    if let Some(err) = layout_error {
        lines.push(err);
    }
    Ok(if lines.is_empty() {
        Vec::new()
    } else {
        vec![lines.join("\n")]
    })
}

pub fn run_open_tower(
    env: &dyn Env,
    install_dir: Option<&Path>,
) -> Result<Vec<String>, AirportError> {
    run_open_tower_with(install_dir, || open_tower_client(env), sync_layout_seam)
}

pub(crate) fn run_choose_open_tower_with<T: Transport, C: Clock>(
    make_client: impl FnOnce() -> Result<HttpClient<T, C>, AirportError>,
    folder: &str,
) -> Result<Option<String>, AirportError> {
    let client = make_client()?;
    let req = OpenTowerRequest {
        folder: Some(folder.to_string()),
        restore: false,
    };
    let resp = post_open_tower(&client, &req)?;
    Ok((!resp.text.is_empty()).then_some(resp.text))
}

pub fn run_choose_open_tower(env: &dyn Env, folder: &str) -> Result<Option<String>, AirportError> {
    run_choose_open_tower_with(|| open_tower_client(env), folder)
}
