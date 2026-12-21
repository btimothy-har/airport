//! `POST /api/v1/machine/towers/open`.

use crate::agents::towers::store as towers_store;
use crate::auth::{AuthUser, TokenRole};
use crate::contract::api_error;
use crate::machine::live::{read_live_terminals, tower_label};
use crate::machine::open_tower_claims::{
    ClaimTicket, OpenError, claim_before_open, ensure_folder_available, folder_place_key,
    rollback_claim, server_place_key,
};
use crate::routes::AppState;
use crate::store::now_ms;
use airport_machine::controller::{
    CONTROLLER_STARTING_MS, ControllerFolder, SpacePaths, controller_argv, is_own_shell,
    resolve_controller_folder, shell_line, write_role,
};
use airport_machine::copies::real;
use airport_machine::herdr_app::{
    AppSpace, AppTab, focus_pane, list_spaces, move_tab, new_space, new_tab, split_pane,
};
use airport_machine::run::SystemRunner;
use airport_machine::{HerdrClient, Terminal};
use airport_protocol::{
    ControllerRecord, CreateTowerRequest, OpenTowerRequest, OpenTowerResponse, Tower,
    UpdateTowerRequest,
};
use axum::Json;
use axum::extract::{State, rejection::JsonRejection};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use std::collections::HashMap;
use std::path::Path;

const PLAIN_TAB: &str = "omp";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EnsureOutcome {
    Created,
    Kept,
    Starting,
}

fn plain_place_text(dir: &Path) -> String {
    format!(
        "{} is plain omp, not an airport: it is not in a git repository with a main checkout. Put it in a git repository to make it one. A plain omp session is open there.",
        dir.display()
    )
}

fn subprocess_env(state: &AppState) -> Vec<(String, String)> {
    let mut env = state.machine.subprocess_env();
    if let Some(dir) = &state.machine.herdr_app_home {
        env.push(("HERDR_APP_HOME".into(), dir.display().to_string()));
    }
    env
}

async fn run_blocking_app<T, F>(state: &AppState, f: F) -> Result<T, OpenError>
where
    T: Send + 'static,
    F: FnOnce(&[(&str, String)]) -> Result<T, airport_machine::herdr_app::HerdrAppError>
        + Send
        + 'static,
{
    let env = subprocess_env(state);
    tokio::task::spawn_blocking(move || {
        let env_refs: Vec<(&str, String)> =
            env.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
        f(&env_refs)
    })
    .await
    .map_err(|e| OpenError::Internal(format!("herdr-app task failed: {e}")))?
    .map_err(|e| OpenError::HerdrApp(e.message))
}

fn controller_server_env(state: &AppState, token_file: &Path) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let url_file = state.machine.server_home.join("server.url");
    if url_file.exists() {
        out.push((
            "AIRPORT_SERVER_URL_FILE".into(),
            url_file.display().to_string(),
        ));
    } else {
        out.push((
            "AIRPORT_SERVER_URL".into(),
            state.machine.server_url.clone(),
        ));
    }
    out.push((
        "AIRPORT_TOKEN_FILE".into(),
        token_file.display().to_string(),
    ));
    out
}

fn tower_tab<'a>(
    space: &'a AppSpace,
    controller: &ControllerRecord,
) -> Result<(&'a AppTab, &'a str), OpenError> {
    for tab in &space.tabs {
        if let Some(entry) = tab
            .terminals
            .iter()
            .find(|e| e.terminal == controller.terminal)
        {
            return Ok((tab, entry.pane.as_str()));
        }
    }
    Err(OpenError::HerdrApp(format!(
        "tower tab {} does not list controller terminal {}",
        controller.tab, controller.terminal
    )))
}

async fn ensure_tower_panes(
    state: &AppState,
    controller: &ControllerRecord,
    space: &AppSpace,
) -> Result<(), OpenError> {
    let (tab, controller_pane) = tower_tab(space, controller)?;
    if !tab
        .terminals
        .iter()
        .any(|e| e.terminal != controller.terminal)
    {
        let pane = controller_pane.to_string();
        run_blocking_app(state, move |env| {
            split_pane(&SystemRunner, env, &pane, "down")
        })
        .await?;
    }
    Ok(())
}

