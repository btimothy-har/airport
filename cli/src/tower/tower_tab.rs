//! Tower tab folder-claim orchestration (`claim_before_open`, `rollback_claim`,
//! `check_folder_available`, and lazy once-only `FolderClaimContext`),
//! matching `program/tower/tower-tab.ts`.

use crate::copies::real;
use crate::flight_state::tower_label;
use crate::herdr::{TerminalInfo, app_json, hc_json};
use crate::http::Transport;
use crate::places::folder_place_key;
use crate::run::CommandRunner;
use crate::tower::controller_command::{
    SpacePaths, controller_argv, controller_folder, shell_line, write_role,
};
use crate::tower::folder_claim::{
    FolderClaimError, FolderClaimErrorKind, KnownTowerEntry, ensure_folder_available,
    list_folder_claims, read_live_terminals, release_folder_claim, revoke_controller_token,
};
use crate::tower::take_up::{server_place_key, take_up_earlier, tower_folder};
use crate::tower::tower_store::TowerClient;
use crate::tower::types::{AppSpace, AppTab};
use crate::{AirportError, Clock};
use airport_protocol::{ControllerRecord, Tower};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::cell::OnceCell;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::{fs, io};

/// How long after a launch a controller terminal at its own shell is treated as still starting.
pub const CONTROLLER_STARTING_MS: i64 = 10_000;

static SHELLS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^-?(zsh|bash|fish|sh|dash|ksh)$").expect("valid SHELLS"));

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EnsureOutcome {
    Created,
    Kept,
    Starting,
}

pub struct TowerTabContext<'a> {
    pub install: &'a Path,
    pub home: &'a Path,
    pub user_home: &'a Path,
    pub runner: &'a dyn CommandRunner,
    pub clock: &'a dyn Clock,
}

pub struct FolderClaimContext<'a> {
    pub spaces: &'a [AppSpace],
    pub known: &'a HashMap<String, KnownTowerEntry>,
    live_cache: OnceCell<Option<HashMap<String, TerminalInfo>>>,
    read_live: &'a dyn Fn() -> Option<HashMap<String, TerminalInfo>>,
}

impl<'a> FolderClaimContext<'a> {
    pub fn new(
        spaces: &'a [AppSpace],
        known: &'a HashMap<String, KnownTowerEntry>,
        read_live: &'a dyn Fn() -> Option<HashMap<String, TerminalInfo>>,
    ) -> Self {
        Self {
            spaces,
            known,
            live_cache: OnceCell::new(),
            read_live,
        }
    }

    pub fn live(&self) -> Option<HashMap<String, TerminalInfo>> {
        self.live_cache.get_or_init(|| (self.read_live)()).clone()
    }
}

#[derive(Debug)]
pub struct ClaimTicket {
    pub token_file: PathBuf,
    pub token_id: Option<String>,
    pub minted_here: bool,
    pub claimed_here: bool,
}

