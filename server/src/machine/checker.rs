//! Screenless checker runner through Herdr (`omp -p --output-schema`) and result collector.

use std::collections::BTreeMap;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

use airport_machine::claims::lexical_abs;
use airport_machine::copies::mkdir_0700;
use airport_machine::host::{ProcessEnv, user_shell, write_file_0600};
use airport_machine::launch::new_run_id;
use airport_machine::patch::{PatchError, capture_patch};
use airport_machine::run::CommandRunner;
use airport_machine::text::prompt_line;
use airport_machine::{HerdrClient, HerdrError, RpcErrorKind, RunTerminal, TerminalState};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

const CHECKER_ROLE_KEY: &str = "airport.role";
const CHECKER_ROLE_VAL: &str = "checker";
const CHECKER_ID_KEY: &str = "airport.check";
const MAX_REASON_TAIL_CHARS: usize = 300;

const CHECKER_SHELL_SCRIPT: &str = r#"unset AIRPORT_ADMIN_TOKEN_FILE;
schema="$1"; prompt="$2"; out="$3"; explicit_model="$4"; tools="$5"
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
exec omp "$@" --output-schema "$schema" --output-schema-mode=strict -- "@$prompt" > "$out""#;

#[derive(Debug, Clone)]
pub struct CheckRequest {
    pub worktree: PathBuf,
    /// Parent directory outside `worktree` under which each run gets a private `check-<id>/` folder.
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
    pub check_id: String,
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

impl std::error::Error for CheckerError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeSnapshot {
    pub base: String,
    pub patch_id: Option<String>,
    pub patch_sha256: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Captures the working copy's patch identity against `base` (any commit revision, stored resolved
/// to its commit OID).
pub fn snapshot_worktree(
    worktree: &Path,
    base: &str,
    runner: &dyn CommandRunner,
) -> Result<WorktreeSnapshot, PatchError> {
    let cap = capture_patch(worktree, base, runner)?;
    Ok(WorktreeSnapshot {
        base: cap.base,
        patch_id: cap.patch_id,
        patch_sha256: sha256_hex(&cap.patch),
    })
}

/// Returns `true` when the working copy's patch identity and exact patch bytes against
/// `before.base` are unchanged (detecting whitespace-only edits as well as content edits).
pub fn files_unchanged(
    worktree: &Path,
    before: &WorktreeSnapshot,
    runner: &dyn CommandRunner,
) -> Result<bool, PatchError> {
    let after = capture_patch(worktree, &before.base, runner)?;
    Ok(after.patch_id == before.patch_id && sha256_hex(&after.patch) == before.patch_sha256)
}

fn resolve_for_containment(path: &Path) -> Result<PathBuf, CheckerError> {
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| CheckerError::Io(format!("cannot read current directory: {e}")))?
            .join(path)
    };
    let norm = lexical_abs(&abs);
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

/// Starts a screenless `omp -p --output-schema` check run in a tab-less Herdr terminal (with no
/// parent when called from outside a Herdr terminal, as `airport-server` is).
///
/// Writes `schema.json`, `prompt.txt`, and `result.json` into a private `check-<id>/` folder under
/// `req.run_dir`; the caller owns removing that folder once finished.
pub async fn start_check(
    client: &HerdrClient,
    req: &CheckRequest,
) -> Result<CheckHandle, CheckerError> {
    let worktree = validate_request(req)?;
    mkdir_0700(&req.run_dir)
        .map_err(|e| CheckerError::Io(format!("cannot create {}: {e}", req.run_dir.display())))?;
    let canon_run_dir = fs::canonicalize(&req.run_dir)
        .map_err(|e| CheckerError::Io(format!("cannot resolve {}: {e}", req.run_dir.display())))?;
    if canon_run_dir.starts_with(&worktree) {
        return Err(CheckerError::InvalidInput(
            "run_dir must be outside the working copy".into(),
        ));
    }

    let check_id = new_run_id().map_err(CheckerError::Io)?;
    let per_run_dir = canon_run_dir.join(format!("check-{check_id}"));
    create_private_dir(&per_run_dir)?;

    let schema_file = per_run_dir.join("schema.json");
    let prompt_file = per_run_dir.join("prompt.txt");
    let result_file = per_run_dir.join("result.json");

    let schema_json = req.schema.to_string();
    if let Err(e) = write_file_0600(&schema_file, &schema_json)
        .and_then(|()| write_file_0600(&prompt_file, &req.instructions))
    {
        let _ = fs::remove_dir_all(&per_run_dir);
        return Err(CheckerError::Io(format!(
            "cannot write checker inputs: {e}"
        )));
    }

    let mut labels = req.labels.clone();
    labels.insert(CHECKER_ROLE_KEY.into(), CHECKER_ROLE_VAL.into());
    labels.insert(CHECKER_ID_KEY.into(), check_id.clone());

    let run_req = RunTerminal {
        argv: vec![
            user_shell(&ProcessEnv),
            "-lc".into(),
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
        labels,
        env: req.env.clone(),
        ..RunTerminal::default()
    };

    let terminal = match client.run_terminal(&run_req).await {
        Ok(term) => term,
        Err(err) => {
            // Only remove per_run_dir when Herdr definitely did not start the terminal.
            if matches!(
                err,
                HerdrError::Rpc { .. }
                    | HerdrError::InvalidInput(_)
                    | HerdrError::MissingSocketPath
                    | HerdrError::Connect { .. }
            ) {
                let _ = fs::remove_dir_all(&per_run_dir);
            }
            return Err(CheckerError::Herdr(err));
        }
    };

    Ok(CheckHandle {
        terminal: terminal.address,
        result_file,
        check_id,
    })
}

async fn read_output_tail(client: &HerdrClient, terminal: &str) -> Option<String> {
    // Finished terminals return full retained history regardless of `lines`; pass 0 per traps.md.
    let out = client.read_terminal(terminal, 0).await.ok()?;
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
    let tail = if count > MAX_REASON_TAIL_CHARS {
        joined
            .chars()
            .skip(count - MAX_REASON_TAIL_CHARS)
            .collect::<String>()
    } else {
        joined
    };
    let scrubbed = prompt_line(&tail);
    (!scrubbed.is_empty()).then_some(scrubbed)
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

fn end_reason(terminal: &airport_machine::Terminal, exit_code: Option<i32>) -> String {
    match (
        exit_code,
        terminal.end.as_ref().and_then(|e| e.signal),
        terminal.end.as_ref().and_then(|e| e.reason.as_ref()),
    ) {
        (Some(code), _, _) => format!("checker exited with exit {code}"),
        (None, Some(sig), _) => format!("checker killed by signal {sig}"),
        (None, None, Some(reason)) => format!("checker ended ({reason:?})"),
        (None, None, None) => "checker ended with no exit code".into(),
    }
}

/// Collects the outcome of a started check run, removing the finished Herdr terminal once read.
///
/// Collection is single-shot: once a finished terminal is removed, a repeat call sees `NotFound`
/// and returns `CheckOutcome::Failed`. The per-run folder containing `result_file` stays on disk
/// for the caller to clean up.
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

    if terminal.labels.get(CHECKER_ROLE_KEY).map(String::as_str) != Some(CHECKER_ROLE_VAL)
        || terminal.labels.get(CHECKER_ID_KEY) != Some(&handle.check_id)
    {
        return Ok(CheckOutcome::Failed {
            exit_code: None,
            reason: format!(
                "checker terminal {} not found (ownership labels mismatch)",
                handle.terminal
            ),
        });
    }

    if terminal.state != TerminalState::Finished {
        return Ok(CheckOutcome::Running);
    }

    let exit_code = terminal.end.as_ref().and_then(|e| e.exit_code);
    let report = if exit_code != Some(0) {
        Err((end_reason(&terminal, exit_code), true))
    } else {
        match fs::read_to_string(&handle.result_file) {
            Ok(s) if s.trim().is_empty() => {
                Err(("checker wrote an empty result file".into(), true))
            }
            Ok(s) => serde_json::from_str::<Value>(&s)
                .map_err(|e| (format!("checker wrote unreadable JSON: {e}"), false)),
            Err(e) => Err((format!("checker wrote no result file: {e}"), true)),
        }
    };

    let outcome = match report {
        Ok(value) => CheckOutcome::Report(value),
        Err((base, include_tail)) => {
            let reason = if include_tail {
                match read_output_tail(client, &handle.terminal).await {
                    Some(t) => format!("{base}: {t}"),
                    None => base,
                }
            } else {
                base
            };
            CheckOutcome::Failed { exit_code, reason }
        }
    };

    remove_finished_terminal(client, &handle.terminal).await?;
    Ok(outcome)
}

#[cfg(test)]
#[path = "checker_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "checker_collect_tests.rs"]
mod collect_tests;

#[cfg(test)]
#[path = "checker_live_tests.rs"]
mod live_tests;
