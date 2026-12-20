//! `airport open` (boards and choosers) and `airport choose`, matching `program/tower/open.ts`.

use crate::auth::user_home;
use crate::herdr::{app_json, hc_json};
use crate::run::{CommandRunner, exit_code};
use crate::tower::choosers::{ALL_CHOOSER_TITLES, ChooserKind};
use crate::tower::folder_claim::{FolderClaimError, FolderClaimErrorKind};
use crate::tower::give_tower::{
    has_saved_controller, require_install_dir, run_choose_give_tower, run_open_tower,
};
use crate::{AirportError, Clock, Env};
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use std::{fs, io};

const TICKETS_TAB: &str = "Tickets";
const TICKETS_MOD: &str = "airport-tickets";
// Herdr learns of a terminal a moment after `hc run` answers; until then its peek fails.
const PEEK_TRIES: usize = 10;
const PEEK_WAIT: Duration = Duration::from_millis(300);

pub struct OpenContext<'a> {
    pub runner: &'a dyn CommandRunner,
    pub clock: &'a dyn Clock,
    pub env: &'a dyn Env,
    pub install_dir: Option<&'a Path>,
    pub user_home: &'a Path,
}

pub type InteractiveFn<'a> =
    &'a dyn Fn(&str, &[String], &Path, &[(String, String)]) -> Result<i32, AirportError>;
pub type GiveTowerFn<'a> = &'a dyn Fn(
    &str,
    &mut dyn FnMut() -> Result<String, AirportError>,
) -> Result<Option<String>, FolderClaimError>;

fn system_interactive(
    program: &str,
    args: &[String],
    cwd: &Path,
    env: &[(String, String)],
) -> Result<i32, AirportError> {
    let mut cmd = Command::new(program);
    cmd.args(args).current_dir(cwd);
    for (k, v) in env {
        cmd.env(k, v);
    }
    match cmd.status() {
        Ok(status) => Ok(exit_code(status)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(127),
        Err(e) => Err(AirportError::new(e.to_string())),
    }
}
fn has_overlay(runner: &dyn CommandRunner, name: &str) -> Result<bool, AirportError> {
    let status: Value = app_json(runner, &["status"])?;
    Ok(status["overlays"]
        .as_array()
        .is_some_and(|xs| xs.iter().any(|o| o.as_str() == Some(name))))
}

fn kill_terminal(runner: &dyn CommandRunner, address: &str) -> Result<(), AirportError> {
    match hc_json::<Value>(runner, &["kill", "--json", address]) {
        Ok(_) => Ok(()),
        Err(e) if e.kind.as_deref() == Some("not_found") => Ok(()),
        Err(e) => Err(e.into()),
    }
}

fn open_view(runner: &dyn CommandRunner, as_tab: bool) -> Result<(), AirportError> {
    let listed: Value = app_json(runner, &["ls"])?;
    let Some(space) = listed["spaces"]
        .as_array()
        .and_then(|xs| xs.iter().find(|s| s["active"].as_bool() == Some(true)))
    else {
        return Err(AirportError::new("open tickets needs a workspace"));
    };
    let space_id = space["id"].as_str().unwrap_or_default();
    let tab_id = space["tabs"]
        .as_array()
        .and_then(|ts| ts.iter().find(|t| t["name"].as_str() == Some(TICKETS_TAB)))
        .and_then(|t| t["id"].as_str());
    let popup = serde_json::json!({ "name": TICKETS_MOD }).to_string();
    if tab_id.is_none() && !as_tab {
        let _: Value = app_json(runner, &["do", "mod.open", &popup])?;
        return Ok(());
    }
    if has_overlay(runner, TICKETS_MOD)? {
        let _: Value = app_json(runner, &["do", "mod.open", &popup])?;
    }
    if let Some(id) = tab_id {
        let payload = serde_json::json!({ "id": id }).to_string();
        let _: Value = app_json(runner, &["do", "tab.select", &payload])?;
    } else {
        #[derive(Serialize)]
        struct ModProps<'a> {
            space: &'a str,
        }
        #[derive(Serialize)]
        struct ModTabNewPayload<'a> {
            space: &'a str,
            name: &'a str,
            #[serde(rename = "mod")]
            mod_name: &'a str,
            props: ModProps<'a>,
        }
        let payload = serde_json::to_string(&ModTabNewPayload {
            space: space_id,
            name: TICKETS_TAB,
            mod_name: TICKETS_MOD,
            props: ModProps { space: space_id },
        })
        .expect("serialize tab.new payload");
        let _: Value = app_json(runner, &["do", "tab.new", &payload])?;
    }
    let _: Value = app_json(runner, &["do", "airport-tickets.focus"])?;
    Ok(())
}

