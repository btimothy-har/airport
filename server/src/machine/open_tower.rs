//! `POST /api/v1/machine/towers/open`.

use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::machine::controller_checkout::{abort_fresh_checkout, ensure_checkout_on_disk};
use crate::machine::live::read_live_terminals;
use crate::machine::open_tower_claims::{OpenError, ensure_folder_available};
use crate::machine::open_tower_tab::{
    ControllerStep, EnsureOutcome, ensure_controller, ensure_tower_panes, fresh_space,
    resolve_space_folder, run_blocking_app, tower_tab,
};
use crate::routes::AppState;
use crate::store::now_ms;
use airport_machine::claims::{folder_place_key, server_place_key};
use airport_machine::copies::real;
use airport_machine::herdr_app::{AppSpace, focus_pane, list_spaces, new_space, new_tab};
use airport_machine::repo::server_plain_place_text;
use airport_machine::run::SystemRunner;
use airport_machine::{HerdrClient, Terminal};
use airport_protocol::{CreateTowerRequest, OpenTowerRequest, OpenTowerResponse, Tower};
use axum::Json;
use axum::extract::{State, rejection::JsonRejection};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use std::collections::HashMap;
use std::path::Path;

const PLAIN_TAB: &str = "omp";

fn known_map(towers: Vec<Tower>) -> HashMap<String, Tower> {
    towers.into_iter().map(|t| (t.id.clone(), t)).collect()
}

async fn validate_chosen_folder(raw: Option<&str>) -> Result<Option<String>, OpenError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let folder = raw.trim();
    if folder.is_empty() || !Path::new(folder).is_absolute() {
        return Err(OpenError::BadRequest(
            "folder must be an absolute path".into(),
        ));
    }
    let folder_path = std::path::PathBuf::from(folder);
    let is_dir = tokio::task::spawn_blocking(move || {
        std::fs::metadata(&folder_path)
            .map(|m| m.is_dir())
            .unwrap_or(false)
    })
    .await
    .map_err(|e| OpenError::Internal(format!("check folder task failed: {e}")))?;
    if !is_dir {
        return Err(OpenError::BadRequest(format!(
            "folder is not an existing directory: {folder}"
        )));
    }
    Ok(Some(folder.to_string()))
}

enum Phase1Outcome {
    Done(OpenTowerResponse),
    Ready {
        space_id: String,
        tower: Box<Tower>,
        spaces: Vec<AppSpace>,
        live: HashMap<String, Terminal>,
    },
}

async fn resolve_initial_place_key(
    state: &AppState,
    chosen_folder: Option<&str>,
) -> Result<String, OpenError> {
    let _ = read_live_terminals(state).map_err(|_| OpenError::HerdrUnavailable(None))?;
    if let Some(folder) = chosen_folder {
        return Ok(folder_place_key(Path::new(folder)));
    }
    let spaces = run_blocking_app(state, |env| list_spaces(&SystemRunner, env)).await?;
    let space = spaces
        .iter()
        .find(|s| s.active)
        .ok_or_else(|| OpenError::BadRequest("open tower needs a workspace".into()))?;
    if !space.is_local_machine() {
        return Err(OpenError::BadRequest(
            "a workspace on another machine gets no tower".into(),
        ));
    }
    Ok(folder_place_key(Path::new(&space.folder)))
}

async fn open_plain_omp(
    state: &AppState,
    user_home: &Path,
    space: &AppSpace,
    folder: &str,
) -> Result<OpenTowerResponse, OpenError> {
    if !space.tabs.iter().any(|t| t.name == PLAIN_TAB) {
        let mut argv = vec!["omp".to_string()];
        if Path::new(folder) == real(user_home) {
            argv.push("--allow-home".to_string());
        }
        let ws = space.id.clone();
        let folder_s = folder.to_string();
        run_blocking_app(state, move |env| {
            new_tab(&SystemRunner, env, &ws, PLAIN_TAB, &folder_s, &argv, true)
        })
        .await?;
    }
    Ok(OpenTowerResponse {
        tower_id: None,
        workspace_id: Some(space.id.clone()),
        terminal: None,
        created: false,
        plain_omp: true,
        text: format!(
            "{} A plain omp session is open there.",
            server_plain_place_text(Path::new(folder))
        ),
    })
}

