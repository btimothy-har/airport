//! Flight launch helpers (role/charter rendering, terminal naming, pilot tokens, and cross-tower
//! launch lock), matching `program/flights/launch.ts` and `program/server-store.ts`.

use crate::auth::{airport_home, atomic_symlink, user_home};
use crate::copies::mkdir_0700;
use crate::extras::{LockGuard, try_lock_at};
use crate::flight_state::{end_terminal, is_main, others_in_worktree};
use crate::herdr::{hc_json, live_terminals};
use crate::http::{
    ADMIN_TOKEN_FILE_ENV, HttpClient, SERVER_URL_ENV, SERVER_URL_FILE_ENV, ServerConfig,
    TOKEN_FILE_ENV, encode_segment,
};
use crate::run::CommandRunner;
use crate::text::escape_braces;
use crate::{AirportError, Clock, Env};
use airport_protocol::{
    FlightEffort, FlightRecord, MintTokenRequest, MintTokenResponse, ReleaseAllTicketsRequest,
    ReleaseAllTicketsResponse, SessionListResponse, TokenRole, Tower,
};
use serde::de::IgnoredAny;
use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

pub const FLIGHT_TEMPLATE: &str = "prompts/templates/FLIGHT_TEMPLATE.md";
pub const LAUNCH_GAP_MS: i64 = 5_000;
const LAUNCH_LOCK_STALE: Duration = Duration::from_secs(30);
const LAUNCH_LOCK_WAIT_MS: i64 = 60_000;
const LAUNCH_LOCK_POLL_MS: u64 = 50;
const REPO_RESTART: &str = "Your session ended and was started again. Your worktree holds your earlier work: check `git status` and `git log`. The tickets you had claimed went back to the queue: wait for the controller.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchRestart {
    Continued,
    Remade { was: String },
}

#[derive(Debug, Clone, Copy)]
pub struct LaunchSpec<'a> {
    pub tower_label: &'a str,
    pub main: &'a Path,
    pub worktree: Option<&'a Path>,
    pub restart: Option<&'a LaunchRestart>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LaunchError {
    pub error: AirportError,
    pub still_running: bool,
}

impl From<AirportError> for LaunchError {
    fn from(error: AirportError) -> Self {
        Self {
            error,
            still_running: false,
        }
    }
}

pub struct LaunchContext<'a> {
    pub runner: &'a dyn CommandRunner,
    pub env: &'a dyn Env,
    pub clock: &'a dyn Clock,
    pub cfg: &'a ServerConfig,
    pub caller: &'a HttpClient,
    pub install_dir: Option<&'a Path>,
    pub user_home: Option<&'a Path>,
}

pub(crate) fn io_err(op: &str, path: &Path, err: io::Error) -> AirportError {
    AirportError::new(format!("cannot {op} {}: {err}", path.display()))
}

/// Fills `{{flight}}`, `{{tower}}`, and `{{where}}` in one pass, pulling apart `{{`, `{%`, `{#`.
pub fn flight_role(template: &str, flight: &FlightRecord, tower_label: &str) -> String {
    let where_text = format!("in the {} repository", flight.repo.label);
    let (mut out, mut rest) = (String::with_capacity(template.len()), template);
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        if let Some((key, tail)) = after.split_once("}}")
            && let Some(v) = match key {
                "flight" => Some(flight.id.as_str()),
                "tower" => Some(tower_label),
                "where" => Some(where_text.as_str()),
                _ => None,
            }
        {
            out.push_str(&escape_braces(v));
            rest = tail;
            continue;
        }
        // Advance one brace on a miss so `{{{flight}}` matches `{{flight}}` at offset 1, like the TS regex.
        out.push('{');
        rest = &rest[start + 1..];
    }
    out.push_str(rest);
    out
}

