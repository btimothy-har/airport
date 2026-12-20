//! Server-mode checkout installer for Herdr homes.
//! Local mode and mode-switching are intentionally unported: the Rust command runs only in
//! server mode.

pub mod command;
pub mod layout;
pub mod support;

#[cfg(test)]
mod safety_tests;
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
use crate::extras::{agent_folder, lay_extras, replace as staged_replace, try_lock_at};
use crate::http::{SERVER_HOME_ENV, SERVER_URL_ENV, SERVER_URL_FILE_ENV, trimmed_env};
use crate::keys::set_up_keys;
use crate::launch::FLIGHT_TEMPLATE;
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::server_agent::resolve_path;
use crate::tower::controller_command::CONTROLLER_TEMPLATE;
use crate::version::Build;
use crate::{AirportError, Clock, Env, auth, herdr};
use support::{
    check_no_symlink_dir, check_tree_dirs_no_symlinks, copy_file, copy_tree, default_server_home,
    io_err_at, is_inside, link_into_bin, quote_shell, read_wrapper, server_home, stage_executable,
    sweep_stray_files,
};

// Longer than an install takes; a lock a killed install left is taken over after it.
const INSTALL_LOCK_STALE: Duration = Duration::from_secs(10 * 60);

pub struct InstallTools<'a> {
    pub binary: PathBuf,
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
    pub previous_wrapper: bool,
    pub previous_server_url_file: Option<PathBuf>,
    pub kept_server: bool,
    pub replaced_server: bool,
    pub server_url_file: PathBuf,
    pub human_token_file: PathBuf,
    pub state_folder: PathBuf,
    pub previous_state_folder: Option<PathBuf>,
    pub state_folder_changed: bool,
}

