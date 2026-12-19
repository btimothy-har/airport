//! Brings an installed airport to a release (newest or named), matching
//! `program/install/upgrade.ts`. Keep user-facing messages in sync with it.
//!
//! Fetches the release's `install.sh` via `curl` (which `install.sh` itself
//! requires) through `CommandRunner`, behind `ScriptFetcher` so unit tests never
//! touch the network.

use crate::run::{CommandRunner, RunOptions, SystemRunner};
use crate::version::{build_text, read_build};
use crate::{AirportError, Env};
use std::cmp::Ordering;
use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::process::Command;
use std::time::Duration;

const RELEASES: &str = "https://github.com/btimothy-har/airport/releases";
const CURL_MAX_TIME_SECS: &str = "30";
const CURL_PROCESS_TIMEOUT: Duration = Duration::from_secs(35);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchedScript {
    pub status: u16,
    pub body: String,
}

/// Download seam so unit tests inject HTTP replies without touching the network.
pub trait ScriptFetcher {
    fn fetch(&self, url: &str) -> Result<FetchedScript, AirportError>;
}

/// Interactive subprocess seam so unit tests record `sh -c <script> sh <home>` without running it.
pub trait InteractiveRunner {
    fn run(&self, cmd: &[&str], cwd: &Path) -> Result<u8, AirportError>;
}

pub struct CurlFetcher<'a, R: CommandRunner> {
    runner: &'a R,
}

impl<'a, R: CommandRunner> CurlFetcher<'a, R> {
    pub fn new(runner: &'a R) -> Self {
        Self { runner }
    }
}

fn fail(msg: impl std::fmt::Display) -> AirportError {
    AirportError::new(format!("airport upgrade: {msg}"))
}

impl<R: CommandRunner> ScriptFetcher for CurlFetcher<'_, R> {
    fn fetch(&self, url: &str) -> Result<FetchedScript, AirportError> {
        let out = self.runner.run(
            "curl",
            &[
                "-sSL",
                "--max-time",
                CURL_MAX_TIME_SECS,
                "-w",
                "\n%{http_code}",
                "--",
                url,
            ],
            RunOptions {
                timeout: Some(CURL_PROCESS_TIMEOUT),
                ..RunOptions::default()
            },
        );
        if out.code == 127 {
            return Err(fail(
                "curl is not installed: install curl to use airport upgrade",
            ));
        }
        if out.code != 0 {
            let detail = if !out.stderr.trim().is_empty() {
                out.stderr.trim().to_string()
            } else if !out.stdout.trim().is_empty() {
                out.stdout.trim().to_string()
            } else {
                format!("curl exited with status {}", out.code)
            };
            return Err(fail(format!("could not reach github.com: {detail}")));
        }
        let Some((body, code_str)) = out.stdout.rsplit_once('\n') else {
            return Err(fail(
                "could not reach github.com: curl returned no HTTP status",
            ));
        };
        let status = code_str.trim().parse::<u16>().map_err(|_| {
            fail("could not reach github.com: curl returned an invalid HTTP status")
        })?;
        Ok(FetchedScript {
            status,
            body: body.to_string(),
        })
    }
}

pub struct SystemInteractive;

impl InteractiveRunner for SystemInteractive {
    fn run(&self, cmd: &[&str], cwd: &Path) -> Result<u8, AirportError> {
        let Some((prog, args)) = cmd.split_first() else {
            return Ok(127);
        };
        match Command::new(prog).args(args).current_dir(cwd).status() {
            Ok(status) => Ok(status
                .code()
                .and_then(|c| u8::try_from(c).ok())
                .unwrap_or(1)),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(127),
            Err(err) => Err(fail(format!("could not run {prog}: {err}"))),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SemVer<'a> {
    major: u64,
    minor: u64,
    patch: u64,
    pre: Option<&'a str>,
}

fn parse_numeric_part(part: &str) -> Option<u64> {
    if part == "0" {
        return Some(0);
    }
    let first = *part.as_bytes().first()?;
    if !matches!(first, b'1'..=b'9') || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    part.parse::<u64>().ok()
}

/// Validates and parses `^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$`.
fn parse_semver(raw: &str) -> Option<SemVer<'_>> {
    let (core, pre) = match raw.split_once('-') {
        Some((c, p)) => {
            if p.is_empty()
                || !p
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
            {
                return None;
            }
            (c, Some(p))
        }
        None => (raw, None),
    };
    let mut parts = core.split('.');
    let major = parse_numeric_part(parts.next()?)?;
    let minor = parse_numeric_part(parts.next()?)?;
    let patch = parse_numeric_part(parts.next()?)?;
    if parts.next().is_some() {
        return None;
    }
    Some(SemVer {
        major,
        minor,
        patch,
        pre,
    })
}

fn cmp_prerelease_ident(a: &str, b: &str) -> Ordering {
    let a_num = !a.is_empty() && a.bytes().all(|c| c.is_ascii_digit());
    let b_num = !b.is_empty() && b.bytes().all(|c| c.is_ascii_digit());
    match (a_num, b_num) {
        (true, true) => {
            let a_t = a.trim_start_matches('0');
            let b_t = b.trim_start_matches('0');
            a_t.len().cmp(&b_t.len()).then_with(|| a_t.cmp(b_t))
        }
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => a.cmp(b),
    }
}

impl Ord for SemVer<'_> {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (self.pre, other.pre) {
                (None, None) => Ordering::Equal,
                (None, Some(_)) => Ordering::Greater,
                (Some(_), None) => Ordering::Less,
                (Some(a), Some(b)) => {
                    let mut ai = a.split('.');
                    let mut bi = b.split('.');
                    loop {
                        match (ai.next(), bi.next()) {
                            (Some(x), Some(y)) => {
                                let ord = cmp_prerelease_ident(x, y);
                                if ord != Ordering::Equal {
                                    return ord;
                                }
                            }
                            (None, Some(_)) => return Ordering::Less,
                            (Some(_), None) => return Ordering::Greater,
                            (None, None) => return Ordering::Equal,
                        }
                    }
                }
            })
    }
}

