//! Per-user macOS launchd service management for `airport-server`.

use crate::AirportError;
use crate::http::{
    ADMIN_TOKEN_FILE_ENV, BaseUrl, HttpClient, RetryPolicy, SERVER_HOME_ENV, SERVER_URL_FILE_ENV,
    Transport, UreqTransport, trimmed_env as trimmed,
};
use crate::version::short_commit;
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions, SystemRunner};
use airport_machine::{Clock, Env, SystemClock};
use airport_protocol::HealthResponse;
use std::collections::BTreeMap;
use std::ffi::OsString;
use std::fs::{self, DirBuilder};
use std::io;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

pub const DEFAULT_AGENT_LABEL: &str = "com.btimothy-har.airport.server";
pub const AGENT_LABEL_ENV: &str = "AIRPORT_SERVER_AGENT_LABEL";
pub const AGENT_DIR_ENV: &str = "AIRPORT_SERVER_AGENT_DIR";
pub const AGENT_LAUNCHCTL_ENV: &str = "AIRPORT_SERVER_AGENT_LAUNCHCTL";
pub const SERVER_MANAGED_ENV: &str = "AIRPORT_SERVER_MANAGED";
pub const SERVER_RESTART_INTERVAL_ENV: &str = "AIRPORT_RESTART_INTERVAL_SECS";
pub const SERVER_HERDR_SOCKET_ENV: &str = "AIRPORT_HERDR_SOCKET";

const BOOTOUT_WAIT_ATTEMPTS: usize = 20;
const BOOTOUT_WAIT_MS: u64 = 100;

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