async fn fresh_space(state: &AppState, id: &str) -> Result<AppSpace, OpenError> {
    let spaces = run_blocking_app(state, |env| list_spaces(&SystemRunner, env)).await?;
    spaces
        .into_iter()
        .find(|s| s.id == id)
        .ok_or_else(|| OpenError::HerdrApp(format!("the workspace {id} is not listed")))
}

async fn resolve_space_folder(
    client: &HerdrClient,
    user_home: &Path,
    space: &AppSpace,
    terminal: Option<&str>,
) -> Result<ControllerFolder, OpenError> {
    let target = terminal.or_else(|| {
        space
            .tabs
            .first()
            .and_then(|t| t.terminals.first())
            .map(|e| e.terminal.as_str())
    });
    let mut start = space.folder.clone();
    if let Some(term) = target
        && let Ok(info) = client.get_terminal(term).await
    {
        let fg = info.foreground.map(|f| f.cwd).filter(|s| !s.is_empty());
        start = fg.unwrap_or(info.cwd);
    }
    let home = user_home.to_path_buf();
    tokio::task::spawn_blocking(move || resolve_controller_folder(&start, &SystemRunner, &home))
        .await
        .map_err(|e| OpenError::Internal(format!("resolve folder task failed: {e}")))?
        .map_err(OpenError::BadRequest)
}

async fn find_controller_tab<'a>(
    client: &HerdrClient,
    p: &SpacePaths,
    space: &'a AppSpace,
) -> Result<Option<(&'a AppTab, String)>, OpenError> {
    let wanted = format!("--system-prompt-template={}", p.role.display());
    for tab in &space.tabs {
        if tab.name != "tower" {
            continue;
        }
        for entry in &tab.terminals {
            let info = client
                .get_terminal(&entry.terminal)
                .await
                .map_err(|e| OpenError::HerdrApp(e.to_string()))?;
            let in_argv = info.argv.iter().any(|a| a == &wanted);
            let in_fg = info
                .foreground
                .as_ref()
                .is_some_and(|fg| fg.argv.iter().any(|a| a == &wanted));
            if in_argv || in_fg {
                return Ok(Some((tab, entry.terminal.clone())));
            }
        }
    }
    Ok(None)
}

async fn stamp_controller_labels(client: &HerdrClient, terminal: &str, tower_id: &str) {
    let labels = [("airport.tower", tower_id), ("airport.role", "controller")];
    if client.set_labels(terminal, labels).await.is_err() {
        let _ = client.set_labels(terminal, labels).await;
    }
}

fn save_controller(
    state: &AppState,
    workspace_id: &str,
    space_folder: &str,
    tower: &Tower,
    controller: &ControllerRecord,
) -> Result<Tower, OpenError> {
    Ok(towers_store::update_tower(
        &state.store,
        &tower.id,
        UpdateTowerRequest {
            label: Some(tower_label(tower).unwrap_or(&tower.place_path).to_string()),
            folder: Some(
                tower
                    .folder
                    .as_deref()
                    .unwrap_or(&tower.place_path)
                    .to_string(),
            ),
            space_folder: Some(space_folder.to_string()),
            repo: tower.repo.clone(),
            controller: Some(controller.clone()),
            reports_enabled: None,
            workspace_id: Some(Some(workspace_id.to_string())),
        },
    )?)
}

fn known_map(towers: Vec<Tower>) -> HashMap<String, Tower> {
    towers.into_iter().map(|t| (t.id.clone(), t)).collect()
}

