use crate::http::{BaseUrl, HttpClient, RetryPolicy, Transport, UreqTransport};
use crate::run::{CommandOutput, CommandRunner, RunOptions, SystemRunner};
use crate::version::short_commit;
use crate::{AirportError, Clock, Env, SystemClock};
use airport_protocol::HealthResponse;
use std::ffi::CStr;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

pub const DEFAULT_AGENT_LABEL: &str = "com.btimothy-har.airport.server";
pub const AGENT_LABEL_ENV: &str = "AIRPORT_SERVER_AGENT_LABEL";
pub const AGENT_DIR_ENV: &str = "AIRPORT_SERVER_AGENT_DIR";
pub const AGENT_LAUNCHCTL_ENV: &str = "AIRPORT_SERVER_AGENT_LAUNCHCTL";
pub const SERVER_HOME_ENV: &str = "AIRPORT_SERVER_HOME";
pub const SERVER_URL_FILE_ENV: &str = "AIRPORT_SERVER_URL_FILE";

const HEALTH_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServerAgentAction {
    On,
    Off,
    Restart,
    Status,
}

impl ServerAgentAction {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "on" => Some(Self::On),
            "off" => Some(Self::Off),
            "restart" => Some(Self::Restart),
            "status" => Some(Self::Status),
            _ => None,
        }
    }
}

pub struct ServerAgentContext<'a, R: CommandRunner, T: Transport, C: Clock> {
    pub install_dir: &'a Path,
    pub user_home: &'a Path,
    pub cwd: &'a Path,
    pub env: &'a dyn Env,
    pub runner: &'a R,
    pub transport: &'a T,
    pub clock: &'a C,
    pub is_macos: bool,
    pub uid: u32,
}

struct AgentConfig {
    label: String,
    plist_path: PathBuf,
    launchctl: String,
}

fn fail(msg: impl std::fmt::Display) -> AirportError {
    AirportError::new(format!("airport server-agent: {msg}"))
}

fn io_fail(verb: &str, path: &Path, err: io::Error) -> AirportError {
    fail(format!("could not {verb} {}: {err}", path.display()))
}

fn trimmed(env: &dyn Env, key: &str) -> Option<String> {
    env.get(key)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn is_valid_label(label: &str) -> bool {
    let mut b = label.bytes();
    b.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && b.all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

fn resolve_path(cwd: &Path, input: &Path) -> PathBuf {
    let joined = if input.is_absolute() {
        input.to_path_buf()
    } else {
        cwd.join(input)
    };
    let mut out = PathBuf::new();
    for c in joined.components() {
        match c {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(c.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            Component::Normal(part) => out.push(part),
        }
    }
    out
}

fn resolve_config(
    env: &dyn Env,
    user_home: &Path,
    cwd: &Path,
) -> Result<AgentConfig, AirportError> {
    let (raw_label, raw_dir, raw_launchctl) = (
        trimmed(env, AGENT_LABEL_ENV),
        trimmed(env, AGENT_DIR_ENV),
        trimmed(env, AGENT_LAUNCHCTL_ENV),
    );
    let n = usize::from(raw_label.is_some())
        + usize::from(raw_dir.is_some())
        + usize::from(raw_launchctl.is_some());
    if n > 0 && n < 3 {
        return Err(fail(format!(
            "{AGENT_LABEL_ENV}, {AGENT_DIR_ENV}, and {AGENT_LAUNCHCTL_ENV} must all be set together"
        )));
    }
    let label = raw_label.unwrap_or_else(|| DEFAULT_AGENT_LABEL.into());
    if !is_valid_label(&label) {
        return Err(fail(format!(
            "invalid label {label}: use letters, digits, dots, underscores or hyphens starting with a letter or digit"
        )));
    }
    let raw_agent_dir = raw_dir
        .map(PathBuf::from)
        .unwrap_or_else(|| user_home.join("Library/LaunchAgents"));
    let plist_path = resolve_path(cwd, &raw_agent_dir).join(format!("{label}.plist"));
    Ok(AgentConfig {
        label,
        plist_path,
        launchctl: raw_launchctl.unwrap_or_else(|| "launchctl".into()),
    })
}

fn resolve_server_home(env: &dyn Env, user_home: &Path, cwd: &Path) -> PathBuf {
    if let Some(url_file) = trimmed(env, SERVER_URL_FILE_ENV) {
        return resolve_path(cwd, Path::new(&url_file))
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("/"));
    }
    let base = if let Some(explicit) = trimmed(env, SERVER_HOME_ENV) {
        PathBuf::from(explicit)
    } else if let Some(xdg) = trimmed(env, "XDG_STATE_HOME") {
        PathBuf::from(xdg).join("airport-server")
    } else {
        env.get("HOME")
            .filter(|v| !v.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| user_home.to_path_buf())
            .join(".local/state/airport-server")
    };
    resolve_path(cwd, &base)
}

fn output_detail(out: &CommandOutput) -> &str {
    (if out.stderr.is_empty() {
        &out.stdout
    } else {
        &out.stderr
    })
    .trim()
}

fn detail_or_exit(out: &CommandOutput) -> String {
    let d = output_detail(out);
    if d.is_empty() {
        format!("exit {}", out.code)
    } else {
        d.into()
    }
}

fn is_file(path: &Path) -> bool {
    fs::metadata(path).map(|m| m.is_file()).unwrap_or(false)
}

fn system_user_home(env: &dyn Env) -> PathBuf {
    if let Some(home) = env.get("HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(home);
    }
    // SAFETY: `getuid`/`getpwuid` are standard POSIX calls; `pw_dir` is copied immediately.
    unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if !pw.is_null() && !(*pw).pw_dir.is_null() {
            let dir = CStr::from_ptr((*pw).pw_dir).to_string_lossy();
            if !dir.is_empty() {
                return PathBuf::from(dir.into_owned());
            }
        }
    }
    PathBuf::from("/")
}

pub fn run_server_agent_process(
    action: ServerAgentAction,
    env: &dyn Env,
    install_dir: Option<&Path>,
) -> Result<String, AirportError> {
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    let fallback = std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| cwd.clone());
    let user_home = system_user_home(env);
    let (runner, clock) = (SystemRunner, SystemClock);
    let transport = UreqTransport::with_timeouts(HEALTH_PROBE_TIMEOUT, HEALTH_PROBE_TIMEOUT);
    // SAFETY: `getuid` has no preconditions and returns the process's real UID.
    let uid = unsafe { libc::getuid() };
    server_agent(
        action,
        &ServerAgentContext {
            install_dir: install_dir.unwrap_or(&fallback),
            user_home: &user_home,
            cwd: &cwd,
            env,
            runner: &runner,
            transport: &transport,
            clock: &clock,
            is_macos: cfg!(target_os = "macos"),
            uid,
        },
    )
}