fn escape_xml(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

pub fn render_agent_plist(
    label: &str,
    binary: &Path,
    server_home: &Path,
    env: &BTreeMap<String, String>,
) -> String {
    let log = escape_xml(&server_home.join("server.log").to_string_lossy());
    let bin = escape_xml(&binary.to_string_lossy());
    let lbl = escape_xml(label);
    let vars = env
        .iter()
        .map(|(k, v)| {
            format!(
                "\t\t<key>{}</key>\n\t\t<string>{}</string>",
                escape_xml(k),
                escape_xml(v)
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
         <!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
         <plist version=\"1.0\">\n<dict>\n\
         \t<key>Label</key>\n\t<string>{lbl}</string>\n\
         \t<key>ProgramArguments</key>\n\t<array>\n\t\t<string>{bin}</string>\n\t\t<string>serve</string>\n\t</array>\n\
         \t<key>EnvironmentVariables</key>\n\t<dict>\n{vars}\n\t</dict>\n\
         \t<key>RunAtLoad</key>\n\t<true/>\n\
         \t<key>KeepAlive</key>\n\t<true/>\n\
         \t<key>StandardOutPath</key>\n\t<string>{log}</string>\n\
         \t<key>StandardErrorPath</key>\n\t<string>{log}</string>\n\
         </dict>\n</plist>\n"
    )
}

fn replace_file(target: &Path, content: &str) -> io::Result<()> {
    let mut staged = OsString::from(target.as_os_str());
    staged.push(format!(".new-{}", std::process::id()));
    let staged_path = PathBuf::from(staged);
    let res = fs::write(&staged_path, content).and_then(|()| fs::rename(&staged_path, target));
    if res.is_err() {
        let _ = fs::remove_file(&staged_path);
    }
    res
}
fn is_valid_label(label: &str) -> bool {
    let mut b = label.bytes();
    b.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && b.all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-'))
}

pub(crate) fn resolve_path(cwd: &Path, input: &Path) -> PathBuf {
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

pub(crate) fn default_server_home(user_home: &Path, cwd: &Path) -> PathBuf {
    resolve_path(cwd, &user_home.join(".local/state/airport-server"))
}

pub(crate) fn server_home_from_env(env: &dyn Env, user_home: &Path, cwd: &Path) -> PathBuf {
    if let Some(explicit) = trimmed(env, SERVER_HOME_ENV) {
        resolve_path(cwd, Path::new(&explicit))
    } else if let Some(xdg) = trimmed(env, "XDG_STATE_HOME") {
        resolve_path(cwd, &Path::new(&xdg).join("airport-server"))
    } else {
        default_server_home(user_home, cwd)
    }
}

fn resolve_server_home(env: &dyn Env, user_home: &Path, cwd: &Path) -> PathBuf {
    if let Some(url_file) = trimmed(env, SERVER_URL_FILE_ENV) {
        return resolve_path(cwd, Path::new(&url_file))
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("/"));
    }
    server_home_from_env(env, user_home, cwd)
}

fn resolve_herdr_socket(
    env: &dyn Env,
    user_home: &Path,
    cwd: &Path,
) -> Result<PathBuf, AirportError> {
    let endpoint = airport_machine::HerdrEndpoint::resolve_from_vars(
        trimmed(env, SERVER_HERDR_SOCKET_ENV)
            .or_else(|| trimmed(env, "HC_SOCKET"))
            .as_deref(),
        trimmed(env, "HC_SESSION").as_deref(),
        trimmed(env, "XDG_RUNTIME_DIR").as_deref(),
        trimmed(env, "XDG_STATE_HOME").as_deref(),
        user_home.to_str(),
    )
    .map_err(|e| fail(format!("cannot resolve Herdr socket path: {e}")))?;
    Ok(resolve_path(cwd, endpoint.socket_path()))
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
    let user_home = crate::auth::user_home(env)?;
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
    let domain = format!("gui/{}", ctx.uid);
    let service = format!("{domain}/{}", cfg.label);
    let bin = ctx.install_dir.join("bin/airport-server");
    let srv_home = resolve_server_home(ctx.env, ctx.user_home, ctx.cwd);
    let home_str = srv_home.to_string_lossy().into_owned();
    let launchctl = |args: &[&str]| ctx.runner.run(&cfg.launchctl, args, RunOptions::default());
    let server_status = || {
        let env_pair = [(SERVER_HOME_ENV, home_str.clone())];
        ctx.runner.run(
            &bin.to_string_lossy(),
            &["status"],
            RunOptions {
                env: &env_pair,
                ..RunOptions::default()
            },
        )
    };
    match action {
        ServerAgentAction::On => {
            let interval = trimmed(ctx.env, SERVER_RESTART_INTERVAL_ENV);
            if let Some(val) = &interval
                && (!val.bytes().all(|b| b.is_ascii_digit()) || val.parse::<u64>().is_err())
            {
                return Err(fail(format!(
                    "invalid {SERVER_RESTART_INTERVAL_ENV} {val}: use a non-negative integer number of seconds"
                )));
            }
            if !is_file(&bin) {
                return Err(fail(format!(
                    "server binary not installed at {}: install with SERVER=1 first",
                    bin.display()
                )));
            }
            let loaded_before = launchctl(&["print", &service]).code == 0;
            if !loaded_before {
                let existing = server_status();
                if existing.code == 0 {
                    return Err(fail(format!(
                        "a server is already running for {} ({}) outside launchd: stop it first",
                        srv_home.display(),
                        existing.stdout.trim()
                    )));
                }
            }
            let human_token = crate::auth::resolve_human_token(
                ctx.env,
                Some(ctx.user_home),
                Some(ctx.cwd),
                Some(&srv_home),
            )?
            .path;
            if let Some(agent_dir) = cfg.plist_path.parent() {
                fs::create_dir_all(agent_dir).map_err(|e| io_fail("create", agent_dir, e))?;
            }
            DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(&srv_home)
                .map_err(|e| io_fail("create", &srv_home, e))?;

            let mut plist_env = BTreeMap::from([
                (SERVER_HOME_ENV.into(), home_str),
                (SERVER_MANAGED_ENV.into(), "1".into()),
                (
                    ADMIN_TOKEN_FILE_ENV.into(),
                    human_token.to_string_lossy().into_owned(),
                ),
            ]);
            if let Some(bind) = trimmed(ctx.env, "AIRPORT_BIND") {
                plist_env.insert("AIRPORT_BIND".into(), bind);
            }
            if let Some(secs) = interval {
                plist_env.insert(SERVER_RESTART_INTERVAL_ENV.into(), secs);
            }
            let herdr_socket = resolve_herdr_socket(ctx.env, ctx.user_home, ctx.cwd)?;
            plist_env.insert(
                SERVER_HERDR_SOCKET_ENV.into(),
                herdr_socket.to_string_lossy().into_owned(),
            );
            let ap_home = if let Some(explicit) = trimmed(ctx.env, "AIRPORT_HOME") {
                resolve_path(ctx.cwd, Path::new(&explicit))
            } else if let Some(xdg) = trimmed(ctx.env, "XDG_STATE_HOME") {
                resolve_path(ctx.cwd, &Path::new(&xdg).join("airport"))
            } else {
                resolve_path(ctx.cwd, &ctx.user_home.join(".local/state/airport"))
            };
            plist_env.insert(
                "AIRPORT_HOME".into(),
                ap_home.to_string_lossy().into_owned(),
            );
            if let Some(path_val) = trimmed(ctx.env, "PATH") {
                plist_env.insert("PATH".into(), path_val);
            }
            for key in ["HERDR_APP_HOME", "PI_CODING_AGENT_DIR"] {
                if let Some(val) = trimmed(ctx.env, key) {
                    let resolved = resolve_path(ctx.cwd, Path::new(&val));
                    plist_env.insert(key.into(), resolved.to_string_lossy().into_owned());
                }
            }
            let plist = render_agent_plist(&cfg.label, &bin, &srv_home, &plist_env);
            replace_file(&cfg.plist_path, &plist)
                .map_err(|e| io_fail("write", &cfg.plist_path, e))?;
            fs::set_permissions(&cfg.plist_path, fs::Permissions::from_mode(0o644))
                .map_err(|e| io_fail("chmod", &cfg.plist_path, e))?;

            if loaded_before {
                let bootout = launchctl(&["bootout", &service]);
                let mut gone = false;
                for _ in 0..BOOTOUT_WAIT_ATTEMPTS {
                    if launchctl(&["print", &service]).code != 0 {
                        gone = true;
                        break;
                    }
                    ctx.clock.sleep(Duration::from_millis(BOOTOUT_WAIT_MS));
                }
                if !gone {
                    let detail = if bootout.code != 0 {
                        format!(" ({})", detail_or_exit(&bootout))
                    } else {
                        String::new()
                    };
                    return Err(fail(format!(
                        "{} did not unload after bootout{detail} (it is still loaded); plist kept at {}: run `airport server-agent off`, then `on`",
                        cfg.label,
                        cfg.plist_path.display()
                    )));
                }
            }
            let plist_str = cfg.plist_path.to_string_lossy().into_owned();
            let loaded = launchctl(&["bootstrap", &domain, &plist_str]);
            if loaded.code != 0 {
                return Err(fail(format!(
                    "launchctl bootstrap failed ({}); plist kept at {} and the agent is off",
                    detail_or_exit(&loaded),
                    cfg.plist_path.display()
                )));
            }
            Ok(format!(
                "Server agent on: {} ({}).",
                cfg.label,
                cfg.plist_path.display()
            ))
        }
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
                let st = server_status();
                if st.code == 0 {
                    let url = st.stdout.trim();
                    let client = HttpClient::with_parts(
                        ctx.transport,
                        ctx.clock,
                        BaseUrl::Static(url.into()),
                        None,
                        RetryPolicy::default(),
                    );
                    // Health probe is best-effort: keep `up (<url>)` on any error.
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