#[allow(clippy::too_many_arguments)]
async fn open_controller(
    state: &AppState,
    client: &HerdrClient,
    user_home: &Path,
    p: &SpacePaths,
    base: &Tower,
    workspace_id: &str,
    space_folder: &str,
    claimed: &ClaimTicket,
) -> Result<Tower, OpenError> {
    let label = tower_label(base).unwrap_or(&base.place_path);
    if let Err(err) = write_role(&state.machine.install_dir, p, label, base.repo.is_some()) {
        rollback_claim(state, p, &base.id, claimed, true);
        return Err(OpenError::Internal(err));
    }
    let server_env = controller_server_env(state, &claimed.token_file);
    let folder = base.folder.as_deref().unwrap_or(&base.place_path);
    let at_home = Path::new(folder) == real(user_home);
    let argv = controller_argv(
        &state.machine.install_dir,
        &state.machine.airport_home,
        &base.id,
        p,
        at_home,
        Some(&server_env),
    );
    let ws = workspace_id.to_string();
    let folder_s = folder.to_string();
    let made = match run_blocking_app(state, move |env| {
        new_tab(&SystemRunner, env, &ws, "tower", &folder_s, &argv, false)
    })
    .await
    {
        Ok(m) => m,
        Err(err) => {
            rollback_claim(state, p, &base.id, claimed, true);
            return Err(err);
        }
    };
    stamp_controller_labels(client, &made.terminal, &base.id).await;
    let now = now_ms();
    let controller = ControllerRecord {
        terminal: made.terminal,
        tab: made.tab.clone(),
        since: now,
        launched: now,
    };
    // Save controller before tab.move and pane.split so retries repair layout instead of opening a second tab.
    let updated = save_controller(state, workspace_id, space_folder, base, &controller)?;
    let tab_id = made.tab;
    run_blocking_app(state, move |env| move_tab(&SystemRunner, env, &tab_id, 1)).await?;
    let space = fresh_space(state, workspace_id).await?;
    ensure_tower_panes(state, &controller, &space).await?;
    Ok(updated)
}