impl PartialOrd for SemVer<'_> {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

fn extract_script_version(script: &str) -> Option<&str> {
    for line in script.lines() {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some(rest) = line.strip_prefix("version=") {
            if !rest.is_empty() && !rest.bytes().any(|b| b.is_ascii_whitespace()) {
                return Some(rest);
            }
            return None;
        }
    }
    None
}

fn resolve_target_home(install_dir: &Path, env: &dyn Env) -> String {
    let parent = install_dir.parent().unwrap_or_else(|| Path::new("/"));
    if let Some(typed) = env.get("HERDR_APP_HOME") {
        let typed_path = Path::new(&typed);
        if typed_path.is_absolute()
            && let (Ok(typed_real), Ok(parent_real)) =
                (fs::canonicalize(typed_path), fs::canonicalize(parent))
            && typed_real == parent_real
        {
            return typed;
        }
    }
    parent.to_string_lossy().into_owned()
}

pub fn run_upgrade_process(
    args: &[String],
    env: &dyn Env,
    install_dir: Option<&Path>,
) -> Result<u8, AirportError> {
    let wanted = args
        .iter()
        .find(|arg| !arg.starts_with("--"))
        .map(String::as_str);
    let force = args.iter().any(|arg| arg == "--force");
    let runner = SystemRunner;
    let fetcher = CurlFetcher::new(&runner);
    let interactive = SystemInteractive;
    let mut out = |line: String| {
        let mut stdout = io::stdout().lock();
        let _ = writeln!(stdout, "{line}");
        let _ = stdout.flush();
    };
    upgrade(
        install_dir,
        wanted,
        force,
        env,
        &fetcher,
        &interactive,
        &mut out,
    )
}

pub fn upgrade<F: ScriptFetcher, I: InteractiveRunner>(
    install_dir: Option<&Path>,
    wanted: Option<&str>,
    force: bool,
    env: &dyn Env,
    fetcher: &F,
    interactive: &I,
    out: &mut dyn FnMut(String),
) -> Result<u8, AirportError> {
    let Some(install) = install_dir.filter(|dir| dir.join("airport").exists()) else {
        return Err(fail(
            "run it from an installed airport: <herdr home>/airport/airport upgrade",
        ));
    };
    let current = read_build(install);
    if !force {
        let Some(cur) = &current else {
            return Err(fail(
                "this install has no version (an install that stopped short): run it again with --force to install a release",
            ));
        };
        if cur.version == "dev" {
            return Err(fail(format!(
                "this is a development install ({}): run it again with --force to replace it with a release",
                build_text(current.as_ref())
            )));
        }
    }
    if let Some(w) = wanted
        && parse_semver(w).is_none()
    {
        return Err(fail(format!("not a version: {w} (one looks like 0.2.0)")));
    }

    let url = match wanted {
        None => format!("{RELEASES}/latest/download/install.sh"),
        Some(w) => format!("{RELEASES}/download/airport-v{w}/install.sh"),
    };
    let fetched = fetcher.fetch(&url)?;
    if fetched.status == 404 {
        return Err(fail(match wanted {
            None => "there is no release yet".to_string(),
            Some(w) => format!("there is no release {w}"),
        }));
    }
    if !(200..300).contains(&fetched.status) {
        return Err(fail(format!(
            "github.com answered {} for {url}",
            fetched.status
        )));
    }
    let script = fetched.body;
    let Some((version, new_sv)) =
        extract_script_version(&script).and_then(|v| parse_semver(v).map(|sv| (v, sv)))
    else {
        return Err(fail(format!(
            "the install.sh of {} names no version",
            wanted.unwrap_or("the newest release")
        )));
    };

    let installed = current.as_ref().map(|b| b.version.as_str());
    let moves_back = installed
        .filter(|v| *v != "dev")
        .and_then(parse_semver)
        .is_some_and(|inst_sv| new_sv < inst_sv);
    if installed == Some(version) && !force {
        out(format!("The airport is at {version} already."));
        return Ok(0);
    }
    if wanted.is_none() && moves_back {
        out(format!(
            "The newest release, {version}, is older than this install's {}: name a version to move back to it.",
            installed.unwrap_or_default()
        ));
        return Ok(0);
    }

    let line = if installed == Some(version) {
        format!("Installing the airport {version} again.")
    } else if moves_back {
        format!(
            "Moving the airport back from {} to {version}.",
            build_text(current.as_ref())
        )
    } else {
        format!(
            "Upgrading the airport from {} to {version}.",
            build_text(current.as_ref())
        )
    };
    out(line);
    let home = resolve_target_home(install, env);
    let cwd = install.parent().unwrap_or_else(|| Path::new("/"));
    interactive.run(&["sh", "-c", &script, "sh", &home], cwd)
}

#[cfg(test)]
#[path = "upgrade_tests.rs"]
mod tests;
