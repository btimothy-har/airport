//! Screenless checker runner through Herdr (`omp -p --output-schema`) and result collector.

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::path::{Component, Path, PathBuf};

use airport_machine::host::write_file_0600;
use airport_machine::launch::new_run_id;
use airport_machine::patch::{PatchError, capture_patch};
use airport_machine::run::CommandRunner;
use airport_machine::{HerdrClient, HerdrError, RpcErrorKind, RunTerminal, TerminalState};
use serde::{Deserialize, Serialize};
use serde_json::Value;

const READ_FAILURE_LINES: u32 = 40;
const MAX_REASON_TAIL_CHARS: usize = 400;

const CHECKER_SHELL_SCRIPT: &str = r#"schema="$1"; prompt="$2"; out="$3"; explicit_model="$4"; tools="$5"
set -- -p --no-extensions --no-skills --no-rules --no-context-files --no-title --no-session --no-tools
if [ -n "$tools" ]; then set -- "$@" "--tools=$tools"; fi
if [ -n "$explicit_model" ]; then
  set -- "$@" "--model=$explicit_model"
else
  case "$(omp config get modelRoles --json 2>/dev/null)" in
    *'"checker":'*) set -- "$@" --model=@checker ;;
    *'"validator":'*) set -- "$@" --model=@validator ;;
    *'"default":'*) set -- "$@" --model=@default ;;
  esac
fi
exec omp "$@" --output-schema "$schema" --output-schema-mode=strict -- "$(cat "$prompt")" > "$out""#;

#[derive(Debug, Clone)]
pub struct CheckRequest {
    pub worktree: PathBuf,
    pub run_dir: PathBuf,
    pub instructions: String,
    pub schema: Value,
    pub tools: Vec<String>,
    pub model: Option<String>,
    pub labels: BTreeMap<String, String>,
    pub env: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckHandle {
    pub terminal: String,
    pub result_file: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CheckOutcome {
    Running,
    Report(Value),
    Failed {
        exit_code: Option<i32>,
        reason: String,
    },
}

#[derive(Debug)]
pub enum CheckerError {
    InvalidInput(String),
    Io(String),
    Herdr(HerdrError),
}

impl fmt::Display for CheckerError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidInput(msg) => write!(f, "invalid checker request: {msg}"),
            Self::Io(msg) => write!(f, "checker I/O error: {msg}"),
            Self::Herdr(err) => write!(f, "Herdr error: {err}"),
        }
    }
}

impl std::error::Error for CheckerError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Herdr(err) => Some(err),
            _ => None,
        }
    }
}

impl From<HerdrError> for CheckerError {
    fn from(err: HerdrError) -> Self {
        Self::Herdr(err)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeSnapshot {
    pub base: String,
    pub patch_id: Option<String>,
}

/// Captures the working copy's patch identity against `base` (a 40-char commit OID).
pub fn snapshot_worktree(
    worktree: &Path,
    base: &str,
    runner: &dyn CommandRunner,
) -> Result<WorktreeSnapshot, PatchError> {
    let cap = capture_patch(worktree, base, runner)?;
    Ok(WorktreeSnapshot {
        base: cap.base,
        patch_id: cap.patch_id,
    })
}

/// Returns `true` when the working copy's patch identity against `before.base` is unchanged.
pub fn files_unchanged(
    worktree: &Path,
    before: &WorktreeSnapshot,
    runner: &dyn CommandRunner,
) -> Result<bool, PatchError> {
    let after = capture_patch(worktree, &before.base, runner)?;
    Ok(after.patch_id == before.patch_id)
}

fn resolve_for_containment(path: &Path) -> Result<PathBuf, CheckerError> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| CheckerError::Io(format!("cannot read current directory: {e}")))?
            .join(path)
    };
    let mut norm = PathBuf::new();
    for comp in abs.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                norm.pop();
            }
            other => norm.push(other.as_os_str()),
        }
    }
    let mut cur = norm.as_path();
    let mut tail = Vec::new();
    loop {
        if let Ok(canon) = fs::canonicalize(cur) {
            return Ok(tail.into_iter().rev().fold(canon, |mut p, part| {
                p.push(part);
                p
            }));
        }
        let (Some(name), Some(parent)) = (cur.file_name(), cur.parent()) else {
            return Ok(norm);
        };
        tail.push(name.to_os_string());
        cur = parent;
    }
}