#[allow(clippy::too_many_arguments)]
async fn ensure_controller(
    state: &AppState,
    client: &HerdrClient,
    user_home: &Path,
    space: &AppSpace,
    spaces: &[AppSpace],
    existing: Option<Tower>,
    known: &HashMap<String, Tower>,
    live: &HashMap<String, Terminal>,
    restore: bool,
) -> Result<(EnsureOutcome, Option<Tower>), OpenError> {
    let controller = existing
        .as_ref()
        .filter(|t| t.workspace_id.as_deref() == Some(space.id.as_str()))
        .and_then(|t| t.controller.as_ref());
    let index = controller.and_then(|c| {
        space
            .tabs
            .iter()
            .position(|tab| tab.terminals.iter().any(|e| e.terminal == c.terminal))
    });

    if existing.is_none() || controller.is_none() || index.is_none() {
        let found = match &existing {
            Some(t) => {
                let p = SpacePaths::new(&state.machine.airport_home, &t.id)
                    .map_err(OpenError::Internal)?;
                find_controller_tab(client, &p, space).await?
            }
            None => None,
        };
        if controller.is_some() && !restore && found.is_none() {
            return Ok((EnsureOutcome::Kept, existing));
        }
        let place_key = existing
            .as_ref()
            .map(server_place_key)
            .unwrap_or_else(|| folder_place_key(Path::new(&space.folder)));
        let now = now_ms();
        let held_token =
            ensure_folder_available(state, &place_key, Some(&space.id), spaces, known, live, now)?;
        let mut base = match existing {
            Some(t) => t,
            None => {
                let cf = resolve_space_folder(client, user_home, space, None).await?;
                let place_path = cf
                    .repo
                    .as_ref()
                    .map(|r| r.main.clone())
                    .unwrap_or_else(|| cf.folder.clone());
                let mut created = state.store.create_tower(
                    CreateTowerRequest {
                        id: None,
                        place_key,
                        place_path,
                        repo_label: Some(cf.label.clone()),
                        controller_terminal_key: None,
                        workspace_id: None,
                    },
                    &state.events_tx,
                )?;
                created.label = Some(cf.label);
                created.folder = Some(cf.folder);
                created.repo = cf.repo;
                created
            }
        };
        if base.folder.is_none() {
            let cf = resolve_space_folder(client, user_home, space, None).await?;
            base.folder = Some(cf.folder);
            base.repo = cf.repo;
        }
        let p =
            SpacePaths::new(&state.machine.airport_home, &base.id).map_err(OpenError::Internal)?;
        let claimed = claim_before_open(state, &p, &base, held_token.as_deref())?;
        if let Some((tab, terminal)) = found {
            let label = tower_label(&base).unwrap_or(&base.place_path);
            if let Err(err) = write_role(&state.machine.install_dir, &p, label, base.repo.is_some())
            {
                rollback_claim(state, &p, &base.id, &claimed, true);
                return Err(OpenError::Internal(err));
            }
            stamp_controller_labels(client, &terminal, &base.id).await;
            let now = now_ms();
            let rec = ControllerRecord {
                terminal,
                tab: tab.id.clone(),
                since: now,
                launched: now,
            };
            let updated = save_controller(state, &space.id, &space.folder, &base, &rec)?;
            return Ok((EnsureOutcome::Kept, Some(updated)));
        }
        let updated = open_controller(
            state,
            client,
            user_home,
            &p,
            &base,
            &space.id,
            &space.folder,
            &claimed,
        )
        .await?;
        return Ok((EnsureOutcome::Created, Some(updated)));
    }

    if !restore {
        return Ok((EnsureOutcome::Kept, existing));
    }

    let tower = existing.expect("checked Some");
    let ctrl = tower.controller.as_ref().expect("checked Some");
    let idx = index.expect("checked Some");
    let tab = &space.tabs[idx];
    let (tower, current) = if tab.id == ctrl.tab {
        (tower.clone(), ctrl.clone())
    } else {
        let updated_rec = ControllerRecord {
            tab: tab.id.clone(),
            ..ctrl.clone()
        };
        let saved = save_controller(state, &space.id, &space.folder, &tower, &updated_rec)?;
        (saved, updated_rec)
    };
    if idx > 0 {
        let tab_id = current.tab.clone();
        run_blocking_app(state, move |env| move_tab(&SystemRunner, env, &tab_id, 1)).await?;
    }
    let info = client
        .get_terminal(&current.terminal)
        .await
        .map_err(|e| OpenError::HerdrApp(e.to_string()))?;
    if info.status.is_some() {
        return Ok((EnsureOutcome::Kept, Some(tower)));
    }
    let fg_name = info.foreground.as_ref().map(|f| f.name.as_str());
    let fg_pid = info
        .foreground
        .as_ref()
        .and_then(|f| f.pid)
        .and_then(|p| u64::try_from(p).ok());
    let term_pid = info.pid.map(u64::from);
    if is_own_shell(fg_name, term_pid, fg_pid) {
        let now = now_ms();
        if now - current.launched < CONTROLLER_STARTING_MS {
            return Ok((EnsureOutcome::Starting, Some(tower)));
        }
        let held_token = ensure_folder_available(
            state,
            &server_place_key(&tower),
            Some(&space.id),
            spaces,
            known,
            live,
            now,
        )?;
        let p =
            SpacePaths::new(&state.machine.airport_home, &tower.id).map_err(OpenError::Internal)?;
        let claimed = claim_before_open(state, &p, &tower, held_token.as_deref())?;
        let label = tower_label(&tower).unwrap_or(&tower.place_path);
        if let Err(err) = write_role(&state.machine.install_dir, &p, label, tower.repo.is_some()) {
            rollback_claim(state, &p, &tower.id, &claimed, true);
            return Err(OpenError::Internal(err));
        }
        let server_env = controller_server_env(state, &claimed.token_file);
        let folder = tower.folder.as_deref().unwrap_or(&tower.place_path);
        let at_home = Path::new(folder) == real(user_home);
        let line = shell_line(&controller_argv(
            &state.machine.install_dir,
            &state.machine.airport_home,
            &tower.id,
            &p,
            at_home,
            Some(&server_env),
        ));
        client
            .send_text(&current.terminal, &line)
            .await
            .map_err(|e| OpenError::HerdrApp(e.to_string()))?;
        stamp_controller_labels(client, &current.terminal, &tower.id).await;
        let relaunched = ControllerRecord {
            launched: now_ms(),
            ..current
        };
        let saved = save_controller(state, &space.id, &space.folder, &tower, &relaunched)?;
        return Ok((EnsureOutcome::Kept, Some(saved)));
    }
    Ok((EnsureOutcome::Kept, Some(tower)))
}

