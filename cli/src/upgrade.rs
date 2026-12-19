//! Brings an installed airport to a release (newest or named), matching
//! `program/install/upgrade.ts`. Keep user-facing messages in sync with it.
//!
//! Fetches the release's `install.sh` via `curl` (which `install.sh` itself
//! requires) through `CommandRunner`, behind `ScriptFetcher` so unit tests never
//! touch the network.

use crate::run::{CommandRunner, RunOptions, exit_code};
use crate::version::{build_text, read_build};
use crate::{AirportError, Env};
use regex::Regex;
use std::cmp::Ordering;
use std::fs;
use std::io::{self, Write};
use std::path::Path;
use std::process::Command;
use std::sync::LazyLock;
use std::time::Duration;

const RELEASES: &str = "https://github.com/btimothy-har/airport/releases";
const CURL_MAX_TIME_SECS: &str = "30";
// Exceeds curl's 30 s --max-time and run::DEFAULT_TIMEOUT (20 s) so curl reports its own timeout.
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
    fn run(&self, program: &str, args: &[&str], cwd: &Path) -> Result<u8, AirportError>;
}

pub struct CurlFetcher<'a, R: CommandRunner + ?Sized> {
    runner: &'a R,
}

impl<'a, R: CommandRunner + ?Sized> CurlFetcher<'a, R> {
    pub fn new(runner: &'a R) -> Self {
        Self { runner }
    }
}

fn fail(msg: impl std::fmt::Display) -> AirportError {
    AirportError::new(format!("airport upgrade: {msg}"))
}

impl<R: CommandRunner + ?Sized> ScriptFetcher for CurlFetcher<'_, R> {
    fn fetch(&self, url: &str) -> Result<FetchedScript, AirportError> {
        let out = self.runner.run(
            "curl",
            &[
                "-q",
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
            let stderr = out.stderr.trim();
            let detail = if stderr.is_empty() {
                format!("curl exited with status {}", out.code)
            } else {
                stderr.to_string()
            };
            return Err(fail(format!("could not reach github.com: {detail}")));
        }
        let Some((body, status)) = out
            .stdout
            .rsplit_once('\n')
            .and_then(|(b, c)| c.trim().parse::<u16>().ok().map(|s| (b, s)))
        else {
            return Err(fail(
                "could not reach github.com: curl returned an invalid HTTP status",
            ));
        };
        Ok(FetchedScript {
            status,
            body: body.to_string(),
        })
    }
}

pub struct SystemInteractive;

impl InteractiveRunner for SystemInteractive {
    fn run(&self, program: &str, args: &[&str], cwd: &Path) -> Result<u8, AirportError> {
        match Command::new(program).args(args).current_dir(cwd).status() {
            Ok(status) => Ok(u8::try_from(exit_code(status)).unwrap_or(1)),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(127),
            Err(err) => Err(fail(format!("could not run {program}: {err}"))),
        }
    }
}

static VERSION_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z.-]+))?$")
        .expect("valid version regex")
});
static SCRIPT_VERSION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?mR)^version=(\S+)$").expect("valid script version regex"));

struct SemVer<'a> {
    core: [&'a str; 3],
    pre: Option<&'a str>,
}

fn parse_semver(raw: &str) -> Option<SemVer<'_>> {
    let c = VERSION_RE.captures(raw)?;
    Some(SemVer {
        core: [c.get(1)?.as_str(), c.get(2)?.as_str(), c.get(3)?.as_str()],
        pre: c.get(4).map(|m| m.as_str()),
    })
}

fn cmp_digits(a: &str, b: &str) -> Ordering {
    let (at, bt) = (a.trim_start_matches('0'), b.trim_start_matches('0'));
    at.len().cmp(&bt.len()).then_with(|| at.cmp(bt))
}

fn cmp_pre_ident(a: &str, b: &str) -> Ordering {
    match (
        !a.is_empty() && a.bytes().all(|c| c.is_ascii_digit()),
        !b.is_empty() && b.bytes().all(|c| c.is_ascii_digit()),
    ) {
        (true, true) => cmp_digits(a, b),
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => a.cmp(b),
    }
}

fn cmp_semver(a: &SemVer<'_>, b: &SemVer<'_>) -> Ordering {
    for (x, y) in a.core.iter().zip(b.core.iter()) {
        let ord = cmp_digits(x, y);
        if ord != Ordering::Equal {
            return ord;
        }
    }
    match (a.pre, b.pre) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(pa), Some(pb)) => {
            let (mut ai, mut bi) = (pa.split('.'), pb.split('.'));
            loop {
                match (ai.next(), bi.next()) {
                    (Some(x), Some(y)) => {
                        let ord = cmp_pre_ident(x, y);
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
    }
}

fn extract_script_version(script: &str) -> Option<&str> {
    SCRIPT_VERSION_RE
        .captures(script)
        .and_then(|c| c.get(1))
        .map(|m| m.as_str())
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
    runner: &dyn CommandRunner,
) -> Result<u8, AirportError> {
    let wanted = args
        .iter()
        .find(|arg| !arg.starts_with("--"))
        .map(String::as_str);
    let force = args.iter().any(|arg| arg == "--force");
    let fetcher = CurlFetcher::new(runner);
    let interactive = SystemInteractive;
    // Write immediately so the announcement appears before the interactive script's own output.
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
        .is_some_and(|inst_sv| cmp_semver(&new_sv, &inst_sv).is_lt());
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
    interactive.run("sh", &["-c", &script, "sh", &home], cwd)
}

#[cfg(test)]
#[path = "upgrade_tests.rs"]
mod tests;