pub fn server_agent<R: CommandRunner, T: Transport, C: Clock>(
    action: ServerAgentAction,
    ctx: &ServerAgentContext<'_, R, T, C>,
) -> Result<String, AirportError> {
    if !ctx.is_macos {
        return Err(fail("only supported on macOS"));
    }
    let cfg = resolve_config(ctx.env, ctx.user_home, ctx.cwd)?;
    let service = format!("gui/{}/{}", ctx.uid, cfg.label);
    let bin = ctx.install_dir.join("bin/airport-server");
    let srv_home = resolve_server_home(ctx.env, ctx.user_home, ctx.cwd);
    let launchctl = |args: &[&str]| ctx.runner.run(&cfg.launchctl, args, RunOptions::default());

    match action {
        ServerAgentAction::On => Err(AirportError::new("server-agent on is not implemented yet")),
        ServerAgentAction::Off => {
            let out = launchctl(&["bootout", &service]);
            if !matches!(out.code, 0 | 3 | 113) {
                return Err(fail(format!(
                    "launchctl bootout failed: {}",
                    detail_or_exit(&out)
                )));
            }
            if let Err(err) = fs::remove_file(&cfg.plist_path)
                && err.kind() != io::ErrorKind::NotFound
            {
                return Err(io_fail("remove", &cfg.plist_path, err));
            }
            Ok(format!("Server agent off: {}.", cfg.label))
        }
        ServerAgentAction::Restart => {
            let printed = launchctl(&["print", &service]);
            if matches!(printed.code, 3 | 113) {
                return Err(fail(format!(
                    "{} is not loaded: run `airport server-agent on` to start it",
                    cfg.label
                )));
            }
            if printed.code != 0 {
                return Err(fail(format!(
                    "launchctl print failed: {}",
                    detail_or_exit(&printed)
                )));
            }
            let out = launchctl(&["kickstart", "-k", &service]);
            if out.code != 0 {
                return Err(fail(format!(
                    "launchctl kickstart failed: {}",
                    detail_or_exit(&out)
                )));
            }
            Ok(format!("Server agent restarted: {}.", cfg.label))
        }
        ServerAgentAction::Status => {
            let plist_state = if cfg.plist_path.exists() {
                format!("installed ({})", cfg.plist_path.display())
            } else {
                format!("absent ({})", cfg.plist_path.display())
            };
            let agent_state = if launchctl(&["print", &service]).code == 0 {
                "loaded"
            } else {
                "not loaded"
            };
            let server_state = if is_file(&bin) {
                let env_pair = [(SERVER_HOME_ENV, srv_home.to_string_lossy().into_owned())];
                let st = ctx.runner.run(
                    &bin.to_string_lossy(),
                    &["status"],
                    RunOptions {
                        env: &env_pair,
                        ..RunOptions::default()
                    },
                );
                if st.code == 0 {
                    let url = st.stdout.trim();
                    let retry = RetryPolicy {
                        window: Duration::ZERO,
                        ..RetryPolicy::default()
                    };
                    let client = HttpClient::with_parts(
                        ctx.transport,
                        ctx.clock,
                        BaseUrl::Static(url.into()),
                        None,
                        retry,
                    );
                    let commit = client
                        .request_json::<HealthResponse>("GET", "/api/v1/health", false)
                        .ok()
                        .map(|h| h.commit.trim().to_string())
                        .unwrap_or_default();
                    if commit.is_empty() {
                        format!("up ({url})")
                    } else {
                        format!("up ({url}, build {})", short_commit(&commit))
                    }
                } else {
                    let d = output_detail(&st);
                    format!("down ({})", if d.is_empty() { "not running" } else { d })
                }
            } else {
                format!("not installed ({})", bin.display())
            };
            Ok(format!(
                "label: {}\nplist: {plist_state}\nagent: {agent_state}\nserver: {server_state}",
                cfg.label
            ))
        }
    }
}

#[cfg(test)]
#[path = "server_agent_tests.rs"]
mod tests;
