//! Server `api_version` preflight, install-folder check, and seams for `airport open tower`.

use crate::auth::{airport_home, user_home as resolve_user_home};
use crate::copies::real;
use crate::herdr::{TerminalInfo, app_json};
use crate::http::{HttpClient, ServerConfig, Transport};
use crate::places::{SERVER_OLDER_MESSAGE, folder_place_key, server_plain_place_text};
use crate::run::CommandRunner;
use crate::tower::controller_command::{CONTROLLER_TEMPLATE, controller_folder};
use crate::tower::folder_claim::{
    FolderClaimError, KnownTowerEntry, ensure_folder_available, read_live_terminals,
};
use crate::tower::take_up::earlier_tower_of;
use crate::tower::tower_lock::{TOWER_LOCK_REFRESH_MS, TOWER_LOCK_STALE_MS, with_tower_lock};
use crate::tower::tower_store::TowerClient;
use crate::tower::tower_tab::{
    EnsureOutcome, FolderClaimContext, TowerTabContext, ensure_controller, ensure_tower_panes,
    fresh_space, tower_tab,
};
use crate::tower::types::AppSpace;
use crate::{AirportError, Clock, Env};
use airport_protocol::{API_VERSION, HealthResponse};
use serde::{Deserialize, Serialize};
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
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

/// Syncs `<herdr_home>/layouts/airport.json` from `main.json` (`program/install/install.ts`).
pub fn sync_layout_seam(herdr_home: &Path) -> Result<(), AirportError> {
    crate::install::layout::sync_layout(herdr_home).map(|_| ())
}

const PLAIN_TAB: &str = "omp";

#[derive(Deserialize)]
struct SpacesResponse {
    spaces: Vec<AppSpace>,
}

#[derive(Serialize)]
struct PlainTabPayload<'a> {
    space: &'a str,
    name: &'static str,
    folder: &'a str,
    argv: Vec<&'static str>,
    focus: bool,
}

fn known_map(towers: Vec<airport_protocol::Tower>) -> HashMap<String, KnownTowerEntry> {
    towers
        .into_iter()
        .map(|t| {
            (
                t.id.clone(),
                KnownTowerEntry {
                    tower: Some(t),
                    error: None,
                },
            )
        })
        .collect()
}

/// Gives a workspace its tower on request and shows its tower tab, serialized under `tower.lock`.
/// `made` creates the workspace first (`choose`) and returns its id; without it, the active
/// workspace is given a tower. `earlier_flights_sweep` runs outside the lock when `sweep` is set.
pub fn give_tower<T, C, M, S>(
    ctx: &TowerTabContext<'_>,
    store: &TowerClient<T, C>,
    restore: bool,
    made: Option<M>,
    chosen_folder: Option<&Path>,
    earlier_flights_sweep: S,
) -> Result<Option<String>, FolderClaimError>
where
    T: Transport + Clone,
    C: Clock + Clone,
    M: FnOnce() -> Result<String, FolderClaimError>,
    S: FnOnce() -> Vec<String>,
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
    let (said, sweep) = locked.expect("Ok(Some) when locked_err is None");
    if !sweep {
        return Ok(said);
    }
    let closing_errors = earlier_flights_sweep();
    let mut lines = Vec::new();
    if let Some(msg) = said {
        lines.push(msg);
    }
    lines.extend(closing_errors);
    Ok((!lines.is_empty()).then(|| lines.join("\n")))
}

