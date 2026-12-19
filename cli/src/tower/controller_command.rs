//! Controller launch command, role template rendering, and workspace folder resolution,
//! matching `program/tower/controller-command.ts`, `core/format/text.ts` (`controllerRole`),
//! and `core/host/run.ts` (`repoFor`).

use crate::AirportError;
use crate::auth::is_local_space_id;
use crate::guards::CONTROLLER_ROLE;
use crate::herdr::hc_json;
use crate::http::ADMIN_TOKEN_FILE_ENV;
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::tower::types::AppSpace;
use airport_protocol::PlaceRef;
use regex::Regex;
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::{fs, io};

pub const CONTROLLER_TEMPLATE: &str = "prompts/templates/CONTROLLER_TEMPLATE.md";

const IN_REPO: &str = "Flights work in this repository unless a flight names another with repo.";
const NO_REPO: &str = "This tower is not in a repository: tickets filed without repo are kept under its own folder, and a flight is made with repo, a path inside a repository, and works there.";

static SHELL_SAFE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_@%+=:,./-]+$").expect("valid SHELL_SAFE"));

static NOT_A_GIT_REPO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)not a git repository \(or any (of the parent directories|parent up to mount point)",
    )
    .expect("valid NOT_A_GIT_REPO")
});

/// Where one local workspace keeps its files, matching `paths` in `core/store/store.ts`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpacePaths {
    pub dir: PathBuf,
    pub store: PathBuf,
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
            store: dir.join("store.json"),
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
    let escape = |s: &str| {
        let mut out = String::with_capacity(s.len());
        let mut chars = s.chars().peekable();
        while let Some(ch) = chars.next() {
            out.push(ch);
            if ch == '{' && matches!(chars.peek(), Some('{' | '%' | '#')) {
                out.push(' ');
            }
        }
        out
    };
    let mut out = String::with_capacity(template.len());
    let mut rest = template;
    while let Some(idx) = rest.find("{{") {
        out.push_str(&rest[..idx]);
        let after = &rest[idx..];
        if let Some(tail) = after.strip_prefix("{{label}}") {
            out.push_str(&escape(label));
            rest = tail;
        } else if let Some(tail) = after.strip_prefix("{{scope}}") {
            out.push_str(&escape(scope));
            rest = tail;
        } else {
            out.push_str("{{");
            rest = &after[2..];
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
            .join("program/tower/controller.sh")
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

/// Resolves symlinks when the path exists, returning `target` unchanged otherwise.
pub fn real_path(target: &Path) -> PathBuf {
    fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf())
}

fn path_label(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.display().to_string())
}

fn git_cannot_read(cwd: &Path, result: &CommandOutput) -> AirportError {
    let first = result
        .stderr
        .trim()
        .lines()
        .next()
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("it ended with {}", result.code));
    AirportError::new(format!("git cannot read {}: {first}", cwd.display()))
}

fn is_missing_dir_error(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
    ) || matches!(
        err.raw_os_error(),
        Some(libc::ENOTDIR | libc::ELOOP | libc::ENAMETOOLONG | libc::EACCES | libc::EPERM)
    )
}

/// The place `cwd` is in (server mode, never reading the legacy places file): the git repository
/// named by its main checkout, else the folder itself labelled `~` when it is `user_home`.
/// Returns `Ok(None)` when `cwd` is missing, not a directory, or a bare repository.
pub fn repo_for(
    cwd: &Path,
    runner: &dyn CommandRunner,
    user_home: &Path,
) -> Result<Option<PlaceRef>, AirportError> {
    let meta = match fs::metadata(cwd) {
        Ok(m) => m,
        Err(err) if is_missing_dir_error(&err) => return Ok(None),
        Err(err) => return Err(AirportError::new(err.to_string())),
    };
    if !meta.is_dir() {
        return Ok(None);
    }

    let c_locale = [("LC_ALL", "C".to_string())];
    let common = runner.run(
        "git",
        &["rev-parse", "--git-common-dir"],
        RunOptions {
            cwd: Some(cwd),
            env: &c_locale,
            ..RunOptions::default()
        },
    );
    if common.code != 0 {
        if common.stderr.contains("cannot use bare repository") {
            return Ok(None);
        }
        if !NOT_A_GIT_REPO.is_match(&common.stderr) {
            return Err(git_cannot_read(cwd, &common));
        }
        let real = fs::canonicalize(cwd).map_err(|e| AirportError::new(e.to_string()))?;
        let home_real = fs::canonicalize(user_home).ok();
        let label = if home_real.as_deref() == Some(real.as_path()) {
            "~".to_string()
        } else {
            path_label(&real)
        };
        let main = real.display().to_string();
        return Ok(Some(PlaceRef {
            key: format!("folder:{main}"),
            label,
            main,
            folder: Some(true),
        }));
    }

    let list = runner.run(
        "git",
        &["worktree", "list", "--porcelain"],
        RunOptions {
            cwd: Some(cwd),
            ..RunOptions::default()
        },
    );
    if list.code != 0 {
        return Err(git_cannot_read(cwd, &list));
    }
    let first = list.stdout.split("\n\n").next().unwrap_or("");
    let main = first
        .lines()
        .find_map(|line| line.strip_prefix("worktree "))
        .filter(|s| !s.is_empty());
    let is_bare = first.lines().any(|line| line == "bare");
    let Some(main) = main.filter(|_| !is_bare) else {
        return Ok(None);
    };
    let common_dir = cwd.join(common.stdout.trim());
    let key = fs::canonicalize(&common_dir)
        .map_err(|e| AirportError::new(e.to_string()))?
        .display()
        .to_string();
    Ok(Some(PlaceRef {
        key,
        label: path_label(Path::new(main)),
        main: main.to_string(),
        folder: None,
    }))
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
    if let Some(repo) = repo_for(Path::new(&start), runner, user_home)? {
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
    let folder = real_path(Path::new(&start));
    let label = if folder == real_path(user_home) {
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
