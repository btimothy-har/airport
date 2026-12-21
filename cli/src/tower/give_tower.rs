//! Server `api_version` preflight, install-folder check, and seams for `airport open tower`.

use crate::AirportError;
use crate::herdr::{TerminalInfo, app_json};
use crate::http::{HttpClient, RetryPolicy, ServerConfig, Transport, UreqTransport};
use crate::places::SERVER_OLDER_MESSAGE;
use crate::tower::controller_command::controller_folder;
use crate::tower::folder_claim::{FolderClaimError, ensure_folder_available, read_live_terminals};
use crate::tower::tower_lock::{TOWER_LOCK_REFRESH_MS, TOWER_LOCK_STALE_MS, with_tower_lock};
use crate::tower::tower_store::TowerClient;
use crate::tower::tower_tab::{
    EnsureOutcome, FolderClaimContext, TowerTabContext, ensure_controller, ensure_tower_panes,
    fresh_space, known_map, tower_tab,
};
use airport_machine::claims::folder_place_key;
use airport_machine::controller::CONTROLLER_TEMPLATE;
use airport_machine::copies::real;
use airport_machine::herdr_app::SpacesResponse;
use airport_machine::repo::server_plain_place_text;
use airport_machine::{Clock, Env, SystemClock};
use airport_protocol::{API_VERSION, HealthResponse, OpenTowerRequest, OpenTowerResponse};
use serde::Serialize;
use std::cell::OnceCell;
use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

const OPEN_TOWER_TIMEOUT: Duration = Duration::from_secs(120);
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

/// Syncs `<herdr_home>/layouts/airport.json` from `main.json`.
pub fn sync_layout_seam(herdr_home: &Path) -> Result<(), AirportError> {
    crate::install::layout::sync_layout(herdr_home).map(|_| ())
}

const PLAIN_TAB: &str = "omp";

#[derive(Serialize)]
struct PlainTabPayload<'a> {
    space: &'a str,
    name: &'static str,
    folder: &'a str,
    argv: Vec<&'static str>,
    focus: bool,
}

/// Gives a workspace its tower on request and shows its tower tab, serialized under `tower.lock`.
/// `made` creates the workspace first (`choose`) and returns its id; without it, the active
/// workspace is given a tower.
pub fn give_tower<T, C, M>(
    ctx: &TowerTabContext<'_>,
    store: &TowerClient<T, C>,
    restore: bool,
    made: Option<M>,
    chosen_folder: Option<&Path>,
) -> Result<Option<String>, FolderClaimError>
where
    T: Transport + Clone,
    C: Clock + Clone,
    M: FnOnce() -> Result<String, FolderClaimError>,
{
    let mut locked_err: Option<FolderClaimError> = None;
    let locked = with_tower_lock(
        ctx.home,
        ctx.clock,
        TOWER_LOCK_STALE_MS,
        TOWER_LOCK_REFRESH_MS,
        || match give_tower_locked(ctx, store, restore, made, chosen_folder) {
            Ok(outcome) => Ok(Some(outcome)),
            Err(err) => {
                locked_err = Some(err);
                Ok(None)
            }
        },
    )?;
    if let Some(err) = locked_err {
        return Err(err);
    }
    Ok(locked.expect("Ok(Some) when locked_err is None"))
}

fn give_tower_locked<T, C, M>(
    ctx: &TowerTabContext<'_>,
    store: &TowerClient<T, C>,
    restore: bool,
    made: Option<M>,
    chosen_folder: Option<&Path>,
) -> Result<Option<String>, FolderClaimError>
where
    T: Transport + Clone,
    C: Clock + Clone,
    M: FnOnce() -> Result<String, FolderClaimError>,
{
    let live_cell: OnceCell<Option<HashMap<String, TerminalInfo>>> = OnceCell::new();
    let read_live = || {
        live_cell
            .get_or_init(|| read_live_terminals(ctx.runner))
            .clone()
    };
    let read_live_ref: &dyn Fn() -> Option<HashMap<String, TerminalInfo>> = &read_live;

    if let Some(folder) = chosen_folder {
        let before: SpacesResponse = app_json(ctx.runner, &["ls"]).map_err(AirportError::from)?;
        let before_known = known_map(store.list_towers()?);
        ensure_folder_available(
            store.admin_client(),
            &folder_place_key(folder),
            None,
            &before.spaces,
            &before_known,
            read_live_ref,
            ctx.clock.epoch_ms(),
        )?;
    }

    let id = match made {
        Some(f) => Some(f()?),
        None => None,
    };
    let resp: SpacesResponse = app_json(ctx.runner, &["ls"]).map_err(AirportError::from)?;
    let space = match id.as_deref() {
        None => resp.spaces.iter().find(|s| s.active),
        Some(target) => resp.spaces.iter().find(|s| s.id == target),
    }
    .ok_or_else(|| {
        let msg = match id.as_deref() {
            None => "open tower needs a workspace".to_string(),
            Some(target) => format!("the new workspace {target} is not listed"),
        };
        AirportError::new(msg)
    })?;
    if !space.is_local_machine() {
        return Err(AirportError::new("a workspace on another machine gets no tower").into());
    }

    let known = known_map(store.find_tower_by_place(&folder_place_key(Path::new(&space.folder)))?);
    let existing = known.values().find_map(|entry| entry.tower.as_ref());
    if existing.is_none() {
        let cf = controller_folder(ctx.runner, ctx.user_home, space, None)?;
        if cf.repo.is_none() {
            if !space.tabs.iter().any(|t| t.name == PLAIN_TAB) {
                let mut argv = vec!["omp"];
                if Path::new(&cf.folder) == real(ctx.user_home) {
                    argv.push("--allow-home");
                }
                let payload = serde_json::to_string(&PlainTabPayload {
                    space: &space.id,
                    name: PLAIN_TAB,
                    folder: &cf.folder,
                    argv,
                    focus: true,
                })
                .map_err(|e| FolderClaimError::other(e.to_string()))?;
                let _: serde_json::Value = app_json(ctx.runner, &["do", "tab.new", &payload])
                    .map_err(AirportError::from)?;
            }
            let said = format!(
                "{} A plain omp session is open there.",
                server_plain_place_text(Path::new(&cf.folder))
            );
            return Ok(Some(said));
        }
    }

    let mut claim_ctx = FolderClaimContext::new(&resp.spaces, &known, &read_live);
    claim_ctx.place_tower = Some(existing);
    let outcome = ensure_controller(ctx, store, space, restore, Some(&claim_ctx))?;
    let tower = crate::ops::resolve_tower_for_workspace(store.admin_client(), &space.id)?;
    let Some(ctrl) = tower.as_ref().and_then(|t| t.controller.as_ref()) else {
        return Ok(None);
    };
    if outcome != EnsureOutcome::Created && restore {
        ensure_tower_panes(ctx.runner, ctrl, space)?;
    }
    let shown = if outcome == EnsureOutcome::Created {
        fresh_space(ctx.runner, &space.id)?
    } else {
        space.clone()
    };
    let (_, pane) = tower_tab(&shown, ctrl)?;
    let focus_payload = serde_json::json!({ "pane": pane }).to_string();
    let _: serde_json::Value =
        app_json(ctx.runner, &["do", "pane.focus", &focus_payload]).map_err(AirportError::from)?;
    let said = (outcome == EnsureOutcome::Starting)
        .then(|| "the controller is still starting: try again in a few seconds".to_string());
    Ok(said)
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