fn give_tower_locked<T, C, M>(
    ctx: &TowerTabContext<'_>,
    store: &TowerClient<T, C>,
    restore: bool,
    made: Option<M>,
    chosen_folder: Option<&Path>,
) -> Result<(Option<String>, bool), FolderClaimError>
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
            None,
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

    let known = known_map(store.list_towers()?);
    let listed: HashSet<String> = resp.spaces.iter().map(|s| s.id.clone()).collect();
    let existing = known.get(&space.id).and_then(|e| e.tower.as_ref());
    let earlier = if existing.is_some() {
        None
    } else {
        earlier_tower_of(ctx.runner, space, &known, &listed)
    };

    if existing.is_none() && earlier.is_none() {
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
            return Ok((Some(said), false));
        }
    }

    let claim_ctx = FolderClaimContext::new(&resp.spaces, &known, &read_live);
    let needs_restore = restore || existing.and_then(|t| t.controller.as_ref()).is_none();
    let outcome = ensure_controller(
        ctx,
        store,
        space,
        needs_restore,
        &listed,
        earlier.as_deref(),
        Some(&claim_ctx),
    )?;
    let tower = store.load_tower(&space.id)?;
    let Some(ctrl) = tower.as_ref().and_then(|t| t.controller.as_ref()) else {
        return Ok((None, false));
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
    Ok((said, true))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn run_open_tower_with<T, C, L, S>(
    install_dir: Option<&Path>,
    home: &Path,
    user_home: &Path,
    make_store: impl FnOnce() -> Result<TowerClient<T, C>, AirportError>,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
    layout_sync: L,
    sweep: S,
) -> Result<Vec<String>, AirportError>
where
    T: Transport + Clone,
    C: Clock + Clone,
    L: FnOnce(&Path) -> Result<(), AirportError>,
    S: FnOnce() -> Vec<String>,
{
    let install = require_install_dir(install_dir)?;
    let layout_error = install
        .parent()
        .and_then(|herdr_home| layout_sync(herdr_home).err())
        .map(|err| format!("layout: {}", err.message));

    let store = make_store()?;
    check_server_api_version(store.admin_client())?;
    let ctx = TowerTabContext {
        install,
        home,
        user_home,
        runner,
        clock,
    };
    let said = give_tower(
        &ctx,
        &store,
        true,
        None::<fn() -> Result<String, FolderClaimError>>,
        None,
        sweep,
    )?;
    let mut lines = Vec::new();
    if let Some(msg) = said {
        lines.push(msg);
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
    user_home_override: Option<&Path>,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
) -> Result<Vec<String>, AirportError> {
    let home = airport_home(env)?;
    let user_home = match user_home_override {
        Some(dir) => dir.to_path_buf(),
        None => resolve_user_home(env)?,
    };
    run_open_tower_with(
        install_dir,
        &home,
        &user_home,
        || {
            let cfg = ServerConfig::require_from_env(env)?;
            TowerClient::from_config(&cfg, env)
        },
        runner,
        clock,
        sync_layout_seam,
        || crate::tower::earlier_flights::close_earlier_flights(env, runner, clock),
    )
}

/// Runs `give_tower` for `airport choose` on a picked `folder`, using `make_space` only after
/// folder/claim pre-checks pass.
pub fn run_choose_give_tower(
    env: &dyn Env,
    install_dir: Option<&Path>,
    user_home: &Path,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
    folder: &str,
    make_space: &mut dyn FnMut() -> Result<String, AirportError>,
) -> Result<Option<String>, FolderClaimError> {
    let install = require_install_dir(install_dir)?;
    sync_layout_seam(install)?;
    let home = airport_home(env)?;
    let cfg = ServerConfig::require_from_env(env)?;
    let store = TowerClient::from_config(&cfg, env)?;
    check_server_api_version(store.admin_client())?;
    let ctx = TowerTabContext {
        install,
        home: &home,
        user_home,
        runner,
        clock,
    };
    give_tower(
        &ctx,
        &store,
        false,
        Some(|| make_space().map_err(FolderClaimError::from)),
        Some(Path::new(folder)),
        crate::status::close_earlier_flights_seam,
    )
}

pub fn has_saved_controller(env: &dyn Env, space_id: &str) -> bool {
    let Ok(cfg) = ServerConfig::require_from_env(env) else {
        return false;
    };
    let Ok(store) = TowerClient::from_config(&cfg, env) else {
        return false;
    };
    store
        .load_tower(space_id)
        .ok()
        .flatten()
        .and_then(|t| t.controller)
        .is_some()
}