fn read_link_target(link: &Path) -> io::Result<Option<PathBuf>> {
    match fs::read_link(link) {
        Ok(target) => Ok(Some(target)),
        Err(e) if e.kind() == io::ErrorKind::NotFound || e.raw_os_error() == Some(libc::EINVAL) => {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}

pub fn rollback_claim<T: Transport + Clone, C: Clock + Clone>(
    store: &TowerClient<T, C>,
    p: &SpacePaths,
    space: &str,
    claimed: &ClaimTicket,
    release_if_reused: bool,
) {
    let token_link = p.dir.join("controller.token");
    if claimed.minted_here {
        if let Some(tid) = &claimed.token_id {
            let _ = revoke_controller_token(store.admin_client(), store.home(), space, tid);
        }
        let _ = fs::remove_file(token_link);
        return;
    }
    if release_if_reused
        && claimed.claimed_here
        && let Some(tid) = &claimed.token_id
    {
        let _ = release_folder_claim(store.admin_client(), space, Some(tid));
    }
}

pub fn claim_before_open<T: Transport + Clone, C: Clock + Clone>(
    store: &TowerClient<T, C>,
    p: &SpacePaths,
    base: &Tower,
) -> Result<ClaimTicket, FolderClaimError> {
    claim_before_open_with_held(store, p, base, None)
}

fn claim_before_open_with_held<T: Transport + Clone, C: Clock + Clone>(
    store: &TowerClient<T, C>,
    p: &SpacePaths,
    base: &Tower,
    held_token_id: Option<&str>,
) -> Result<ClaimTicket, FolderClaimError> {
    let token_link = p.dir.join("controller.token");
    let link_before =
        read_link_target(&token_link).map_err(|e| FolderClaimError::other(e.to_string()))?;
    store.ensure_tower_exists(base)?;
    let token_file = store.ensure_controller_token(&base.id)?;
    let link_after =
        read_link_target(&token_link).map_err(|e| FolderClaimError::other(e.to_string()))?;
    let minted_here = link_after.is_some() && link_after != link_before;
    let token_id = link_after.as_deref().and_then(|target| {
        target
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| n.strip_suffix(".tok").unwrap_or(n).to_string())
    });
    let claimed_here =
        minted_here || held_token_id.is_none() || token_id.as_deref() != held_token_id;
    let mut claimed = ClaimTicket {
        token_file,
        token_id,
        minted_here,
        claimed_here,
    };
    if let Err(err) = store.claim_folder(&base.id) {
        if err.kind == FolderClaimErrorKind::FolderClaimed {
            let retry = (|| -> Result<bool, FolderClaimError> {
                let claims =
                    list_folder_claims(store.admin_client(), Some(&server_place_key(base)))?;
                if let Some(cur) = claims.first()
                    && cur.tower_id == base.id
                    && claimed.token_id.as_deref() != Some(cur.token_id.as_str())
                {
                    release_folder_claim(store.admin_client(), &base.id, Some(&cur.token_id))?;
                    store.claim_folder(&base.id)?;
                    return Ok(true);
                }
                Ok(false)
            })();
            match retry {
                Ok(true) => {
                    claimed.claimed_here = true;
                    return Ok(claimed);
                }
                Ok(false) => {}
                Err(retry_err) => {
                    rollback_claim(store, p, &base.id, &claimed, false);
                    return Err(retry_err);
                }
            }
        }
        rollback_claim(store, p, &base.id, &claimed, false);
        return Err(err);
    }
    Ok(claimed)
}

#[derive(Deserialize)]
struct SpacesResponse {
    spaces: Vec<AppSpace>,
}

pub fn check_folder_available<T: Transport + Clone, C: Clock + Clone>(
    ctx: &TowerTabContext<'_>,
    store: &TowerClient<T, C>,
    place_key: &str,
    space_id: &str,
    claim_ctx: Option<&FolderClaimContext<'_>>,
    earlier: Option<&str>,
) -> Result<Option<String>, FolderClaimError> {
    if let Some(cc) = claim_ctx {
        return ensure_folder_available(
            store.admin_client(),
            place_key,
            Some(space_id),
            cc.spaces,
            cc.known,
            || cc.live(),
            earlier,
            ctx.clock.epoch_ms(),
        );
    }
    let spaces: SpacesResponse = app_json(ctx.runner, &["ls"]).map_err(AirportError::from)?;
    let known: HashMap<String, KnownTowerEntry> = store
        .list_towers()?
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
        .collect();
    ensure_folder_available(
        store.admin_client(),
        place_key,
        Some(space_id),
        &spaces.spaces,
        &known,
        || read_live_terminals(ctx.runner),
        earlier,
        ctx.clock.epoch_ms(),
    )
}

pub fn fresh_space(runner: &dyn CommandRunner, id: &str) -> Result<AppSpace, AirportError> {
    let resp: SpacesResponse = app_json(runner, &["ls"])?;
    resp.spaces
        .into_iter()
        .find(|s| s.id == id)
        .ok_or_else(|| AirportError::new(format!("the workspace {id} is not listed")))
}

/// The tab that lists the controller's terminal, and that terminal's pane.
pub fn tower_tab<'a>(
    space: &'a AppSpace,
    controller: &ControllerRecord,
) -> Result<(&'a AppTab, &'a str), AirportError> {
    for tab in &space.tabs {
        if let Some(entry) = tab
            .terminals
            .iter()
            .find(|e| e.terminal == controller.terminal)
        {
            return Ok((tab, entry.pane.as_str()));
        }
    }
    Err(AirportError::new(format!(
        "tower tab {} does not list controller terminal {}",
        controller.tab, controller.terminal
    )))
}