fn create_private_dir(path: &Path) -> Result<(), CheckerError> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(path)
        .map_err(|e| CheckerError::Io(format!("cannot create {}: {e}", path.display())))
}

fn validate_request(req: &CheckRequest) -> Result<PathBuf, CheckerError> {
    if req.instructions.trim().is_empty() {
        return Err(CheckerError::InvalidInput(
            "instructions must not be empty".into(),
        ));
    }
    if !req.schema.is_object() {
        return Err(CheckerError::InvalidInput(
            "output schema must be a JSON object".into(),
        ));
    }
    if req.model.as_deref().is_some_and(|m| m.trim().is_empty()) {
        return Err(CheckerError::InvalidInput("model must not be blank".into()));
    }
    for tool in &req.tools {
        if tool.is_empty() || tool.chars().any(|c| c.is_whitespace() || c == ',') {
            return Err(CheckerError::InvalidInput(format!(
                "invalid tool name: {tool:?}"
            )));
        }
    }
    let worktree = fs::canonicalize(&req.worktree).map_err(|e| {
        CheckerError::InvalidInput(format!(
            "worktree {} is unreadable: {e}",
            req.worktree.display()
        ))
    })?;
    if !worktree.is_dir() {
        return Err(CheckerError::InvalidInput(format!(
            "worktree {} is not a directory",
            worktree.display()
        )));
    }
    if resolve_for_containment(&req.run_dir)?.starts_with(&worktree) {
        return Err(CheckerError::InvalidInput(
            "run_dir must be outside the working copy".into(),
        ));
    }
    Ok(worktree)
}

/// Starts a screenless `omp -p --output-schema` check run in a tab-less, parent-less Herdr terminal.
pub async fn start_check(
    client: &HerdrClient,
    req: &CheckRequest,
) -> Result<CheckHandle, CheckerError> {
    let worktree = validate_request(req)?;
    fs::create_dir_all(&req.run_dir)
        .map_err(|e| CheckerError::Io(format!("cannot create {}: {e}", req.run_dir.display())))?;
    let canon_run_dir = fs::canonicalize(&req.run_dir)
        .map_err(|e| CheckerError::Io(format!("cannot resolve {}: {e}", req.run_dir.display())))?;
    if canon_run_dir.starts_with(&worktree) {
        return Err(CheckerError::InvalidInput(
            "run_dir must be outside the working copy".into(),
        ));
    }

    let run_id = new_run_id().map_err(CheckerError::Io)?;
    let per_run_dir = canon_run_dir.join(format!("check-{run_id}"));
    create_private_dir(&per_run_dir)?;

    let schema_file = per_run_dir.join("schema.json");
    let prompt_file = per_run_dir.join("prompt.txt");
    let result_file = per_run_dir.join("result.json");

    let schema_json = serde_json::to_string(&req.schema)
        .map_err(|e| CheckerError::Io(format!("cannot serialize schema: {e}")))?;
    if let Err(e) = write_file_0600(&schema_file, &schema_json)
        .and_then(|()| write_file_0600(&prompt_file, &req.instructions))
    {
        let _ = fs::remove_dir_all(&per_run_dir);
        return Err(CheckerError::Io(format!(
            "cannot write checker inputs: {e}"
        )));
    }

    let run_req = RunTerminal {
        argv: vec![
            "sh".into(),
            "-c".into(),
            CHECKER_SHELL_SCRIPT.into(),
            "checker".into(),
            schema_file.to_string_lossy().into_owned(),
            prompt_file.to_string_lossy().into_owned(),
            result_file.to_string_lossy().into_owned(),
            req.model
                .as_deref()
                .map(str::trim)
                .unwrap_or_default()
                .into(),
            req.tools.join(","),
        ],
        cwd: Some(worktree.to_string_lossy().into_owned()),
        labels: req.labels.clone(),
        env: req.env.clone(),
        ..RunTerminal::default()
    };

    let terminal = match client.run_terminal(&run_req).await {
        Ok(term) => term,
        Err(err) => {
            let _ = fs::remove_dir_all(&per_run_dir);
            return Err(CheckerError::Herdr(err));
        }
    };

    Ok(CheckHandle {
        terminal: terminal.address,
        result_file,
    })
}

