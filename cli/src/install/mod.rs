//! Server-mode checkout installer for Herdr homes, matching `program/install/install.ts`
//! and `program/cli/cli.ts`'s `install` command. Local mode and mode-switching are
//! intentionally unported: the Rust command runs only in server mode.

pub mod command;
pub mod layout;
pub mod support;

#[cfg(test)]
pub(crate) mod tests;

pub use command::run_install;

use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde_json::Value;

use crate::copies::{mkdir_0700, real};
use crate::extras::{agent_folder, lay_extras, try_lock_at};
use crate::http::{SERVER_HOME_ENV, SERVER_URL_ENV, SERVER_URL_FILE_ENV};
use crate::keys::set_up_keys;
use crate::launch::FLIGHT_TEMPLATE;
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::server_agent::resolve_path;
use crate::tower::controller_command::CONTROLLER_TEMPLATE;
use crate::version::Build;
use crate::{AirportError, Clock, Env, auth, herdr};
use support::{
    copy_file, copy_tree, default_server_home, io_err, is_inside, link_into_bin, quote_shell,
    read_wrapper, server_home, stage_executable, sweep_stray_files,
};
// Longer than an install takes; a lock a killed install left is taken over after it.
const INSTALL_LOCK_STALE: Duration = Duration::from_secs(10 * 60);

pub struct InstallTools<'a> {
    pub bun: PathBuf,
    pub which: &'a dyn Fn(&str) -> Option<PathBuf>,
    pub build: Build,
    pub bin: Option<PathBuf>,
    pub server: Option<PathBuf>,
    pub user_home: Option<PathBuf>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallResult {
    pub written: Vec<PathBuf>,
    pub notes: Vec<String>,
    pub keys: Vec<String>,
    pub server_url_file: PathBuf,
    pub previous_server_url_file: Option<PathBuf>,
    pub kept_server: bool,
    pub replaced_server: bool,
    pub state_folder: PathBuf,
    pub previous_state_folder: Option<PathBuf>,
    pub state_folder_changed: bool,
}

struct HerdrHomeRunner<'a> {
    inner: &'a dyn CommandRunner,
    herdr_home: String,
}

impl CommandRunner for HerdrHomeRunner<'_> {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        let mut env: Vec<(&str, String)> = options.env.to_vec();
        env.push(("HERDR_APP_HOME", self.herdr_home.clone()));
        self.inner.run(
            program,
            args,
            RunOptions {
                cwd: options.cwd,
                env: &env,
                timeout: options.timeout,
            },
        )
    }
}

/// Installs the airport mods, program, wrapper, server binary, layout, keys, and extras
/// into `herdr_home` from a checkout `source`. Server mode only.
pub fn install(
    herdr_home: &Path,
    source: &Path,
    tools: &InstallTools<'_>,
    runner: &dyn CommandRunner,
    env: &dyn Env,
    clock: &dyn Clock,
    cwd: &Path,
) -> Result<InstallResult, AirportError> {
    if !fs::metadata(herdr_home).is_ok_and(|m| m.is_dir()) {
        return Err(AirportError::new(format!(
            "airport install: Herdr is not running for {}: start it and run again",
            herdr_home.display()
        )));
    }
    for template in [CONTROLLER_TEMPLATE, FLIGHT_TEMPLATE] {
        let full = source.join(template);
        if !full.exists() {
            return Err(AirportError::new(format!(
                "airport install: {} is missing: restore it from git or run make template to build it (a release carries it)",
                full.display()
            )));
        }
    }
    let state = resolve_path(cwd, &auth::airport_home(env)?);
    let lock = herdr_home.join("airport-install.lock");
    let guard = try_lock_at(&lock, INSTALL_LOCK_STALE, clock.now_system()).map_err(io_err)?;
    let Some(_guard) = guard else {
        return Err(AirportError::new(format!(
            "airport install: another install is running for {} ({}): run it again when that one ends, or remove {} if none is running",
            herdr_home.display(),
            lock.display(),
            lock.display()
        )));
    };
    laydown(herdr_home, source, tools, runner, env, &state, cwd)
}