async fn phase1_prepare_tower(
    state: &AppState,
    client: &HerdrClient,
    user_home: &Path,
    chosen_folder: Option<&str>,
    locked_key: &str,
    made_space: &mut Option<String>,
) -> Result<Phase1Outcome, OpenError> {
    let live = read_live_terminals(state).map_err(|_| OpenError::HerdrUnavailable(None))?;
    if let Some(folder) = chosen_folder {
        let before = run_blocking_app(state, |env| list_spaces(&SystemRunner, env)).await?;
        let before_known = known_map(state.store.list_towers(None, None)?);
        ensure_folder_available(
            state,
            &folder_place_key(Path::new(folder)),
            None,
            &before,
            &before_known,
            &live,
            now_ms(),
        )?;
        let folder_s = folder.to_string();
        let created_ws =
            run_blocking_app(state, move |env| new_space(&SystemRunner, env, &folder_s)).await?;
        *made_space = Some(created_ws);
    }

    let spaces = run_blocking_app(state, |env| list_spaces(&SystemRunner, env)).await?;
    let target_ws = made_space.as_deref();
    let space = match target_ws {
        None => spaces.iter().find(|s| s.active),
        Some(target) => spaces.iter().find(|s| s.id == target),
    }
    .ok_or_else(|| {
        let msg = match target_ws {
            None => "open tower needs a workspace".to_string(),
            Some(target) => format!("the new workspace {target} is not listed"),
        };
        OpenError::BadRequest(msg)
    })?;

    if !space.is_local_machine() {
        return Err(OpenError::BadRequest(
            "a workspace on another machine gets no tower".into(),
        ));
    }

    let place_key = folder_place_key(Path::new(&space.folder));
    if chosen_folder.is_none() && place_key != locked_key {
        return Err(OpenError::Conflict(
            "the active workspace changed: try again".into(),
        ));
    }
    let existing = state
        .store
        .list_towers(Some(&place_key), None)?
        .into_iter()
        .next();
    let known = known_map(state.store.list_towers(None, None)?);
    let tower = match existing {
        Some(t) => {
            if t.repo.is_some()
                && (t.workspace_id.as_deref() != Some(space.id.as_str()) || t.controller.is_none())
            {
                ensure_folder_available(
                    state,
                    &server_place_key(&t),
                    Some(&space.id),
                    &spaces,
                    &known,
                    &live,
                    now_ms(),
                )?;
            }
            t
        }
        None => {
            let cf = resolve_space_folder(client, user_home, space, None).await?;
            if cf.repo.is_none() {
                let resp = open_plain_omp(state, user_home, space, &cf.folder).await?;
                return Ok(Phase1Outcome::Done(resp));
            }
            ensure_folder_available(
                state,
                &place_key,
                Some(&space.id),
                &spaces,
                &known,
                &live,
                now_ms(),
            )?;
            state.store.create_tower(
                CreateTowerRequest {
                    place_key,
                    label: Some(cf.label),
                    reports_enabled: None,
                    workspace_id: None,
                    space_folder: None,
                    repo: cf.repo,
                    controller: None,
                },
                &state.events_tx,
            )?
        }
    };
    let space_id = space.id.clone();
    Ok(Phase1Outcome::Ready {
        space_id,
        tower: Box::new(tower),
        spaces,
        live,
    })
}

#[allow(clippy::too_many_arguments)]
async fn finish_open_in_space(
    state: &AppState,
    client: &HerdrClient,
    user_home: &Path,
    space_id: &str,
    tower: Tower,
    spaces: &[AppSpace],
    live: &HashMap<String, Terminal>,
    restore: bool,
    checkout_ready: bool,
) -> Result<Option<OpenTowerResponse>, OpenError> {
    let space = spaces
        .iter()
        .find(|s| s.id == space_id)
        .ok_or_else(|| OpenError::HerdrApp(format!("the workspace {space_id} is not listed")))?;
    let known = known_map(state.store.list_towers(None, None)?);
    let (outcome, tower) = match ensure_controller(
        state,
        client,
        user_home,
        space,
        spaces,
        tower,
        &known,
        live,
        restore,
        checkout_ready,
    )
    .await?
    {
        ControllerStep::NeedsCheckout => return Ok(None),
        ControllerStep::Done(outcome, tower) => (outcome, *tower),
    };
    let Some(ctrl) = tower.controller.as_ref() else {
        return Ok(Some(OpenTowerResponse {
            tower_id: Some(tower.id),
            workspace_id: Some(space.id.clone()),
            terminal: None,
            created: false,
            plain_omp: false,
            text: String::new(),
        }));
    };
    if outcome != EnsureOutcome::Created && restore {
        ensure_tower_panes(state, ctrl, space).await?;
    }
    let shown = if outcome == EnsureOutcome::Created {
        fresh_space(state, &space.id).await?
    } else {
        space.clone()
    };
    let (_, pane) = tower_tab(&shown, ctrl)?;
    let pane_s = pane.to_string();
    run_blocking_app(state, move |env| focus_pane(&SystemRunner, env, &pane_s)).await?;

    let text = if outcome == EnsureOutcome::Starting {
        "the controller is still starting: try again in a few seconds".to_string()
    } else {
        String::new()
    };
    Ok(Some(OpenTowerResponse {
        tower_id: Some(tower.id),
        workspace_id: Some(space.id.clone()),
        terminal: Some(ctrl.terminal.clone()),
        created: outcome == EnsureOutcome::Created,
        plain_omp: false,
        text,
    }))
}