async fn read_output_tail(client: &HerdrClient, terminal: &str) -> Option<String> {
    let out = client
        .read_terminal(terminal, READ_FAILURE_LINES)
        .await
        .ok()?;
    let trimmed = out.text.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lines: Vec<&str> = trimmed
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && *l != "Working...")
        .collect();
    let joined = if lines.is_empty() {
        trimmed.to_string()
    } else {
        lines.join(" | ")
    };
    let count = joined.chars().count();
    Some(if count > MAX_REASON_TAIL_CHARS {
        joined.chars().skip(count - MAX_REASON_TAIL_CHARS).collect()
    } else {
        joined
    })
}

async fn remove_finished_terminal(
    client: &HerdrClient,
    terminal: &str,
) -> Result<(), CheckerError> {
    match client.remove_terminal(terminal).await {
        Ok(_)
        | Err(HerdrError::Rpc {
            kind: RpcErrorKind::NotFound,
            ..
        }) => Ok(()),
        Err(err) => Err(CheckerError::Herdr(err)),
    }
}

fn with_tail(base: String, tail: Option<String>) -> String {
    match tail {
        Some(t) => format!("{base}: {t}"),
        None => base,
    }
}

/// Collects the outcome of a started check run, removing the finished Herdr terminal once read.
pub async fn collect_check(
    client: &HerdrClient,
    handle: &CheckHandle,
) -> Result<CheckOutcome, CheckerError> {
    let terminal = match client.get_terminal(&handle.terminal).await {
        Ok(term) => term,
        Err(HerdrError::Rpc {
            kind: RpcErrorKind::NotFound,
            ..
        }) => {
            return Ok(CheckOutcome::Failed {
                exit_code: None,
                reason: format!("checker terminal {} not found", handle.terminal),
            });
        }
        Err(err) => return Err(CheckerError::Herdr(err)),
    };

    if terminal.state == TerminalState::Live {
        return Ok(CheckOutcome::Running);
    }

    let exit_code = terminal.end.as_ref().and_then(|e| e.exit_code);
    if exit_code != Some(0) {
        let tail = read_output_tail(client, &handle.terminal).await;
        remove_finished_terminal(client, &handle.terminal).await?;
        let base = match (
            exit_code,
            terminal.end.as_ref().and_then(|e| e.signal),
            terminal.end.as_ref().and_then(|e| e.reason.as_ref()),
        ) {
            (Some(code), _, _) => format!("checker exited with exit {code}"),
            (None, Some(sig), _) => format!("checker killed by signal {sig}"),
            (None, None, Some(reason)) => format!("checker ended ({reason:?})"),
            (None, None, None) => "checker ended with no exit code".into(),
        };
        return Ok(CheckOutcome::Failed {
            exit_code,
            reason: with_tail(base, tail),
        });
    }

    let raw = match fs::read_to_string(&handle.result_file) {
        Ok(s) if !s.trim().is_empty() => s,
        Ok(_) => {
            let tail = read_output_tail(client, &handle.terminal).await;
            remove_finished_terminal(client, &handle.terminal).await?;
            return Ok(CheckOutcome::Failed {
                exit_code: Some(0),
                reason: with_tail("checker wrote an empty result file".into(), tail),
            });
        }
        Err(err) => {
            let tail = read_output_tail(client, &handle.terminal).await;
            remove_finished_terminal(client, &handle.terminal).await?;
            return Ok(CheckOutcome::Failed {
                exit_code: Some(0),
                reason: with_tail(format!("checker wrote no result file: {err}"), tail),
            });
        }
    };

    let parsed: Result<Value, _> = serde_json::from_str(&raw);
    remove_finished_terminal(client, &handle.terminal).await?;
    match parsed {
        Ok(value) => Ok(CheckOutcome::Report(value)),
        Err(err) => Ok(CheckOutcome::Failed {
            exit_code: Some(0),
            reason: format!("checker wrote unreadable JSON: {err}"),
        }),
    }
}

#[cfg(test)]
#[path = "checker_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "checker_live_tests.rs"]
mod live_tests;
