//! Controller tab, pane, adoption, creation, and `ownShell` relaunch helpers for `open_tower`.

use crate::agents::towers::store as towers_store;
use crate::machine::live::{controller_terminal, is_controller_terminal, tower_label};
use crate::machine::open_tower_claims::{
    ClaimTicket, OpenError, claim_before_open, ensure_folder_available, rollback_claim,
};
use crate::routes::AppState;
use crate::store::now_ms;
use airport_machine::claims::{folder_place_key, server_place_key};
use airport_machine::controller::{
    CONTROLLER_STARTING_MS, ControllerFolder, SpacePaths, controller_argv, is_own_shell,
    resolve_controller_folder, shell_line, write_role,
};
use airport_machine::copies::real;
use airport_machine::herdr_app::{
    AppSpace, AppTab, close_tab, list_spaces, move_tab, new_tab, split_pane,
};
use airport_machine::run::SystemRunner;
use airport_machine::{HerdrClient, Terminal};
use airport_protocol::{ControllerRecord, CreateTowerRequest, Tower, UpdateTowerRequest};
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum EnsureOutcome {
    Created,
    Kept,
    Starting,
}

fn subprocess_env(state: &AppState) -> Vec<(String, String)> {
    let mut env = state.machine.subprocess_env();
    if let Some(dir) = &state.machine.herdr_app_home {
        env.push(("HERDR_APP_HOME".into(), dir.display().to_string()));
    }
    env
}

pub(super) async fn run_blocking_app<T, F>(state: &AppState, f: F) -> Result<T, OpenError>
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

pub(super) fn tower_tab<'a>(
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

pub(super) async fn ensure_tower_panes(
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

pub(super) async fn fresh_space(state: &AppState, id: &str) -> Result<AppSpace, OpenError> {
    let spaces = run_blocking_app(state, |env| list_spaces(&SystemRunner, env)).await?;
    spaces
        .into_iter()
        .find(|s| s.id == id)
        .ok_or_else(|| OpenError::HerdrApp(format!("the workspace {id} is not listed")))
}

pub(super) async fn resolve_space_folder(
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

async fn stamp_controller_labels(
    client: &HerdrClient,
    terminal: &str,
    tower_id: &str,
) -> Result<(), OpenError> {
    let labels = [("airport.tower", tower_id), ("airport.role", "controller")];
    match client.set_labels(terminal, labels).await {
        Ok(_) => Ok(()),
        Err(_) => client
            .set_labels(terminal, labels)
            .await
            .map(|_| ())
            .map_err(|e| {
                OpenError::HerdrApp(format!(
                    "could not label controller terminal {terminal}: {e}"
                ))
            }),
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
    if let Err(err) = stamp_controller_labels(client, &made.terminal, &base.id).await {
        let tab_id = made.tab.clone();
        // Ignore a failed close: rolling back the claim and token below leaves any stray tab unable to act.
        let _ = run_blocking_app(state, move |env| close_tab(&SystemRunner, env, &tab_id)).await;
        rollback_claim(state, p, &base.id, claimed, true);
        return Err(err);
    }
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
pub(super) async fn ensure_controller(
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
    let index = existing.as_ref().zip(controller).and_then(|(t, c)| {
        controller_terminal(live, &t.id, &c.terminal)?;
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
            if let Err(err) = stamp_controller_labels(client, &terminal, &base.id).await {
                rollback_claim(state, &p, &base.id, &claimed, true);
                return Err(err);
            }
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
    if !is_controller_terminal(&info, &tower.id) || !info.status_present || info.status.is_some() {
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
        if let Err(err) = stamp_controller_labels(client, &current.terminal, &tower.id).await {
            rollback_claim(state, &p, &tower.id, &claimed, true);
            return Err(err);
        }
        client
            .send_text(&current.terminal, &line)
            .await
            .map_err(|e| OpenError::HerdrApp(e.to_string()))?;
        let relaunched = ControllerRecord {
            launched: now_ms(),
            ..current
        };
        let saved = save_controller(state, &space.id, &space.folder, &tower, &relaunched)?;
        return Ok((EnsureOutcome::Kept, Some(saved)));
    }
    Ok((EnsureOutcome::Kept, Some(tower)))
}