async fn run_open_tower(
    state: &AppState,
    chosen_folder: Option<String>,
    restore: bool,
) -> Result<OpenTowerResponse, OpenError> {
    let place_key = resolve_initial_place_key(state, chosen_folder.as_deref()).await?;
    let _place_guard = state.machine.place_lock(&place_key).lock_owned().await;
    let client = state.machine.herdr_client()?;
    let user_home = state
        .machine
        .user_home
        .as_deref()
        .ok_or_else(|| OpenError::Internal("cannot locate user home directory".into()))?;

    let mut made_space: Option<String> = None;
    let result = run_open_tower_phases(
        state,
        &client,
        user_home,
        chosen_folder.as_deref(),
        &place_key,
        restore,
        &mut made_space,
    )
    .await;
    match result {
        Ok(resp) => Ok(resp),
        Err(err) => {
            if let Some(space_id) = made_space
                && !err.is_folder_claimed()
            {
                let has_ctrl = state
                    .store
                    .list_towers(None, Some(&space_id))?
                    .into_iter()
                    .next()
                    .and_then(|t| t.controller)
                    .is_some();
                let layout = if has_ctrl {
                    "made with an incomplete tower layout"
                } else {
                    "made without its tower"
                };
                let wrapped = format!(
                    "{}; the workspace {space_id} was {layout}: run airport open tower in it",
                    err.message()
                );
                return Err(err.with_message(wrapped));
            }
            Err(err)
        }
    }
}

#[allow(clippy::too_many_arguments)]
async fn run_open_tower_phases(
    state: &AppState,
    client: &HerdrClient,
    user_home: &Path,
    chosen_folder: Option<&str>,
    locked_key: &str,
    restore: bool,
    made_space: &mut Option<String>,
) -> Result<OpenTowerResponse, OpenError> {
    // Phase 1: place_lock -> open_tower_lock; lookup/create tower, finish non-repo and focus/adopt/starting opens here.
    let open_lock = state.machine.open_tower_lock().lock_owned().await;
    let (space_id, tower, spaces, live) = match phase1_prepare_tower(
        state,
        client,
        user_home,
        chosen_folder,
        locked_key,
        made_space,
    )
    .await?
    {
        Phase1Outcome::Done(resp) => return Ok(resp),
        Phase1Outcome::Ready {
            space_id,
            tower,
            spaces,
            live,
        } => (space_id, *tower, spaces, live),
    };
    if let Some(resp) = finish_open_in_space(
        state,
        client,
        user_home,
        &space_id,
        tower.clone(),
        &spaces,
        &live,
        restore,
        tower.repo.is_none(),
    )
    .await?
    {
        return Ok(resp);
    }
    drop(open_lock);

    // Phase 2: place_lock -> tower_lock (open_tower_lock NOT held while git/setup_command runs).
    let ensured = {
        let _tower_guard = state.machine.tower_lock(&tower.id).lock_owned().await;
        ensure_checkout_on_disk(state, &tower).await?
    };

    // Phase 3: place_lock -> open_tower_lock; verify still active, persist path, claim, launch.
    let open_lock = state.machine.open_tower_lock().lock_owned().await;
    let mut tower = match state.store.get_tower(&tower.id)? {
        Some(t) if t.ended_at.is_none() => t,
        _ => {
            drop(open_lock);
            if matches!(ensured, Some((_, true))) {
                abort_fresh_checkout(state, &tower).await;
            }
            return Err(OpenError::Conflict(
                "tower was ended while preparing its checkout".into(),
            ));
        }
    };
    if let Some((checkout_path, _)) = ensured {
        let path_str = checkout_path.to_string_lossy().into_owned();
        if tower.controller_checkout_path.as_deref() != Some(path_str.as_str()) {
            tower = crate::agents::towers::checkout_store::set_controller_checkout_path(
                &state.store,
                &tower.id,
                &path_str,
            )?;
        }
    }
    let live = read_live_terminals(state).map_err(|_| OpenError::HerdrUnavailable(None))?;
    let spaces = run_blocking_app(state, |env| list_spaces(&SystemRunner, env)).await?;
    let resp = finish_open_in_space(
        state, client, user_home, &space_id, tower, &spaces, &live, restore, true,
    )
    .await?
    .ok_or_else(|| {
        OpenError::Internal("controller open unexpectedly requested checkout twice".into())
    });
    drop(open_lock);
    resp
}

pub async fn open_tower(
    State(state): State<AppState>,
    auth: AuthUser,
    payload: Result<Json<OpenTowerRequest>, JsonRejection>,
) -> Response {
    if auth.identity.role != TokenRole::Human {
        return api_error(StatusCode::FORBIDDEN, "forbidden", "human token required");
    }
    let Json(req) = match payload {
        Ok(v) => v,
        Err(err) => return api_error(StatusCode::BAD_REQUEST, "bad_request", err.body_text()),
    };
    let chosen_folder = match validate_chosen_folder(req.folder.as_deref()).await {
        Ok(v) => v,
        Err(err) => return err.into_response(),
    };
    let restore = req.restore;
    let handle = tokio::spawn(async move { run_open_tower(&state, chosen_folder, restore).await });
    match handle.await {
        Ok(Ok(resp)) => (StatusCode::OK, Json(resp)).into_response(),
        Ok(Err(err)) => err.into_response(),
        Err(err) => api_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            format!("open tower task failed: {err}"),
        ),
    }
}
