//! Controller launch command, role template rendering, and workspace folder resolution.

use crate::AirportError;
use crate::auth::is_local_space_id;
use crate::guards::CONTROLLER_ROLE;
use crate::herdr::hc_json;
use crate::http::ADMIN_TOKEN_FILE_ENV;
use crate::tower::types::AppSpace;
use airport_machine::copies::real;
use airport_machine::repo::{path_label, repo_for};
use airport_machine::run::CommandRunner;
use airport_machine::text::escape_braces;
use airport_protocol::PlaceRef;
use regex::Regex;
use serde::Deserialize;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
pub const CONTROLLER_TEMPLATE: &str = "prompts/templates/CONTROLLER_TEMPLATE.md";

const IN_REPO: &str = "Flights work in this repository's folder the tower is opened at; another repository needs a tower of its own.";
const NO_REPO: &str = "This tower is not in a repository: tickets filed without repo are kept under its own folder, and it cannot make flights; open a tower in a git repository to fly work there.";

static SHELL_SAFE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_@%+=:,./-]+$").expect("valid SHELL_SAFE"));

/// Where one workspace keeps its role file, controller sessions and markers under `<home>/spaces/<id>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpacePaths {
    pub dir: PathBuf,
    pub omp_sessions: PathBuf,
    pub role: PathBuf,
}

impl SpacePaths {
    pub fn new(home: &Path, space: &str) -> Result<Self, AirportError> {
        if !is_local_space_id(space) {
            return Err(AirportError::new(format!(
                "not a local workspace id: {space}"
            )));
        }
        let dir = home.join("spaces").join(space);
        Ok(Self {
            omp_sessions: dir.join("sessions"),
            role: dir.join("controller.md"),
            dir,
        })
    }
}

/// Replaces `{{label}}` and `{{scope}}` in one pass so values are never re-scanned as tokens.
/// Any `{{`, `{%`, or `{#` inside a value is pulled apart so omp does not read it as a tag.
pub fn controller_role(template: &str, label: &str, in_repo: bool) -> String {
    let scope = if in_repo { IN_REPO } else { NO_REPO };
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(idx) = rest.find("{{") {
        out.push_str(&rest[..idx]);
        let after = &rest[idx..];
        if let Some(tail) = after.strip_prefix("{{label}}") {
            out.push_str(&escape_braces(label));
            rest = tail;
        } else if let Some(tail) = after.strip_prefix("{{scope}}") {
            out.push_str(&escape_braces(scope));
            rest = tail;
        } else {
            out.push('{');
            rest = &after[1..];
        }
    }
    out.push_str(rest);
    out
}

/// The controller's command: `env` with role/home/workspace (plus server env with
/// `AIRPORT_ADMIN_TOKEN_FILE` stripped when provided), the start script, optional `--allow-home`,
/// role template, extension, plugin roots, controller settings overlay, session dir, and `--continue`.
pub fn controller_argv(
    install: &Path,
    home: &Path,
    space: &str,
    p: &SpacePaths,
    at_home: bool,
    server_env: Option<&[(String, String)]>,
) -> Vec<String> {
    let mut argv = vec!["env".to_string()];
    if let Some(entries) = server_env
        && !entries.is_empty()
    {
        argv.push("-u".into());
        argv.push(ADMIN_TOKEN_FILE_ENV.into());
        for (k, v) in entries {
            argv.push(format!("{k}={v}"));
        }
    }
    argv.push(format!("AIRPORT_ROLE={CONTROLLER_ROLE}"));
    argv.push(format!("AIRPORT_HOME={}", home.display()));
    argv.push(format!("AIRPORT_SPACE={space}"));
    argv.push(
        install
            .join("omp-session/controller/controller.sh")
            .display()
            .to_string(),
    );
    if at_home {
        argv.push("--allow-home".into());
    }
    argv.push(format!("--system-prompt-template={}", p.role.display()));
    argv.push(format!(
        "--extension={}",
        install.join("omp-session/shared/extension.ts").display()
    ));
    argv.push(format!(
        "--plugin-dir={}",
        install.join("prompts/commands").display()
    ));
    argv.push(format!(
        "--plugin-dir={}",
        install.join("prompts").display()
    ));
    argv.push(format!(
        "--config={}",
        install
            .join("omp-session/controller/controller.yml")
            .display()
    ));
    argv.push(format!("--session-dir={}", p.omp_sessions.display()));
    argv.push("--continue".into());
    argv
}

/// `argv` as one line for a POSIX shell: quoted only where a shell would split or expand.
pub fn shell_line(argv: &[String]) -> String {
    argv.iter()
        .map(|arg| {
            if SHELL_SAFE.is_match(arg) {
                arg.clone()
            } else {
                format!("'{}'", arg.replace('\'', "'\\''"))
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[derive(Debug, Clone)]
pub struct ControllerFolder {
    pub folder: String,
    pub label: String,
    pub repo: Option<PlaceRef>,
}

#[derive(Deserialize)]
struct TerminalCwdInfo {
    cwd: String,
    #[serde(default)]
    foreground: Option<ForegroundCwd>,
}

#[derive(Deserialize)]
struct ForegroundCwd {
    #[serde(default)]
    cwd: Option<String>,
}

/// Where the workspace's controller starts: the main checkout of the repository `terminal` is in
/// (or the workspace's first terminal when `terminal` is `None`), else that folder.
pub fn controller_folder(
    runner: &dyn CommandRunner,
    user_home: &Path,
    space: &AppSpace,
    terminal: Option<&str>,
) -> Result<ControllerFolder, AirportError> {
    let target = terminal.or_else(|| {
        space
            .tabs
            .first()
            .and_then(|t| t.terminals.first())
            .map(|e| e.terminal.as_str())
    });
    let mut start = space.folder.clone();
    if let Some(term) = target
        && let Ok(info) = hc_json::<TerminalCwdInfo>(runner, &["get", term, "--json"])
    {
        let fg = info
            .foreground
            .and_then(|f| f.cwd)
            .filter(|s| !s.is_empty());
        start = fg.unwrap_or(info.cwd);
    }
    if let Some(repo) = repo_for(Path::new(&start), runner, user_home).map_err(AirportError::new)? {
        if repo.folder == Some(true) {
            return Ok(ControllerFolder {
                folder: repo.main,
                label: repo.label,
                repo: None,
            });
        }
        return Ok(ControllerFolder {
            folder: repo.main.clone(),
            label: repo.label.clone(),
            repo: Some(repo),
        });
    }
    let folder = real(Path::new(&start));
    let label = if folder == real(user_home) {
        "~".to_string()
    } else {
        path_label(&folder)
    };
    Ok(ControllerFolder {
        folder: folder.display().to_string(),
        label,
        repo: None,
    })
}

pub fn write_role(
    install: &Path,
    p: &SpacePaths,
    label: &str,
    in_repo: bool,
) -> Result<(), AirportError> {
    let template = fs::read_to_string(install.join(CONTROLLER_TEMPLATE))
        .map_err(|e| AirportError::new(e.to_string()))?;
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
        .create(&p.dir)
        .map_err(|e| AirportError::new(e.to_string()))?;
    fs::write(&p.role, controller_role(&template, label, in_repo))
        .map_err(|e| AirportError::new(e.to_string()))
}