pub fn flight_charter(flight: &FlightRecord, restart: Option<&LaunchRestart>) -> String {
    let prefix = match restart {
        Some(LaunchRestart::Continued) => format!("{REPO_RESTART}\n\n"),
        Some(LaunchRestart::Remade { was }) => format!(
            "Your session ended and was started again. Your earlier working copy {was} was gone: this is a new one, cut from the default branch as just fetched, so what was not committed and pushed from the old one is not here. The tickets you had claimed went back to the queue: wait for the controller.\n\n"
        ),
        None => String::new(),
    };
    format!(
        "{prefix}# Assigned scope: {}\n\n{}",
        flight.title, flight.charter
    )
}

pub fn terminal_name(id: &str, title: &str) -> String {
    let (mut slug, mut sep) = (String::with_capacity(title.len()), false);
    for ch in title.chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            slug.push(ch);
            sep = false;
        } else if !sep {
            slug.push('-');
            sep = true;
        }
    }
    let slug = slug.trim_matches('-');
    let raw = if slug.is_empty() {
        id.to_string()
    } else {
        format!("{id}-{slug}")
    };
    let cut = &raw[..raw.len().min(32)];
    cut.strip_suffix('-').unwrap_or(cut).to_string()
}

fn write_file_0600(path: &Path, content: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        mkdir_0700(parent)?;
    }
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)?.write_all(content.as_bytes())
}

pub fn flight_token_path(home: &Path, space: &str, id: &str) -> PathBuf {
    home.join("spaces")
        .join(space)
        .join(format!("flight-{id}.token"))
}

fn flight_token_id_path(home: &Path, space: &str, id: &str) -> PathBuf {
    home.join("spaces")
        .join(space)
        .join(format!("flight-{id}.token-id"))
}

pub fn flight_role_path(home: &Path, space: &str, id: &str) -> PathBuf {
    home.join("spaces")
        .join(space)
        .join(format!("flight-{id}.md"))
}

fn delete_token(admin: &HttpClient, token_id: &str) -> Result<(), AirportError> {
    let path = format!("/api/v1/tokens/{}", encode_segment(token_id));
    match admin.request_json::<IgnoredAny>("DELETE", &path, true) {
        Ok(_) => Ok(()),
        Err(e) if e.status == 404 => Ok(()),
        Err(e) => Err(AirportError::new(e.message)),
    }
}

pub fn revoke_flight_token(
    cfg: &ServerConfig,
    env: &dyn Env,
    home: &Path,
    space: &str,
    id: &str,
) -> Result<(), AirportError> {
    let (link, id_file) = (
        flight_token_path(home, space, id),
        flight_token_id_path(home, space, id),
    );
    let token_id = fs::read_to_string(&id_file)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if !token_id.is_empty() {
        delete_token(&cfg.admin_client(env)?, &token_id)?;
    }
    let _ = fs::remove_file(&link);
    let _ = fs::remove_file(&id_file);
    Ok(())
}

pub fn mint_flight_token(
    cfg: &ServerConfig,
    env: &dyn Env,
    home: &Path,
    space: &str,
    id: &str,
    terminal: &str,
) -> Result<(), AirportError> {
    let admin = cfg.admin_client(env)?;
    let req = MintTokenRequest {
        role: TokenRole::Pilot,
        tower_id: Some(space.into()),
        flight_id: Some(id.into()),
        terminal_key: Some(terminal.into()),
    };
    let minted: MintTokenResponse = admin
        .post_json("/api/v1/tokens", &req, true)
        .map_err(|e| AirportError::new(e.message))?;
    let target = Path::new(&minted.token_file);
    if !target.is_absolute() {
        let _ = delete_token(&admin, &minted.token_id);
        return Err(AirportError::new(
            "server returned a non-absolute token_file path",
        ));
    }
    let (link, id_file) = (
        flight_token_path(home, space, id),
        flight_token_id_path(home, space, id),
    );
    let write_res = write_file_0600(&id_file, &format!("{}\n", minted.token_id))
        .map_err(|e| io_err("write", &id_file, e))
        .and_then(|()| atomic_symlink(target, &link).map_err(|e| io_err("symlink", &link, e)));
    if let Err(err) = write_res {
        let _ = delete_token(&admin, &minted.token_id);
        let _ = fs::remove_file(&id_file);
        return Err(err);
    }
    Ok(())
}