/// Makes what is missing of a tower tab's panes: a companion shell below the controller when
/// none is beside it, leaving existing panes untouched.
pub fn ensure_tower_panes(
    runner: &dyn CommandRunner,
    controller: &ControllerRecord,
    space: &AppSpace,
) -> Result<(), AirportError> {
    let (tab, controller_pane) = tower_tab(space, controller)?;
    if !tab
        .terminals
        .iter()
        .any(|e| e.terminal != controller.terminal)
    {
        let payload =
            serde_json::json!({ "direction": "down", "pane": controller_pane }).to_string();
        let _: serde_json::Value = app_json(runner, &["do", "pane.split", &payload])?;
    }
    Ok(())
}

#[derive(Deserialize)]
struct TerminalArgvInfo {
    #[serde(default)]
    argv: Vec<String>,
    #[serde(default)]
    foreground: Option<ForegroundArgv>,
}

#[derive(Deserialize)]
struct ForegroundArgv {
    #[serde(default)]
    argv: Vec<String>,
}

/// The first tab named exactly `tower` with a terminal started as this workspace's controller.
/// Propagates `hc get` errors so an unreadable tab stops the workspace instead of opening a second.
pub fn find_controller_tab<'a>(
    runner: &dyn CommandRunner,
    p: &SpacePaths,
    space: &'a AppSpace,
) -> Result<Option<(&'a AppTab, String)>, AirportError> {
    let wanted = format!("--system-prompt-template={}", p.role.display());
    for tab in &space.tabs {
        if tab.name != "tower" {
            continue;
        }
        for entry in &tab.terminals {
            let info: TerminalArgvInfo = hc_json(runner, &["get", &entry.terminal, "--json"])?;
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

#[derive(Serialize)]
struct TabNewPayload<'a> {
    space: &'a str,
    name: &'static str,
    folder: &'a str,
    argv: &'a [String],
    focus: bool,
}

#[derive(Deserialize)]
struct TabNewResponse {
    tab: String,
    terminal: String,
}

pub fn open_controller<T: Transport + Clone, C: Clock + Clone>(
    ctx: &TowerTabContext<'_>,
    store: &TowerClient<T, C>,
    p: &SpacePaths,
    base: &Tower,
    taken_from: Option<&str>,
    claimed: &ClaimTicket,
) -> Result<(), FolderClaimError> {
    let label = tower_label(base).unwrap_or(&base.place_path);
    if let Err(err) = write_role(ctx.install, p, label, base.repo.is_some()) {
        rollback_claim(store, p, &base.id, claimed, true);
        return Err(err.into());
    }
    let server_env = store.server_env_for_launch(&claimed.token_file);
    let folder = tower_folder(base);
    let at_home = Path::new(folder) == real(ctx.user_home);
    let argv = controller_argv(
        ctx.install,
        ctx.home,
        &base.id,
        p,
        at_home,
        Some(&server_env),
    );
    let payload = serde_json::to_string(&TabNewPayload {
        space: &base.id,
        name: "tower",
        folder,
        argv: &argv,
        focus: false,
    })
    .map_err(|e| FolderClaimError::other(e.to_string()))?;
    let made: TabNewResponse = match app_json(ctx.runner, &["do", "tab.new", &payload]) {
        Ok(m) => m,
        Err(err) => {
            rollback_claim(store, p, &base.id, claimed, true);
            return Err(AirportError::from(err).into());
        }
    };
    let now = ctx.clock.epoch_ms();
    let controller = ControllerRecord {
        terminal: made.terminal,
        tab: made.tab.clone(),
        since: now,
        launched: now,
    };
    store.save_controller(&base.id, base, &controller)?;
    if let Some(from) = taken_from {
        store.take_up_tower(&base.id, from)?;
    }
    let _ = fs::remove_file(p.dir.join("taken-from"));
    let move_payload = serde_json::json!({ "id": made.tab, "index": 1 }).to_string();
    let _: serde_json::Value =
        app_json(ctx.runner, &["do", "tab.move", &move_payload]).map_err(AirportError::from)?;
    let space = fresh_space(ctx.runner, &base.id)?;
    ensure_tower_panes(ctx.runner, &controller, &space)?;
    Ok(())
}

fn present_status<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> Result<Option<serde_json::Value>, D::Error> {
    serde_json::Value::deserialize(d).map(Some)
}

#[derive(Deserialize)]
struct TerminalShellInfo {
    #[serde(default, deserialize_with = "present_status")]
    status: Option<serde_json::Value>,
    #[serde(default)]
    pid: Option<u64>,
    #[serde(default)]
    foreground: Option<ForegroundShell>,
}

#[derive(Deserialize)]
struct ForegroundShell {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    pid: Option<u64>,
}

fn dir_non_empty(dir: &Path) -> bool {
    fs::read_dir(dir)
        .map(|mut it| it.next().is_some())
        .unwrap_or(false)
}

/// Gives a workspace its tower tab: adopts an unrecorded controller tab, restores a closed tab
/// or relaunches a controller back at its own shell (never typing into a nested shell, editor,
/// running omp, missing status, or a terminal that reports no pids).
pub fn ensure_controller<T: Transport + Clone, C: Clock + Clone>(
    ctx: &TowerTabContext<'_>,
    store: &TowerClient<T, C>,
    space: &AppSpace,
    restore: bool,
    listed: &HashSet<String>,
    earlier: Option<&str>,
    claim_ctx: Option<&FolderClaimContext<'_>>,
) -> Result<EnsureOutcome, FolderClaimError> {
    let p = SpacePaths::new(ctx.home, &space.id)?;
    let tower = store.load_tower(&space.id)?;
    let marker = p.dir.join("taken-from");
    if tower.as_ref().and_then(|t| t.controller.as_ref()).is_some() && marker.exists() {
        let pending = fs::read_to_string(&marker)
            .map_err(|e| FolderClaimError::other(e.to_string()))?
            .trim()
            .to_string();
        if !pending.is_empty()
            && let Err(err) = store.take_up_tower(&space.id, &pending)
        {
            if matches!(
                err.kind,
                FolderClaimErrorKind::Forbidden | FolderClaimErrorKind::Conflict
            ) {
                let _ = fs::remove_file(&marker);
            }
            return Err(err);
        }
        let _ = fs::remove_file(&marker);
    }

    let controller = tower.as_ref().and_then(|t| t.controller.as_ref());
    let index = controller.and_then(|c| {
        space
            .tabs
            .iter()
            .position(|tab| tab.terminals.iter().any(|e| e.terminal == c.terminal))
    });

    if tower.is_none() || controller.is_none() || index.is_none() {
        let found = find_controller_tab(ctx.runner, &p, space)?;
        if tower.is_some() && !restore && found.is_none() {
            return Ok(EnsureOutcome::Kept);
        }
        let place_key = tower
            .as_ref()
            .map(server_place_key)
            .unwrap_or_else(|| folder_place_key(Path::new(&space.folder)));
        let held_token =
            check_folder_available(ctx, store, &place_key, &space.id, claim_ctx, earlier)?;
        let base = match tower {
            Some(t) => t,
            None => {
                let cf = controller_folder(
                    ctx.runner,
                    ctx.user_home,
                    space,
                    found.as_ref().map(|(_, term)| term.as_str()),
                )?;
                let pk = folder_place_key(Path::new(&space.folder));
                let place_path = cf
                    .repo
                    .as_ref()
                    .map(|r| r.main.clone())
                    .unwrap_or_else(|| cf.folder.clone());
                Tower {
                    id: space.id.clone(),
                    place_key: pk,
                    place_path,
                    repo_label: Some(cf.label.clone()),
                    controller_terminal_key: Some(format!("controller:{}", space.id)),
                    taken_from: None,
                    reports_enabled: false,
                    created_at: ctx.clock.epoch_ms(),
                    label: Some(cf.label),
                    folder: Some(cf.folder),
                    space_folder: Some(space.folder.clone()),
                    repo: cf.repo,
                    controller: None,
                }
            }
        };
        let claimed = claim_before_open_with_held(store, &p, &base, held_token.as_deref())?;
        if let Some((tab, terminal)) = found {
            let label = tower_label(&base).unwrap_or(&base.place_path);
            if let Err(err) = write_role(ctx.install, &p, label, base.repo.is_some()) {
                rollback_claim(store, &p, &base.id, &claimed, true);
                return Err(err.into());
            }
            let now = ctx.clock.epoch_ms();
            let rec = ControllerRecord {
                terminal,
                tab: tab.id.clone(),
                since: now,
                launched: now,
            };
            store.save_controller(&space.id, &base, &rec)?;
            return Ok(EnsureOutcome::Kept);
        }
        // Skip listing towers when sessions already moved (resuming from taken-from), matching TS.
        let taken_from = if base.controller.is_none() {
            if dir_non_empty(&p.omp_sessions) {
                fs::read_to_string(&marker)
                    .ok()
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
            } else {
                let res = store.list_towers().and_then(|towers| {
                    take_up_earlier(ctx.runner, ctx.home, &p, &base, &towers, listed, earlier)
                        .map_err(FolderClaimError::from)
                });
                match res {
                    Ok(tf) => tf,
                    Err(err) => {
                        rollback_claim(store, &p, &base.id, &claimed, true);
                        return Err(err);
                    }
                }
            }
        } else {
            None
        };
        open_controller(ctx, store, &p, &base, taken_from.as_deref(), &claimed)?;
        return Ok(EnsureOutcome::Created);
    }

    if !restore {
        return Ok(EnsureOutcome::Kept);
    }

    let tower = tower.expect("checked Some");
    let ctrl = tower.controller.as_ref().expect("checked Some");
    let idx = index.expect("checked Some");
    let tab = &space.tabs[idx];
    let current = if tab.id == ctrl.tab {
        ctrl.clone()
    } else {
        let updated = ControllerRecord {
            tab: tab.id.clone(),
            ..ctrl.clone()
        };
        store.save_controller(&space.id, &tower, &updated)?;
        updated
    };
    if idx > 0 {
        let move_payload = serde_json::json!({ "id": current.tab, "index": 1 }).to_string();
        let _: serde_json::Value =
            app_json(ctx.runner, &["do", "tab.move", &move_payload]).map_err(AirportError::from)?;
    }
    let info: TerminalShellInfo =
        hc_json(ctx.runner, &["get", &ctrl.terminal, "--json"]).map_err(AirportError::from)?;
    if info.status != Some(serde_json::Value::Null) {
        return Ok(EnsureOutcome::Kept);
    }
    // Only the terminal's own shell is typed into: a nested shell (su, sudo -s), an editor,
    // or a terminal reporting no pids (absent or null) is never typed into.
    let fg_name = info
        .foreground
        .as_ref()
        .and_then(|f| f.name.as_deref())
        .unwrap_or("");
    let fg_pid = info.foreground.as_ref().and_then(|f| f.pid);
    let own_shell = SHELLS.is_match(fg_name) && info.pid.is_some() && fg_pid == info.pid;
    if own_shell {
        if ctx.clock.epoch_ms() - ctrl.launched < CONTROLLER_STARTING_MS {
            return Ok(EnsureOutcome::Starting);
        }
        let held_token = check_folder_available(
            ctx,
            store,
            &server_place_key(&tower),
            &space.id,
            claim_ctx,
            earlier,
        )?;
        let claimed = claim_before_open_with_held(store, &p, &tower, held_token.as_deref())?;
        let label = tower_label(&tower).unwrap_or(&tower.place_path);
        if let Err(err) = write_role(ctx.install, &p, label, tower.repo.is_some()) {
            rollback_claim(store, &p, &tower.id, &claimed, true);
            return Err(err.into());
        }
        let server_env = store.server_env_for_launch(&claimed.token_file);
        let folder = tower_folder(&tower);
        let at_home = Path::new(folder) == real(ctx.user_home);
        let line = shell_line(&controller_argv(
            ctx.install,
            ctx.home,
            &space.id,
            &p,
            at_home,
            Some(&server_env),
        ));
        let _: serde_json::Value = hc_json(ctx.runner, &["send", "--json", &ctrl.terminal, &line])
            .map_err(AirportError::from)?;
        let relaunched = ControllerRecord {
            launched: ctx.clock.epoch_ms(),
            ..current
        };
        store.save_controller(&space.id, &tower, &relaunched)?;
    }
    Ok(EnsureOutcome::Kept)
}