pub fn open(ctx: &OpenContext<'_>, name: Option<&str>) -> Result<Option<String>, AirportError> {
    match name {
        Some("tower") => {
            let lines = run_open_tower(
                ctx.env,
                ctx.install_dir,
                Some(ctx.user_home),
                ctx.runner,
                ctx.clock,
            )?;
            return Ok((!lines.is_empty()).then(|| lines.join("\n")));
        }
        Some("tickets") => return open_view(ctx.runner, false).map(|()| None),
        Some("tickets-tab") => return open_view(ctx.runner, true).map(|()| None),
        _ => {}
    }
    let Some(chooser) = ChooserKind::parse(name) else {
        return Err(AirportError::new(
            "open needs a chooser, a board or the tower: yazi or lazygit or tickets or tickets-tab or tower",
        ));
    };
    let install = require_install_dir(ctx.install_dir)?;
    let listed: Value = app_json(ctx.runner, &["ls"])?;
    let folder = listed["spaces"]
        .as_array()
        .and_then(|xs| xs.iter().find(|s| s["active"].as_bool() == Some(true)))
        .and_then(|s| s["folder"].as_str())
        .filter(|f| !f.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| ctx.user_home.to_path_buf());
    let folder_str = folder.to_string_lossy();

    let hc_listed: Value = hc_json(ctx.runner, &["ls", "--json"])?;
    let running: Vec<(String, String)> = hc_listed["terminals"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|t| {
            let n = t["name"].as_str()?;
            ALL_CHOOSER_TITLES.contains(&n).then(|| {
                (
                    t["address"].as_str().unwrap_or_default().to_string(),
                    n.to_string(),
                )
            })
        })
        .collect();
    let shown = !running.is_empty() && has_overlay(ctx.runner, "layout")?;
    for (addr, _) in &running {
        kill_terminal(ctx.runner, addr)?;
    }
    if shown && running.iter().any(|(_, n)| n == chooser.title()) {
        return Ok(None);
    }

    let bin = install.join("airport");
    let bin_str = bin.to_string_lossy();
    let started: Value = hc_json(
        ctx.runner,
        &[
            "run",
            "--bg",
            "--json",
            "--no-parent",
            "--rm",
            "--name",
            chooser.title(),
            "--cwd",
            &folder_str,
            "--",
            &bin_str,
            "choose",
            chooser.name(),
        ],
    )?;
    let addr = started["address"].as_str().unwrap_or_default();
    let peek_payload = serde_json::json!({ "terminal": addr }).to_string();
    for attempt in 1..=PEEK_TRIES {
        match app_json::<Value>(ctx.runner, &["do", "terminal.peek", &peek_payload]) {
            Ok(_) => return Ok(None),
            Err(e) if attempt == PEEK_TRIES => {
                kill_terminal(ctx.runner, addr)?;
                return Err(e.into());
            }
            Err(_) => ctx.clock.sleep(PEEK_WAIT),
        }
    }
    Ok(None)
}

fn resolve_home(env: &dyn Env, home: Option<&Path>) -> Result<PathBuf, AirportError> {
    home.map(Path::to_path_buf)
        .map_or_else(|| user_home(env), Ok)
}

pub fn run_open(
    args: &[String],
    env: &dyn Env,
    install_dir: Option<&Path>,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
    home: Option<&Path>,
) -> Result<Vec<String>, AirportError> {
    let uhome = resolve_home(env, home)?;
    let ctx = OpenContext {
        runner,
        clock,
        env,
        install_dir,
        user_home: &uhome,
    };
    Ok(open(&ctx, args.first().map(String::as_str))?
        .into_iter()
        .collect())
}