struct SettledGuard<'a> {
    clock: &'a dyn Clock,
    settled_file: PathBuf,
    _lock: LockGuard,
}

impl Drop for SettledGuard<'_> {
    fn drop(&mut self) {
        let temp = self
            .settled_file
            .with_extension(format!("{}.new", std::process::id()));
        if write_file_0600(&temp, &format!("{}\n", self.clock.epoch_ms())).is_ok() {
            let _ = fs::rename(&temp, &self.settled_file);
        }
    }
}

/// Runs `launch` under `~/.local/state/airport-launch.lock` at least `LAUNCH_GAP_MS` after the
/// previous launch settled. The settled file is advisory and never fails a launch; the drop guard
/// writes the settled timestamp and releases the lock even on error or panic.
pub fn spaced<T, F>(clock: &dyn Clock, home: &Path, id: &str, launch: F) -> Result<T, AirportError>
where
    F: FnOnce() -> Result<T, AirportError>,
{
    let dir = home.join(".local/state");
    mkdir_0700(&dir).map_err(|e| io_err("create", &dir, e))?;
    let (lock, settled_file) = (
        dir.join("airport-launch.lock"),
        dir.join("airport-launch-settled"),
    );
    let deadline = clock.epoch_ms() + LAUNCH_LOCK_WAIT_MS;
    let guard = loop {
        if let Some(g) = try_lock_at(&lock, LAUNCH_LOCK_STALE, SystemTime::now())
            .map_err(|e| io_err("lock", &lock, e))?
        {
            break g;
        }
        if clock.epoch_ms() >= deadline {
            return Err(AirportError::new(format!(
                "flight {id} did not start: other launches held {} for a minute: try again shortly",
                lock.display()
            )));
        }
        clock.sleep(Duration::from_millis(LAUNCH_LOCK_POLL_MS));
    };
    let _settled = SettledGuard {
        clock,
        settled_file: settled_file.clone(),
        _lock: guard,
    };
    let settled = fs::read_to_string(&settled_file)
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0) as i64;
    let wait_ms = (settled + LAUNCH_GAP_MS - clock.epoch_ms()).min(LAUNCH_GAP_MS);
    if wait_ms > 0 {
        clock.sleep(Duration::from_millis(wait_ms as u64));
    }
    launch()
}

pub(crate) fn release_all_tickets(
    cfg: &ServerConfig,
    env: &dyn Env,
    space: &str,
    session: &str,
    reason: &str,
) -> Result<Vec<i64>, AirportError> {
    let client = if session.starts_with(&format!("{space}/"))
        || cfg.resolve_host_token_file(env).is_none()
    {
        cfg.controller_client(env, space)?
    } else {
        cfg.admin_client(env)?
    };
    let req = ReleaseAllTicketsRequest {
        holder: session.into(),
        reason: reason.into(),
    };
    let res: ReleaseAllTicketsResponse = client
        .post_json("/api/v1/tickets/release-all", &req, true)
        .map_err(|e| AirportError::new(e.message))?;
    Ok(res.tickets.into_iter().map(|t| t.id).collect())
}