fn laydown(
    herdr_home: &Path,
    source: &Path,
    tools: &InstallTools<'_>,
    runner: &dyn CommandRunner,
    env: &dyn Env,
    state: &Path,
    cwd: &Path,
) -> Result<InstallResult, AirportError> {
    for name in ["hc", "herdr-app", "git"] {
        if (tools.which)(name).is_none() {
            return Err(AirportError::new(format!(
                "airport install: {name} is not on PATH"
            )));
        }
    }
    let app = HerdrHomeRunner {
        inner: runner,
        herdr_home: herdr_home.to_string_lossy().into_owned(),
    };
    if herdr::app_json::<Value>(&app, &["status"]).is_err() {
        return Err(AirportError::new(format!(
            "airport install: Herdr is not running for {}: start it and run again",
            herdr_home.display()
        )));
    }

    let real_herdr_home = fs::canonicalize(herdr_home).map_err(io_err)?;
    let marker = state.join("herdr-home");
    if marker.exists() {
        let other = fs::read_to_string(&marker).map_err(io_err)?;
        let other = other.trim();
        if other != real_herdr_home.to_string_lossy() {
            return Err(AirportError::new(format!(
                "airport install: the state folder {} belongs to the airport of {other}: give this one its own with AIRPORT_HOME=<folder>, or remove {} when that home is gone",
                state.display(),
                marker.display()
            )));
        }
    }

    let program = herdr_home.join("airport");
    fs::create_dir_all(&program).map_err(io_err)?;
    mkdir_0700(state).map_err(io_err)?;
    let real_program = fs::canonicalize(&program).map_err(io_err)?;
    if is_inside(&real_program, state) {
        return Err(AirportError::new(format!(
            "airport install: AIRPORT_HOME is inside {}: its files would be deleted",
            program.display()
        )));
    }

    let wrapper = program.join("airport");
    let server_binary = program.join("bin").join("airport-server");
    let server_version = program.join("server-version");
    let previous = read_wrapper(&wrapper);
    let previous_server_url_file = previous
        .as_ref()
        .and_then(|(u, _)| u.clone())
        .map(PathBuf::from);
    let previous_state_folder = previous
        .as_ref()
        .and_then(|(_, s)| s.clone())
        .map(PathBuf::from);

    let (resolved_server_home, replaced_server) = if let Some(src) = &tools.server {
        if !fs::metadata(src).is_ok_and(|m| m.is_file()) {
            return Err(AirportError::new(format!(
                "airport install: server binary not found: {}",
                src.display()
            )));
        }
        let srv_home = resolve_path(cwd, &server_home(env, tools.user_home.as_deref())?);
        if is_inside(&real_program, &srv_home) {
            return Err(AirportError::new(format!(
                "airport install: {SERVER_HOME_ENV} is inside {}: its files would be deleted",
                program.display()
            )));
        }
        (srv_home, server_binary.exists())
    } else if let Some(prev_url) = &previous_server_url_file {
        let srv_home = prev_url
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("/"));
        (srv_home, false)
    } else {
        return Err(AirportError::new(
            "airport install: a server binary is needed: pass --server <path>",
        ));
    };

    {
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&marker)
            .map_err(io_err)?;
        writeln!(f, "{}", real_herdr_home.display()).map_err(io_err)?;
    }

    // Gone before the first file changes: a stop from here on leaves no version.
    match fs::remove_file(program.join("version")) {
        Ok(()) => {}
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(io_err(err)),
    }

    let mut written = Vec::new();
    for file in ["main.js", "mod.json"] {
        copy_file(
            &source.join("herdr-views/keeper").join(file),
            &herdr_home.join("mods/airport"),
            &mut written,
        )?;
        copy_file(
            &source.join("herdr-views/board").join(file),
            &herdr_home.join("mods/airport-tickets"),
            &mut written,
        )?;
    }
    for folder in ["client", "core", "program"] {
        copy_tree(
            source,
            &program,
            folder,
            &|file| {
                file != "program/cli/binary.ts"
                    && file != "program/install/payload.ts"
                    && (file.ends_with(".ts") || file == "program/tower/controller.sh")
            },
            &mut written,
        )?;
    }
    copy_tree(source, &program, "omp-session", &|_| true, &mut written)?;
    for folder in ["prompts/commands", "prompts/agents", "prompts/skills"] {
        copy_tree(source, &program, folder, &|_| true, &mut written)?;
    }
    for template in [CONTROLLER_TEMPLATE, FLIGHT_TEMPLATE] {
        let to_dir = program.join(Path::new(template).parent().unwrap_or(Path::new("")));
        copy_file(&source.join(template), &to_dir, &mut written)?;
    }
    fs::set_permissions(
        program.join("program/tower/controller.sh"),
        fs::Permissions::from_mode(0o755),
    )
    .map_err(io_err)?;

    let start = format!(
        "{} {}",
        quote_shell(&tools.bun.to_string_lossy()),
        quote_shell(&program.join("program/cli/cli.ts").to_string_lossy())
    );

    if let Some(src) = &tools.server {
        stage_executable(src, &server_binary)?;
        written.push(server_binary.clone());
        fs::write(
            &server_version,
            format!("{} {}\n", tools.build.version, tools.build.commit),
        )
        .map_err(io_err)?;
        written.push(server_version);
    } else {
        if server_binary.exists() {
            written.push(server_binary);
        }
        if server_version.exists() {
            written.push(server_version);
        }
    }

    let mut dirs: Vec<String> = Vec::new();
    let mut push_dir = |file: Option<PathBuf>| {
        if let Some(dir) = file.and_then(|p| p.parent().map(|d| d.to_string_lossy().into_owned()))
            && !dirs.contains(&dir)
        {
            dirs.push(dir);
        }
    };
    push_dir(Some(tools.bun.clone()));
    for name in ["hc", "herdr-app", "git", "omp", "gh", "yazi", "lazygit"] {
        push_dir((tools.which)(name));
    }

    let mut variables = vec![
        format!(
            "HERDR_APP_HOME={}",
            quote_shell(&herdr_home.to_string_lossy())
        ),
        format!("AIRPORT_HOME={}", quote_shell(&state.to_string_lossy())),
    ];
    for name in ["HC_SESSION", "HC_SOCKET"] {
        if let Some(val) = env.get(name).filter(|v| !v.is_empty()) {
            variables.push(format!("{name}={}", quote_shell(&val)));
        }
    }
    let server_url_file = resolved_server_home.join("server.url");
    variables.push(format!(
        "{SERVER_URL_FILE_ENV}={}",
        quote_shell(&server_url_file.to_string_lossy())
    ));
    let default_srv = resolve_path(cwd, &default_server_home(env, tools.user_home.as_deref())?);
    if resolved_server_home != default_srv {
        variables.push(format!(
            "{SERVER_HOME_ENV}={}",
            quote_shell(&resolved_server_home.to_string_lossy())
        ));
    }
    let wrapper_text = format!(
        "#!/bin/sh\nunset {SERVER_URL_ENV}\nexport {}\nPATH={}:\"$PATH\" exec {start} \"$@\"\n",
        variables.join(" "),
        quote_shell(&dirs.join(":"))
    );
    fs::write(&wrapper, wrapper_text).map_err(io_err)?;
    fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o755)).map_err(io_err)?;
    written.push(wrapper.clone());

    let mut notes = Vec::new();
    if let Some(bin_dir) = &tools.bin {
        link_into_bin(bin_dir, &wrapper, env, cwd, &mut notes);
    }

    let kept: HashSet<PathBuf> = written.iter().cloned().collect();
    sweep_stray_files(&program, &kept)?;

    if herdr_home.join("layouts/airport.json").exists() {
        herdr::app_json::<Value>(&app, &["do", "layout.switch", r#"{"name":"airport"}"#])?;
    } else {
        herdr::app_json::<Value>(
            &app,
            &["do", "layout.clone", r#"{"name":"main","as":"airport"}"#],
        )?;
    }
    layout::sync_layout(herdr_home)?;
    let keys = set_up_keys(herdr_home);
    match agent_folder(env) {
        Some(agent) => notes.extend(lay_extras(source, &agent)),
        None => notes.push(
            "extras: no omp agent folder (set PI_CODING_AGENT_DIR or HOME): extras were not laid"
                .into(),
        ),
    }

    // Last: an install that stops short leaves no version.
    let version = program.join("version");
    fs::write(
        &version,
        format!("{} {}\n", tools.build.version, tools.build.commit),
    )
    .map_err(io_err)?;
    written.push(version);

    let state_folder_changed = previous_state_folder
        .as_deref()
        .is_some_and(|prev| real(prev) != real(state));

    Ok(InstallResult {
        written,
        notes,
        keys,
        server_url_file,
        previous_server_url_file,
        kept_server: tools.server.is_none(),
        replaced_server,
        state_folder: state.to_path_buf(),
        previous_state_folder,
        state_folder_changed,
    })
}