pub(crate) struct HerdrHomeRunner<'a> {
    pub(crate) inner: &'a dyn CommandRunner,
    pub(crate) herdr_home: String,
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
    let guard = try_lock_at(&lock, INSTALL_LOCK_STALE, clock.now_system())
        .map_err(|e| io_err_at("mkdir", &lock, e))?;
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

    let real_herdr_home =
        fs::canonicalize(herdr_home).map_err(|e| io_err_at("realpath", herdr_home, e))?;
    let marker = state.join("herdr-home");
    if marker.exists() {
        let other = fs::read_to_string(&marker).map_err(|e| io_err_at("open", &marker, e))?;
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
    let wrapper = program.join("airport");
    let earlier_wrapper = read_wrapper(&wrapper)?;
    let previous_wrapper = earlier_wrapper.is_some();
    let previous_server_url_file = earlier_wrapper
        .as_ref()
        .and_then(|(u, _)| u.as_ref().map(PathBuf::from));
    let previous_state_folder = earlier_wrapper
        .as_ref()
        .and_then(|(_, s)| s.as_ref().map(PathBuf::from));

    // Decide server mode and validate all paths BEFORE creating <home>/airport or the state folder.
    let kept_server = tools.server.is_none() && previous_server_url_file.is_some();
    let server_src = match &tools.server {
        Some(path) => {
            if !fs::metadata(path).is_ok_and(|m| m.is_file()) {
                return Err(AirportError::new(format!(
                    "airport install: server binary not found: {}",
                    path.display()
                )));
            }
            Some(path.as_path())
        }
        None if kept_server => None,
        None => {
            return Err(AirportError::new(
                "airport install: a server binary is needed: pass --server <path> (or run make airport SERVER=1)",
            ));
        }
    };
    let resolved_server_home = if kept_server {
        previous_server_url_file
            .as_deref()
            .and_then(Path::parent)
            .map(Path::to_path_buf)
            .ok_or_else(|| AirportError::new("airport install: invalid prior server URL file"))?
    } else {
        server_home(env, tools.user_home.as_deref(), cwd)?
    };
    let server_url_file = if kept_server {
        previous_server_url_file
            .clone()
            .unwrap_or_else(|| resolved_server_home.join("server.url"))
    } else {
        resolved_server_home.join("server.url")
    };
    let real_program =
        fs::canonicalize(&program).unwrap_or_else(|_| real_herdr_home.join("airport"));
    if is_inside(&real_program, state) {
        return Err(AirportError::new(format!(
            "airport install: AIRPORT_HOME is inside {}: its files would be deleted",
            program.display()
        )));
    }
    if !kept_server && is_inside(&real_program, &resolved_server_home) {
        return Err(AirportError::new(format!(
            "airport install: AIRPORT_SERVER_HOME is inside {}: its files would be deleted",
            program.display()
        )));
    }
    let want_code = |file: &str| file.ends_with(".ts");
    for rel in ["mods/airport", "mods/airport-tickets"] {
        check_no_symlink_dir(&real_herdr_home, Path::new(rel))?;
    }
    for rel in ["bin", "prompts/templates"] {
        check_no_symlink_dir(&real_program, Path::new(rel))?;
    }
    for folder in ["client", "core"] {
        check_tree_dirs_no_symlinks(source, &real_program, folder, &want_code)?;
    }
    check_tree_dirs_no_symlinks(source, &real_program, "omp-session", &|_| true)?;
    for folder in ["prompts/commands", "prompts/agents", "prompts/skills"] {
        check_tree_dirs_no_symlinks(source, &real_program, folder, &|_| true)?;
    }
    let human_token = auth::resolve_human_token(
        env,
        tools.user_home.as_deref(),
        Some(cwd),
        Some(&resolved_server_home),
    )?;
    let mut old_token_paths = vec![resolved_server_home.join("human-token")];
    if let Some(prev_parent) = previous_server_url_file.as_deref().and_then(Path::parent)
        && prev_parent != resolved_server_home
    {
        old_token_paths.push(prev_parent.join("human-token"));
    }
    migrate_human_token(
        &old_token_paths,
        &human_token.path,
        !human_token.is_explicit_override,
        &server_url_file,
    )?;
    fs::create_dir_all(&program).map_err(|e| io_err_at("mkdir", &program, e))?;
    mkdir_0700(state).map_err(|e| io_err_at("mkdir", state, e))?;
    {
        let mut f = OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&marker)
            .map_err(|e| io_err_at("open", &marker, e))?;
        writeln!(f, "{}", real_herdr_home.display()).map_err(|e| io_err_at("write", &marker, e))?;
    }

    // Gone before the first file changes: a stop from here on leaves no version.
    let version_path = program.join("version");
    match fs::remove_file(&version_path) {
        Ok(()) => {}
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(io_err_at("unlink", &version_path, err)),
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
    for folder in ["client", "core"] {
        copy_tree(source, &program, folder, &want_code, &mut written)?;
    }
    copy_tree(source, &program, "omp-session", &|_| true, &mut written)?;
    for folder in ["prompts/commands", "prompts/agents", "prompts/skills"] {
        copy_tree(source, &program, folder, &|_| true, &mut written)?;
    }
    for template in [CONTROLLER_TEMPLATE, FLIGHT_TEMPLATE] {
        let to_dir = program.join(Path::new(template).parent().unwrap_or(Path::new("")));
        copy_file(&source.join(template), &to_dir, &mut written)?;
    }
    let controller_sh = program.join("omp-session/controller/controller.sh");
    fs::set_permissions(&controller_sh, fs::Permissions::from_mode(0o755))
        .map_err(|e| io_err_at("chmod", &controller_sh, e))?;

    let cli_binary = program.join("bin").join("airport");
    stage_executable(&tools.binary, &cli_binary)?;
    written.push(cli_binary.clone());

    let server_binary = program.join("bin").join("airport-server");
    let server_version = program.join("server-version");
    let mut replaced_server = false;
    if let Some(src) = server_src {
        replaced_server = server_binary.exists();
        stage_executable(src, &server_binary)?;
        written.push(server_binary);
        staged_replace(
            &server_version,
            format!("{} {}\n", tools.build.version, tools.build.commit).as_bytes(),
        )
        .map_err(|e| io_err_at("write", &server_version, e))?;
        written.push(server_version);
    } else {
        if server_binary.exists() {
            written.push(server_binary);
        }
        if server_version.exists() {
            written.push(server_version);
        }
    }

    let start = quote_shell(&cli_binary.to_string_lossy());
    let mut dirs: Vec<String> = Vec::new();
    let mut push_dir = |file: Option<PathBuf>| {
        if let Some(dir) = file.and_then(|p| p.parent().map(|d| d.to_string_lossy().into_owned()))
            && !dirs.contains(&dir)
        {
            dirs.push(dir);
        }
    };
    // Include bun's folder if present (omp installed with bun may start with `#!/usr/bin/env bun`), without requiring bun on PATH.
    for name in [
        "bun",
        "hc",
        "herdr-app",
        "git",
        "omp",
        "gh",
        "yazi",
        "lazygit",
    ] {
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
    if let Some(xdg) = trimmed_env(env, "XDG_CONFIG_HOME") {
        let resolved_xdg = resolve_path(cwd, Path::new(&xdg));
        variables.push(format!(
            "XDG_CONFIG_HOME={}",
            quote_shell(&resolved_xdg.to_string_lossy())
        ));
    }
    variables.push(format!(
        "{SERVER_URL_FILE_ENV}={}",
        quote_shell(&server_url_file.to_string_lossy())
    ));
    let default_srv = default_server_home(env, tools.user_home.as_deref(), cwd)?;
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
    let mut staged_os = wrapper.as_os_str().to_os_string();
    staged_os.push(format!(".new-{}", std::process::id()));
    let staged_wrapper = PathBuf::from(staged_os);
    let wrap_res = fs::write(&staged_wrapper, wrapper_text)
        .map_err(|e| io_err_at("write", &staged_wrapper, e))
        .and_then(|()| {
            fs::set_permissions(&staged_wrapper, fs::Permissions::from_mode(0o755))
                .map_err(|e| io_err_at("chmod", &staged_wrapper, e))
        })
        .and_then(|()| {
            fs::rename(&staged_wrapper, &wrapper).map_err(|e| io_err_at("rename", &wrapper, e))
        });
    if wrap_res.is_err() {
        let _ = fs::remove_file(&staged_wrapper);
    }
    wrap_res?;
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
    staged_replace(
        &version_path,
        format!("{} {}\n", tools.build.version, tools.build.commit).as_bytes(),
    )
    .map_err(|e| io_err_at("write", &version_path, e))?;
    written.push(version_path);

    let state_folder_changed = previous_state_folder
        .as_deref()
        .is_some_and(|prev| real(prev) != real(state));

    Ok(InstallResult {
        written,
        notes,
        keys,
        previous_wrapper,
        previous_server_url_file,
        kept_server,
        replaced_server,
        server_url_file,
        state_folder: state.to_path_buf(),
        previous_state_folder,
        state_folder_changed,
        human_token_file: human_token.path,
    })
}

/// Moves any old `human-token` file from `old_paths` into `target` with mode `0600`
/// inside a `0700` parent directory (when canonical or newly created), failing cleanly before
/// install modifies any files.
pub fn migrate_human_token(
    old_paths: &[PathBuf],
    target: &Path,
    tighten_parent: bool,
    server_url_file: &Path,
) -> Result<(), AirportError> {
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| {
            AirportError::new(format!(
                "airport install: human-token path has no parent directory: {}",
                target.display()
            ))
        })?;
    let parent_existed = parent.exists();
    fs::create_dir_all(parent).map_err(|e| io_err_at("mkdir", parent, e))?;
    if tighten_parent || !parent_existed {
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
            .map_err(|e| io_err_at("chmod", parent, e))?;
    }
    if let Ok(entries) = fs::read_dir(parent) {
        for entry in entries.flatten() {
            if entry
                .file_name()
                .to_str()
                .is_some_and(|n| n.starts_with(".human-token.tmp."))
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }

    let mut saw_old = false;
    for old_path in old_paths {
        if old_path == target || real(old_path) == real(target) {
            continue;
        }
        let old_meta = match fs::metadata(old_path) {
            Ok(m) => m,
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(io_err_at("stat", old_path, e)),
        };
        if !old_meta.is_file() {
            return Err(AirportError::new(format!(
                "airport install: old human-token path is not a regular file: {}",
                old_path.display()
            )));
        }
        saw_old = true;
        let old_bytes = fs::read(old_path).map_err(|e| io_err_at("read", old_path, e))?;

        match fs::metadata(target) {
            Err(e) if e.kind() == ErrorKind::NotFound => {
                write_temp_and_rename(parent, target, &old_bytes)?;
                fs::remove_file(old_path).map_err(|e| io_err_at("unlink", old_path, e))?;
            }
            Ok(meta) if meta.is_file() => {
                let target_bytes = fs::read(target).map_err(|e| io_err_at("read", target, e))?;
                if target_bytes == old_bytes {
                    fs::set_permissions(target, fs::Permissions::from_mode(0o600))
                        .map_err(|e| io_err_at("chmod", target, e))?;
                    fs::remove_file(old_path).map_err(|e| io_err_at("unlink", old_path, e))?;
                } else {
                    let q_old = quote_shell(&old_path.to_string_lossy());
                    let q_target = quote_shell(&target.to_string_lossy());
                    let q_url = quote_shell(&server_url_file.to_string_lossy());
                    return Err(AirportError::new(format!(
                        "airport install: conflicting human-token files at {} and {}; check which token is live with:\n  printf 'Authorization: Bearer %s\\n' \"$(cat {q_old})\" | curl -H @- \"$(cat {q_url})/api/v1/auth/me\"\n  printf 'Authorization: Bearer %s\\n' \"$(cat {q_target})\" | curl -H @- \"$(cat {q_url})/api/v1/auth/me\"\n(200 = live, 401 = stale; remove the stale file and re-run airport install)",
                        old_path.display(),
                        target.display(),
                    )));
                }
            }
            Ok(_) => {
                return Err(AirportError::new(format!(
                    "airport install: human-token target is not a regular file: {}",
                    target.display()
                )));
            }
            Err(e) => return Err(io_err_at("stat", target, e)),
        }
    }

    if !saw_old {
        match fs::metadata(target) {
            Ok(meta) if meta.is_file() => {
                fs::set_permissions(target, fs::Permissions::from_mode(0o600))
                    .map_err(|e| io_err_at("chmod", target, e))?;
            }
            Ok(_) => {
                return Err(AirportError::new(format!(
                    "airport install: human-token target is not a regular file: {}",
                    target.display()
                )));
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => return Err(io_err_at("stat", target, e)),
        }
    }

    Ok(())
}

fn write_temp_and_rename(parent: &Path, target: &Path, bytes: &[u8]) -> Result<(), AirportError> {
    static TEMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let pid = std::process::id();
    let seq = TEMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp = parent.join(format!(".human-token.tmp.{pid}.{seq}"));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)
        .map_err(|e| io_err_at("open", &tmp, e))?;
    let res = file
        .write_all(bytes)
        .map_err(|e| io_err_at("write", &tmp, e))
        .and_then(|()| file.sync_all().map_err(|e| io_err_at("fsync", &tmp, e)))
        .and_then(|()| {
            drop(file);
            fs::rename(&tmp, target).map_err(|e| io_err_at("rename", target, e))
        });
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}