async fn run_open_tower(
    state: &AppState,
    req: OpenTowerRequest,
) -> Result<OpenTowerResponse, OpenError> {
    let live = read_live_terminals(state).map_err(|_| OpenError::HerdrUnavailable)?;
    let client = state.machine.herdr_client()?;
    let user_home = state
        .machine
        .user_home
        .as_deref()
        .ok_or_else(|| OpenError::Internal("cannot locate user home directory".into()))?;

    let chosen_folder = req
        .folder
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut target_ws = req
        .workspace_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);

    if chosen_folder.is_some() && target_ws.is_some() {
        return Err(OpenError::BadRequest(
            "give folder or workspace_id, not both".into(),
        ));
    }
    if let Some(folder) = chosen_folder
        && !Path::new(folder).is_absolute()
    {
        return Err(OpenError::BadRequest(
            "folder must be an absolute path".into(),
        ));
    }

    let mut made_space: Option<String> = None;
    if let Some(folder) = chosen_folder
        && target_ws.is_none()
    {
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
        made_space = Some(created_ws.clone());
        target_ws = Some(created_ws);
    }

    let result = run_open_in_space(
        state,
        &client,
        user_home,
        &live,
        target_ws.as_deref(),
        req.restore,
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
                    .list_towers(None, Some(&space_id))
                    .ok()
                    .and_then(|ts| ts.into_iter().next())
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
                return Err(match err {
                    OpenError::BadRequest(_) => OpenError::BadRequest(wrapped),
                    OpenError::HerdrApp(_) => OpenError::HerdrApp(wrapped),
                    _ => OpenError::Internal(wrapped),
                });
            }
            Err(err)
        }
    }
}

async fn run_open_in_space(
    state: &AppState,
    client: &HerdrClient,
    user_home: &Path,
    live: &HashMap<String, Terminal>,
    target_ws: Option<&str>,
    restore: bool,
) -> Result<OpenTowerResponse, OpenError> {
    let spaces = run_blocking_app(state, |env| list_spaces(&SystemRunner, env)).await?;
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
            return Ok(OpenTowerResponse {
                tower_id: None,
                workspace_id: Some(space.id.clone()),
                terminal: None,
                created: false,
                plain_omp: true,
                text: plain_place_text(Path::new(&cf.folder)),
            });
        }
    }

    let known = known_map(state.store.list_towers(None, None)?);
    let (outcome, tower) = ensure_controller(
        state, client, user_home, space, &spaces, existing, &known, live, restore,
    )
    .await?;

    let Some(tower) = tower else {
        return Ok(OpenTowerResponse {
            tower_id: None,
            workspace_id: Some(space.id.clone()),
            terminal: None,
            created: false,
            plain_omp: false,
            text: String::new(),
        });
    };
    let Some(ctrl) = tower.controller.as_ref() else {
        return Ok(OpenTowerResponse {
            tower_id: Some(tower.id),
            workspace_id: Some(space.id.clone()),
            terminal: None,
            created: false,
            plain_omp: false,
            text: String::new(),
        });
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
    Ok(OpenTowerResponse {
        tower_id: Some(tower.id),
        workspace_id: Some(space.id.clone()),
        terminal: Some(ctrl.terminal.clone()),
        created: outcome == EnsureOutcome::Created,
        plain_omp: false,
        text,
    })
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
    let _guard = state.machine.open_tower_lock().lock_owned().await;
    match run_open_tower(&state, req).await {
        Ok(resp) => (StatusCode::OK, Json(resp)).into_response(),
        Err(err) => err.into_response(),
    }
}