/// Writes `flight-<id>.md`, launches omp under the cross-tower lock, mints its pilot token, waits
/// up to 5 s, checks continued starts against `others_in_worktree`, and records via `record`.
/// Rolls back terminal, token, and tickets on failure (`still_running = true` when the terminal
/// could not be ended and did not exit).
pub fn launch_flight<F>(
    ctx: &LaunchContext<'_>,
    tower: &Tower,
    flight: &FlightRecord,
    spec: &LaunchSpec<'_>,
    record: F,
) -> Result<String, LaunchError>
where
    F: FnOnce(&FlightRecord) -> Result<(), AirportError>,
{
    let nested_parent = match &tower.controller {
        Some(c) => live_terminals(ctx.runner)?
            .get(&c.terminal)
            .is_some_and(|i| i.state == "live")
            .then_some(c.terminal.as_str()),
        None => None,
    };
    let home = airport_home(ctx.env)?;
    let uhome = match ctx.user_home {
        Some(p) => p.to_path_buf(),
        None => user_home(ctx.env)?,
    };
    let install = ctx.install_dir.ok_or_else(|| {
        AirportError::new(format!(
            "cannot read {FLIGHT_TEMPLATE}: airport is not installed"
        ))
    })?;
    let tpl_path = install.join(FLIGHT_TEMPLATE);
    let tpl = fs::read_to_string(&tpl_path).map_err(|e| io_err("read", &tpl_path, e))?;
    let role_path = flight_role_path(&home, &tower.id, &flight.id);
    if let Some(p) = role_path.parent() {
        mkdir_0700(p).map_err(|e| io_err("create", p, e))?;
    }
    fs::write(&role_path, flight_role(&tpl, flight, spec.tower_label))
        .map_err(|e| io_err("write", &role_path, e))?;

    let term_name = terminal_name(&flight.id, &flight.title);
    let pick = match flight.effort {
        Some(FlightEffort::Lo) => Some(("smol", "low")),
        Some(FlightEffort::Hi) => Some(("slow", "high")),
        _ => None,
    };
    let choose = pick.map_or_else(String::new, |(r, t)| {
        format!("case \"$(omp config get modelRoles --json 2> /dev/null)\" in *'\"{r}\":'*) effort_flag=--model=@{r} ;; *) effort_flag=--thinking={t} ;; esac; ")
    });
    revoke_flight_token(ctx.cfg, ctx.env, &home, &tower.id, &flight.id)?;
    let (url_var, url_val) = match &ctx.cfg.url_file {
        Some(uf) => (SERVER_URL_FILE_ENV, uf.to_string_lossy().into_owned()),
        None => (SERVER_URL_ENV, ctx.cfg.url.clone().unwrap_or_default()),
    };
    let cont = if matches!(spec.restart, Some(LaunchRestart::Continued)) {
        " --continue"
    } else {
        ""
    };
    let eff = if pick.is_some() {
        " \"$effort_flag\""
    } else {
        ""
    };
    let line = format!(
        "{choose}unset {ADMIN_TOKEN_FILE_ENV}; {url_var}=\"${{12}}\" {TOKEN_FILE_ENV}=\"${{13}}\" AIRPORT_ROLE=flight AIRPORT_PID=$$ AIRPORT_HOME=\"$4\" AIRPORT_SPACE=\"$5\" AIRPORT_FLIGHT=\"$2\" AIRPORT_REPO=\"$7\" AIRPORT_REPO_LABEL=\"$8\" AIRPORT_MAIN=\"$9\" AIRPORT_FLIGHT_TITLE=\"${{11}}\" exec omp{cont}{eff} --config \"$3\" --system-prompt-template \"${{10}}\" --extension \"$6\" --extension \"${{6%/*/*}}/flight/index.ts\" --plugin-dir \"${{6%/*/*/*}}/prompts\" \"$1\""
    );
    let cwd = match spec.worktree {
        Some(wt) => match flight.copy.subfolder.as_deref().filter(|s| !s.is_empty()) {
            Some(sub) if wt.join(sub).is_dir() => wt.join(sub),
            _ => wt.to_path_buf(),
        },
        None => spec.main.to_path_buf(),
    };
    let shell = ctx
        .env
        .get("SHELL")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/bin/zsh".into());
    let charter = flight_charter(flight, spec.restart);
    let ps = |p: PathBuf| p.to_string_lossy().into_owned();
    let (yml, ext) = (
        ps(install.join("omp-session/flight/flight.yml")),
        ps(install.join("omp-session/shared/extension.ts")),
    );
    let (home_s, role_s, cwd_s, tok_s) = (
        ps(home.clone()),
        ps(role_path),
        ps(cwd),
        ps(flight_token_path(&home, &tower.id, &flight.id)),
    );
    let label_arg = format!("flight={}", flight.id);
    let mut args = vec!["run", "--bg", "--json", "--outlive-parent", "--no-notify"];
    if let Some(p) = nested_parent {
        args.extend(["--parent", p]);
    }
    args.extend([
        "--name", &term_name, "--cwd", &cwd_s, "--label", &label_arg, "--", &shell, "-lic", &line,
        "flight",
    ]);
    args.extend([
        charter.as_str(),
        &flight.id,
        &yml,
        &home_s,
        &tower.id,
        &ext,
        &tower.place_key,
    ]);
    args.extend([
        spec.tower_label,
        &flight.repo.main,
        &role_s,
        &flight.title,
        &url_val,
        &tok_s,
    ]);

    let reply: Value = spaced(ctx.clock, &uhome, &flight.id, || {
        hc_json(ctx.runner, &args).map_err(AirportError::from)
    })?;
    let address = reply["address"]
        .as_str()
        .ok_or_else(|| AirportError::new("hc run failed: missing address"))?
        .to_string();
    let session = format!("{}/{}@{address}", tower.id, flight.id);
    let mut exited = false;

    let outcome: Result<(), AirportError> = (|| {
        mint_flight_token(ctx.cfg, ctx.env, &home, &tower.id, &flight.id, &address)?;
        let waited: Value = hc_json(ctx.runner, &["wait", &address, "--timeout", "5", "--json"])?;
        exited = waited["reason"].as_str() == Some("exit");
        if exited {
            let printed =
                hc_json::<Value>(ctx.runner, &["read", &address, "--lines", "20", "--json"])
                    .ok()
                    .and_then(|r| r["text"].as_str().map(str::to_string))
                    .map(|t| {
                        let l: Vec<&str> = t.trim().split('\n').collect();
                        l[l.len().saturating_sub(20)..].join("\n")
                    })
                    .filter(|s| !s.is_empty());
            let code = match waited.get("exit_code") {
                Some(Value::Number(n)) => n.to_string(),
                Some(Value::Null) => "null".into(),
                _ => "undefined".into(),
            };
            let tail = printed.map(|p| format!(": {p}")).unwrap_or_default();
            return Err(AirportError::new(format!(
                "flight {} did not start (exit {code}){tail}",
                flight.id
            )));
        }
        if matches!(spec.restart, Some(LaunchRestart::Continued)) {
            let path = format!(
                "/api/v1/towers/{}/sessions?prefix={}",
                encode_segment(&tower.id),
                encode_segment(&session)
            );
            let rows: SessionListResponse = ctx
                .caller
                .request_json("GET", &path, true)
                .map_err(|e| AirportError::new(e.message))?;
            if let Some(wt) = rows
                .sessions
                .into_iter()
                .find(|r| r.key == session)
                .and_then(|r| r.worktree)
                .filter(|w| !w.is_empty())
                && !is_main(flight, Path::new(&wt))
            {
                let lc = if ctx.cfg.resolve_host_token_file(ctx.env).is_some() {
                    ctx.cfg.admin_client(ctx.env)?
                } else {
                    ctx.cfg.caller_client(ctx.env, &tower.id)?
                };
                let others =
                    others_in_worktree(ctx.runner, &lc, tower, flight, Path::new(&wt), None)?;
                if !others.is_empty() {
                    return Err(AirportError::new(format!(
                        "flight {} did not start: it went back into {wt}, the worktree of {}; bring it to the user",
                        flight.id,
                        others.join(", ")
                    )));
                }
            }
        }
        let mut next = flight.clone();
        next.terminal = address.clone();
        next.launched = ctx.clock.epoch_ms();
        record(&next)
    })();

    if let Err(err) = outcome {
        let left = end_terminal(ctx.runner, &address);
        let revoke_err = revoke_flight_token(ctx.cfg, ctx.env, &home, &tower.id, &flight.id)
            .err()
            .map(|e| e.message);
        let revoke_note = revoke_err
            .as_deref()
            .map(|m| format!("; token could not be revoked ({m})"))
            .unwrap_or_default();
        if let Some(left_msg) = left
            && !exited
        {
            return Err(LaunchError {
                error: AirportError::new(format!(
                    "{}; terminal {address} may still run: it could not be ended ({left_msg}); end it in Herdr{revoke_note}",
                    err.message
                )),
                still_running: true,
            });
        }
        let _ = release_all_tickets(
            ctx.cfg,
            ctx.env,
            &tower.id,
            &session,
            "the flight did not start",
        )?;
        let msg = if revoke_err.is_some() {
            format!("{}{revoke_note}", err.message)
        } else {
            err.message
        };
        return Err(LaunchError {
            error: AirportError::new(msg),
            still_running: false,
        });
    }
    Ok(address)
}

