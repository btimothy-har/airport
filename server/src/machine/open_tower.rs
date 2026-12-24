//! `POST /api/v1/machine/towers/open`.

use crate::agents::towers::checkout_store::set_controller_checkout_path;
use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::machine::controller_checkout::{ensure_checkout_on_disk, remove_checkout};
use crate::machine::live::read_live_terminals;
use crate::machine::open_tower_claims::{OpenError, ensure_folder_available};
use crate::machine::open_tower_tab::{
    EnsureOutcome, ensure_controller, ensure_tower_panes, fresh_space, resolve_space_folder,
    run_blocking_app, tower_tab,
};
use crate::routes::AppState;
use crate::store::now_ms;
use airport_machine::HerdrClient;
use airport_machine::claims::folder_place_key;
use airport_machine::copies::real;
use airport_machine::herdr_app::{focus_pane, list_spaces, new_space, new_tab};
use airport_machine::repo::server_plain_place_text;
use airport_machine::run::SystemRunner;
use airport_protocol::{OpenTowerRequest, OpenTowerResponse, Tower};
use axum::Json;
use axum::extract::{State, rejection::JsonRejection};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use std::collections::HashMap;
use std::path::Path;

const PLAIN_TAB: &str = "omp";

enum OpenStep {
    Done(OpenTowerResponse),
    Checkout(String, Box<Tower>),
}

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

async fn run_open_tower(
    state: &AppState,
    chosen_folder: Option<String>,
    restore: bool,
) -> Result<OpenTowerResponse, OpenError> {
    read_live_terminals(state).map_err(|_| OpenError::HerdrUnavailable(None))?;
    let (place_key, initial_workspace) = if let Some(folder) = &chosen_folder {
        (folder_place_key(Path::new(folder)), None)
    } else {
        let spaces = run_blocking_app(state, |env| list_spaces(&SystemRunner, env)).await?;
        let active = spaces
            .iter()
            .find(|s| s.active)
            .ok_or_else(|| OpenError::BadRequest("open tower needs a workspace".into()))?;
        (
            folder_place_key(Path::new(&active.folder)),
            Some(active.id.clone()),
        )
    };
    let _place = state.machine.place_lock(&place_key).lock_owned().await;
    let open = state.machine.open_tower_lock().lock_owned().await;
    let client = state.machine.herdr_client()?;
    let user_home = state
        .machine
        .user_home
        .as_deref()
        .ok_or_else(|| OpenError::Internal("cannot locate user home directory".into()))?;

    let mut made_space: Option<String> = None;
    if let Some(folder) = chosen_folder.as_deref() {
        let live = read_live_terminals(state).map_err(|_| OpenError::HerdrUnavailable(None))?;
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
        made_space = Some(created_ws);
    }

    let result = async {
        let (workspace, tower) = match run_open_in_space(
            state,
            &client,
            user_home,
            made_space.as_deref(),
            restore,
            initial_workspace
                .as_deref()
                .map(|id| (id, place_key.as_str())),
            false,
        )
        .await?
        {
            OpenStep::Done(response) => return Ok(response),
            OpenStep::Checkout(workspace, tower) => (workspace, tower),
        };
        // Keep the place reserved, but let other places open and let this tower end during setup.
        drop(open);
        let checkout = {
            let _tower = state.machine.tower_lock(&tower.id).lock_owned().await;
            ensure_checkout_on_disk(state, &tower).await?
        };
        let open = state.machine.open_tower_lock().lock_owned().await;
        if !state
            .store
            .get_tower(&tower.id)?
            .is_some_and(|t| t.ended_at.is_none())
        {
            drop(open);
            if let Some((path, true)) = checkout
                && let Some(repo) = tower.repo
            {
                remove_checkout(state, &tower.id, repo, path).await;
            }
            return Err(OpenError::Conflict(
                "tower was ended while preparing its checkout".into(),
            ));
        }
        if let Some((path, _)) = checkout {
            let path = path.to_string_lossy();
            if tower.controller_checkout_path.as_deref() != Some(&path) {
                set_controller_checkout_path(&state.store, &tower.id, &path)?;
            }
            state.checkout_watcher.wake();
        }
        match run_open_in_space(
            state,
            &client,
            user_home,
            Some(&workspace),
            restore,
            None,
            true,
        )
        .await?
        {
            OpenStep::Done(response) => Ok(response),
            OpenStep::Checkout(..) => Err(OpenError::Internal("checkout already prepared".into())),
        }
    }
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

async fn run_open_in_space(
    state: &AppState,
    client: &HerdrClient,
    user_home: &Path,
    target_ws: Option<&str>,
    restore: bool,
    initial_active: Option<(&str, &str)>,
    checkout_ready: bool,
) -> Result<OpenStep, OpenError> {
    let live = read_live_terminals(state).map_err(|_| OpenError::HerdrUnavailable(None))?;
    let spaces = run_blocking_app(state, |env| list_spaces(&SystemRunner, env)).await?;
    if let Some((id, key)) = initial_active
        && !spaces
            .iter()
            .any(|s| s.active && s.id == id && folder_place_key(Path::new(&s.folder)) == key)
    {
        return Err(OpenError::Conflict(
            "the active workspace changed: try again".into(),
        ));
    }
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
    let place_towers = state.store.list_towers(Some(&place_key), None)?;
    let existing = place_towers.into_iter().next();
    if existing.is_none() {
        let cf = resolve_space_folder(client, user_home, space, None).await?;
        if cf.repo.is_none() {
            if !space.tabs.iter().any(|t| t.name == PLAIN_TAB) {
                let mut argv = vec!["omp".to_string()];
                if Path::new(&cf.folder) == real(user_home) {
                    argv.push("--allow-home".to_string());
                }
                let ws = space.id.clone();
                let folder_s = cf.folder.clone();
                run_blocking_app(state, move |env| {
                    new_tab(&SystemRunner, env, &ws, PLAIN_TAB, &folder_s, &argv, true)
                })
                .await?;
            }
            return Ok(OpenStep::Done(OpenTowerResponse {
                tower_id: None,
                workspace_id: Some(space.id.clone()),
                terminal: None,
                created: false,
                plain_omp: true,
                text: format!(
                    "{} A plain omp session is open there.",
                    server_plain_place_text(Path::new(&cf.folder))
                ),
            }));
        }
    }

    let known = known_map(state.store.list_towers(None, None)?);
    let (outcome, tower) = ensure_controller(
        state,
        client,
        user_home,
        space,
        &spaces,
        existing,
        &known,
        &live,
        restore,
        checkout_ready,
    )
    .await?;

    if outcome == EnsureOutcome::NeedsCheckout {
        return Ok(OpenStep::Checkout(space.id.clone(), Box::new(tower)));
    }
    let Some(ctrl) = tower.controller.as_ref() else {
        return Ok(OpenStep::Done(OpenTowerResponse {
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
    Ok(OpenStep::Done(OpenTowerResponse {
        tower_id: Some(tower.id),
        workspace_id: Some(space.id.clone()),
        terminal: Some(ctrl.terminal.clone()),
        created: outcome == EnsureOutcome::Created,
        plain_omp: false,
        text,
    }))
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