struct TempDirGuard(PathBuf);
impl TempDirGuard {
    fn new() -> Result<Self, AirportError> {
        let ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for salt in 0..100u32 {
            let dir = std::env::temp_dir()
                .join(format!("airport-choose-{}-{ns}-{salt}", std::process::id()));
            let mut builder = fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            match builder.create(&dir) {
                Ok(()) => return Ok(Self(dir)),
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(e) => return Err(AirportError::new(e.to_string())),
            }
        }
        Err(AirportError::new(
            "could not create temporary chooser folder",
        ))
    }
}
impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub struct ChooseContext<'a> {
    pub runner: &'a dyn CommandRunner,
    pub env: &'a dyn Env,
    pub user_home: &'a Path,
    pub cwd: &'a Path,
}

pub fn choose(
    ctx: &ChooseContext<'_>,
    name: Option<&str>,
    interactive: InteractiveFn<'_>,
    give_tower: GiveTowerFn<'_>,
    load_controller: &dyn Fn(&str) -> Result<bool, AirportError>,
) -> Result<Option<String>, AirportError> {
    let Some(chooser) = ChooserKind::parse(name) else {
        return Err(AirportError::new("choose needs a chooser: yazi or lazygit"));
    };
    let folder = {
        let dir = TempDirGuard::new()?;
        let start = chooser.start(&dir.0, ctx.env, ctx.user_home)?;
        let code = interactive(&start.program, &start.args, ctx.cwd, &start.env)?;
        if code != 0 {
            return Err(AirportError::new(if code == 127 {
                format!("{} is not on PATH", chooser.name())
            } else {
                format!("{} exited {code}", chooser.name())
            }));
        }
        chooser.chosen(&dir.0, ctx.cwd, ctx.runner)
    };
    if folder.is_empty() {
        return Ok(None);
    }
    let mut made: Option<String> = None;
    let mut make_space = || -> Result<String, AirportError> {
        let payload = serde_json::json!({ "folder": folder }).to_string();
        let res: Value = app_json(ctx.runner, &["do", "space.new", &payload])?;
        let id = res["space"].as_str().unwrap_or_default().to_string();
        made = Some(id.clone());
        Ok(id)
    };
    match give_tower(&folder, &mut make_space) {
        Ok(said) => Ok(said),
        Err(e) => {
            if let Some(space_id) = made
                && !matches!(
                    e.kind,
                    FolderClaimErrorKind::FolderClaimed | FolderClaimErrorKind::ServerOlder
                )
            {
                let layout = if load_controller(&space_id)? {
                    "made with an incomplete tower layout"
                } else {
                    "made without its tower"
                };
                return Err(AirportError::new(format!(
                    "{}; the workspace {space_id} was {layout}: run airport open tower in it",
                    e.message
                )));
            }
            Err(e.into())
        }
    }
}

pub fn run_choose(
    args: &[String],
    env: &dyn Env,
    install_dir: Option<&Path>,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
    cwd: Option<&Path>,
    home: Option<&Path>,
) -> Result<Vec<String>, AirportError> {
    let uhome = resolve_home(env, home)?;
    let current = match cwd {
        Some(p) => p.to_path_buf(),
        None => std::env::current_dir().map_err(|e| AirportError::new(e.to_string()))?,
    };
    let ctx = ChooseContext {
        runner,
        env,
        user_home: &uhome,
        cwd: &current,
    };
    let give = |folder: &str, make_space: &mut dyn FnMut() -> Result<String, AirportError>| {
        run_choose_give_tower(env, install_dir, &uhome, runner, clock, folder, make_space)
    };
    let load_ctrl = |space_id: &str| has_saved_controller(env, space_id);
    Ok(choose(
        &ctx,
        args.first().map(String::as_str),
        &system_interactive,
        &give,
        &load_ctrl,
    )?
    .into_iter()
    .collect())
}