#[cfg(test)]
#[path = "launch_tests.rs"]
mod launch_flight_tests;

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV};
    use crate::test_env::env_of;
    use std::io::{BufRead, BufReader, Read};
    use std::net::TcpListener;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::time::{Instant, UNIX_EPOCH};

    pub(crate) struct FakeClock(pub(super) AtomicI64, pub(super) Mutex<Vec<u64>>);
    impl FakeClock {
        pub(crate) fn new(ms: i64) -> Self {
            Self(AtomicI64::new(ms), Mutex::new(Vec::new()))
        }
    }
    impl Clock for FakeClock {
        fn now(&self) -> Instant {
            Instant::now()
        }
        fn sleep(&self, d: Duration) {
            let ms = d.as_millis() as u64;
            self.1.lock().unwrap().push(ms);
            self.0.fetch_add(ms as i64, Ordering::SeqCst);
        }
        fn epoch_ms(&self) -> i64 {
            self.0.load(Ordering::SeqCst)
        }
    }

    fn temp_dir(tag: &str) -> PathBuf {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let raw = std::env::temp_dir().join(format!(
            "airport-launch-parts-{tag}-{}-{n}",
            std::process::id()
        ));
        fs::create_dir_all(&raw).unwrap();
        fs::canonicalize(&raw).unwrap()
    }

    #[cfg(unix)]
    fn backdate(path: &Path, secs_ago: i64) {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as i64;
        let tv = libc::timeval {
            tv_sec: (now - secs_ago) as libc::time_t,
            tv_usec: 0,
        };
        let times = [tv, tv];
        let cpath = CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::utimes(cpath.as_ptr(), times.as_ptr()) }, 0);
    }

    pub(crate) fn spawn_http(
        count: usize,
        handler: impl Fn(&str, &str) -> (u16, String) + Send + 'static,
    ) -> (String, std::thread::JoinHandle<Vec<(String, String)>>) {
        spawn_http_with_body(count, move |m, p, _| handler(m, p))
    }

    pub(crate) fn spawn_http_with_body(
        count: usize,
        handler: impl Fn(&str, &str, &[u8]) -> (u16, String) + Send + 'static,
    ) -> (String, std::thread::JoinHandle<Vec<(String, String)>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let bg = std::thread::spawn(move || {
            let mut seen = Vec::with_capacity(count);
            for _ in 0..count {
                let deadline = Instant::now() + Duration::from_secs(5);
                let mut s = loop {
                    match listener.accept() {
                        Ok((stream, _)) => break stream,
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                            assert!(
                                Instant::now() < deadline,
                                "spawn_http timed out waiting for request #{}",
                                seen.len() + 1
                            );
                            std::thread::sleep(Duration::from_millis(5));
                        }
                        Err(e) => panic!("accept failed: {e}"),
                    }
                };
                s.set_nonblocking(false).unwrap();
                let mut r = BufReader::new(s.try_clone().unwrap());
                let (mut first, mut len) = (String::new(), 0usize);
                r.read_line(&mut first).unwrap();
                loop {
                    let mut line = String::new();
                    if r.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        len = v.trim().parse().unwrap_or(0);
                    }
                }
                let mut req_body = vec![0u8; len];
                if len > 0 {
                    let _ = r.read_exact(&mut req_body);
                }
                let mut it = first.split_whitespace();
                let (m, p) = (
                    it.next().unwrap_or("").to_string(),
                    it.next().unwrap_or("").to_string(),
                );
                let (status, body) = handler(&m, &p, &req_body);
                seen.push((m, p));
                let resp = format!(
                    "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                let _ = s.write_all(resp.as_bytes());
            }
            seen
        });
        (url, bg)
    }

    #[test]
    fn formats_role_charter_and_terminal_name() {
        let f: FlightRecord = serde_json::from_value(serde_json::json!({
            "id": "kestrel-10", "title": "Fix parser", "charter": "Ship it",
            "repo": {"key": "/r", "label": "alpha", "main": "/r"}, "effort": null,
            "terminal": "", "launched": 0,
            "copy": {"kind": "full", "path": "/w", "branch": "wt/1", "base": "refs/heads/main"}
        }))
        .unwrap();
        assert_eq!(
            flight_role(
                "hi {{{flight}} on {{tower}} {{where}} {{unknown}}",
                &f,
                "t{{x}}{%y}{#z}"
            ),
            "hi {kestrel-10 on t{ {x}}{ %y}{ #z} in the alpha repository {{unknown}}"
        );
        assert_eq!(
            flight_charter(&f, None),
            "# Assigned scope: Fix parser\n\nShip it"
        );
        assert!(flight_charter(&f, Some(&LaunchRestart::Continued)).starts_with(REPO_RESTART));
        assert!(
            flight_charter(&f, Some(&LaunchRestart::Remade { was: "/old".into() }))
                .contains("earlier working copy /old was gone")
        );
        for (id, title, exp) in [
            ("kestrel-10", "Fix parser", "kestrel-10-fix-parser"),
            ("kestrel-10", "!!!", "kestrel-10"),
            ("x", "\u{212a}elvin \u{1F600} ok", "x-kelvin-ok"),
            (
                "nuthatch-99",
                "A very long flight title that exceeds thirty two chars",
                "nuthatch-99-a-very-long-flight-t",
            ),
            (
                "nuthatch-99",
                "abcdefghijklmnopqrst-z",
                "nuthatch-99-abcdefghijklmnopqrst",
            ),
        ] {
            assert_eq!(terminal_name(id, title), exp);
        }
    }

    #[test]
    fn spaced_enforces_gap_stale_steal_young_wait_and_release_on_error() {
        let uhome = temp_dir("spaced");
        let state = uhome.join(".local/state");
        fs::create_dir_all(&state).unwrap();
        let lock = state.join("airport-launch.lock");
        let settled = state.join("airport-launch-settled");
        let clock = FakeClock::new(10_000);
        for val in ["8000\n", "999999999\n", "bad\n"] {
            fs::write(&settled, val).unwrap();
            spaced(&clock, &uhome, "owl-10", || Ok(())).unwrap();
        }
        assert_eq!(*clock.1.lock().unwrap(), vec![3_000, 5_000]);

        // Failed launch still writes settled timestamp and frees lock.
        let err = spaced(&FakeClock::new(42_000), &uhome, "owl-10", || {
            Err::<(), _>(AirportError::new("boom"))
        })
        .unwrap_err();
        assert_eq!(err.message, "boom");
        assert!(!lock.exists());
        assert_eq!(fs::read_to_string(&settled).unwrap().trim(), "42000");

        // Stale lock (31 s old) is taken immediately with zero sleep.
        #[cfg(unix)]
        {
            fs::create_dir(&lock).unwrap();
            backdate(&lock, 31);
            let c = FakeClock::new(90_000);
            spaced(&c, &uhome, "owl-10", || Ok(())).unwrap();
            assert!(c.1.lock().unwrap().is_empty());
            assert!(!lock.exists());

            // Young lock (25 s old) is waited on and times out after 60 s.
            fs::create_dir(&lock).unwrap();
            backdate(&lock, 25);
            let c2 = FakeClock::new(90_000);
            let timeout = spaced(&c2, &uhome, "owl-10", || Ok(())).unwrap_err();
            assert!(timeout.message.contains("held") && timeout.message.contains("for a minute"));
            assert!(!c2.1.lock().unwrap().is_empty());
        }
        let _ = fs::remove_dir_all(&uhome);
    }

    #[test]
    fn mint_and_revoke_flight_token_manage_symlink_404_and_non_absolute_rejection() {
        let dir = temp_dir("tokens");
        let (home, admin_tok, pilot_tok) = (
            dir.join("home"),
            dir.join("human-token"),
            dir.join("pilot-tok"),
        );
        fs::write(&admin_tok, "human").unwrap();
        fs::write(&pilot_tok, "pilot").unwrap();
        let pt = pilot_tok.display().to_string();
        let (url, bg) = spawn_http(2, move |m, p| {
            match (m, p) {
            ("POST", "/api/v1/tokens") => (
                200,
                serde_json::json!({"token_id": "tok-1", "token_file": pt, "role": "pilot", "terminal_key": "t1"}).to_string(),
            ),
            ("DELETE", "/api/v1/tokens/tok-1") => (404, r#"{"error":"not_found","message":"gone"}"#.into()),
            other => panic!("unexpected {other:?}"),
        }
        });
        let env = env_of(&[
            (SERVER_URL_ENV, &url),
            (ADMIN_TOKEN_FILE_ENV, admin_tok.to_str().unwrap()),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();

        mint_flight_token(&cfg, &env, &home, "sp1", "kestrel-10", "t1").unwrap();
        assert_eq!(
            fs::read_link(flight_token_path(&home, "sp1", "kestrel-10")).unwrap(),
            pilot_tok
        );
        assert_eq!(
            fs::read_to_string(flight_token_id_path(&home, "sp1", "kestrel-10"))
                .unwrap()
                .trim(),
            "tok-1"
        );
        // 404 on DELETE is tolerated and local link + id file are removed.
        revoke_flight_token(&cfg, &env, &home, "sp1", "kestrel-10").unwrap();
        assert!(!flight_token_path(&home, "sp1", "kestrel-10").exists());
        assert!(!flight_token_id_path(&home, "sp1", "kestrel-10").exists());
        // Revoking again when id file is already gone makes no HTTP request.
        revoke_flight_token(&cfg, &env, &home, "sp1", "kestrel-10").unwrap();
        assert_eq!(bg.join().unwrap().len(), 2);

        // Non-absolute token_file is rejected and its token is revoked immediately.
        let (url2, bg2) = spawn_http(2, |m, p| {
            match (m, p) {
            ("POST", "/api/v1/tokens") => (
                200,
                r#"{"token_id":"tok-bad","token_file":"relative/tok","role":"pilot","terminal_key":"t2"}"#.into(),
            ),
            ("DELETE", "/api/v1/tokens/tok-bad") => (200, String::new()),
            other => panic!("unexpected {other:?}"),
        }
        });
        let env2 = env_of(&[
            (SERVER_URL_ENV, &url2),
            (ADMIN_TOKEN_FILE_ENV, admin_tok.to_str().unwrap()),
        ]);
        let cfg2 = ServerConfig::require_from_env(&env2).unwrap();
        let err = mint_flight_token(&cfg2, &env2, &home, "sp1", "kestrel-10", "t2").unwrap_err();
        assert!(err.message.contains("non-absolute"));
        assert_eq!(bg2.join().unwrap().len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }
}
