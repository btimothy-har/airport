//! Patch capture, stable patch identity, step-to-step diffs, and merge-base helpers.

use crate::copies::{TREE_TIMEOUT, first_line as scrub_first_line};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::text::scrub;
use std::fmt;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::DirBuilderExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PatchError {
    NotAGitWorktree {
        path: PathBuf,
        detail: String,
    },
    BaseNotFound {
        base: String,
        detail: String,
    },
    GitFailed {
        command: &'static str,
        code: i32,
        detail: String,
    },
    ApplyFailed {
        detail: String,
    },
    Io {
        action: &'static str,
        detail: String,
    },
}

impl fmt::Display for PatchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotAGitWorktree { path, detail } => {
                write!(f, "not a git working tree ({}): {detail}", path.display())
            }
            Self::BaseNotFound { base, detail } => {
                write!(f, "base revision not found ({base}): {detail}")
            }
            Self::GitFailed {
                command,
                code,
                detail,
            } => write!(f, "git {command} failed (exit {code}): {detail}"),
            Self::ApplyFailed { detail } => write!(f, "git apply failed: {detail}"),
            Self::Io { action, detail } => write!(f, "i/o error during {action}: {detail}"),
        }
    }
}

impl std::error::Error for PatchError {}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct PatchSize {
    pub added: u64,
    pub deleted: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedPatch {
    pub base: String,
    pub patch: Vec<u8>,
    pub patch_id: Option<String>,
    pub size: PatchSize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PatchDiff {
    pub patch: Vec<u8>,
    pub patch_id: Option<String>,
    pub size: PatchSize,
}

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new() -> Result<Self, PatchError> {
        let mut bytes = [0u8; 8];
        getrandom::getrandom(&mut bytes).map_err(|e| PatchError::Io {
            action: "generate temp dir name",
            detail: scrub(&e.to_string()).chars().take(200).collect(),
        })?;
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let path = std::env::temp_dir().join(format!("airport-patch-{}-{hex}", std::process::id()));
        #[cfg(unix)]
        fs::DirBuilder::new()
            .mode(0o700)
            .create(&path)
            .map_err(|e| io_err("create temp dir", e))?;
        #[cfg(not(unix))]
        fs::create_dir(&path).map_err(|e| io_err("create temp dir", e))?;
        Ok(Self { path })
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.path);
    }
}

fn io_err(action: &'static str, err: std::io::Error) -> PatchError {
    PatchError::Io {
        action,
        detail: scrub(&err.to_string()).chars().take(200).collect(),
    }
}

fn first_line(out: &CommandOutput) -> String {
    let line = scrub_first_line(&out.stderr);
    if line.is_empty() {
        format!("git exited with {}", out.code)
    } else {
        line
    }
}

fn is_runner_failure(code: i32) -> bool {
    code == 124 || code == 127
}

fn run_git(
    worktree: &Path,
    args: &[&str],
    extra_env: &[(&str, String)],
    timeout: Option<Duration>,
    runner: &dyn CommandRunner,
) -> CommandOutput {
    let dir_s = worktree.to_string_lossy();
    let mut full = Vec::with_capacity(args.len() + 2);
    full.extend_from_slice(&["-C", dir_s.as_ref()]);
    full.extend_from_slice(args);
    let mut env = Vec::with_capacity(extra_env.len() + 1);
    env.push(("LC_ALL", "C".into()));
    env.extend_from_slice(extra_env);
    runner.run(
        "git",
        &full,
        RunOptions {
            cwd: None,
            env: &env,
            timeout,
        },
    )
}

fn ensure_worktree(worktree: &Path, runner: &dyn CommandRunner) -> Result<(), PatchError> {
    if !worktree.is_dir() {
        return Err(PatchError::NotAGitWorktree {
            path: worktree.to_path_buf(),
            detail: "path is not a directory".into(),
        });
    }
    let out = run_git(
        worktree,
        &["rev-parse", "--is-inside-work-tree"],
        &[],
        None,
        runner,
    );
    if is_runner_failure(out.code) {
        return Err(PatchError::GitFailed {
            command: "rev-parse",
            code: out.code,
            detail: first_line(&out),
        });
    }
    if out.code != 0 || out.stdout.trim() != "true" {
        return Err(PatchError::NotAGitWorktree {
            path: worktree.to_path_buf(),
            detail: first_line(&out),
        });
    }
    Ok(())
}

fn resolve_commit(
    worktree: &Path,
    rev: &str,
    runner: &dyn CommandRunner,
) -> Result<String, PatchError> {
    let trimmed = rev.trim();
    if trimmed.is_empty() || trimmed != rev || rev.starts_with('-') {
        return Err(PatchError::BaseNotFound {
            base: rev.to_string(),
            detail: "invalid revision".into(),
        });
    }
    let spec = format!("{rev}^{{commit}}");
    let out = run_git(
        worktree,
        &["rev-parse", "--verify", "--end-of-options", &spec],
        &[],
        None,
        runner,
    );
    if is_runner_failure(out.code) {
        return Err(PatchError::GitFailed {
            command: "rev-parse",
            code: out.code,
            detail: first_line(&out),
        });
    }
    if out.code != 0 {
        return Err(PatchError::BaseNotFound {
            base: rev.to_string(),
            detail: first_line(&out),
        });
    }
    Ok(out.stdout.trim().to_string())
}

/// Resolves a named base branch using the repository's origin-first branch rule:
/// `refs/remotes/origin/<base_branch>`, else `refs/heads/<base_branch>`, refusing symbolic refs
/// and revision expressions.
fn resolve_base_branch(
    worktree: &Path,
    base_branch: &str,
    runner: &dyn CommandRunner,
) -> Result<String, PatchError> {
    let trimmed = base_branch.trim();
    if trimmed.is_empty() || trimmed != base_branch || base_branch.starts_with('-') {
        return Err(PatchError::BaseNotFound {
            base: base_branch.to_string(),
            detail: "invalid branch name".into(),
        });
    }
    for candidate in [
        format!("refs/remotes/origin/{base_branch}"),
        format!("refs/heads/{base_branch}"),
    ] {
        let show = run_git(
            worktree,
            &["show-ref", "--verify", "--quiet", &candidate],
            &[],
            None,
            runner,
        );
        if is_runner_failure(show.code) {
            return Err(PatchError::GitFailed {
                command: "show-ref",
                code: show.code,
                detail: first_line(&show),
            });
        }
        if show.code != 0 {
            continue;
        }
        let sym = run_git(
            worktree,
            &["symbolic-ref", "--quiet", &candidate],
            &[],
            None,
            runner,
        );
        if is_runner_failure(sym.code) {
            return Err(PatchError::GitFailed {
                command: "symbolic-ref",
                code: sym.code,
                detail: first_line(&sym),
            });
        }
        if sym.code != 0 {
            return Ok(candidate);
        }
    }
    Err(PatchError::BaseNotFound {
        base: base_branch.to_string(),
        detail: "branch not found in refs/remotes/origin or refs/heads".into(),
    })
}

fn parse_numstat_z(raw: &str) -> PatchSize {
    let parts: Vec<&str> = raw.split('\0').collect();
    let mut size = PatchSize::default();
    let mut i = 0;
    while i < parts.len() {
        let entry = parts[i];
        if entry.is_empty() {
            i += 1;
            continue;
        }
        let mut fields = entry.splitn(3, '\t');
        let added = fields.next().unwrap_or("");
        let deleted = fields.next().unwrap_or("");
        let rest = fields.next().unwrap_or("");
        if let Ok(n) = added.parse::<u64>() {
            size.added += n;
        }
        if let Ok(n) = deleted.parse::<u64>() {
            size.deleted += n;
        }
        // In `git diff --numstat -z`, renames/copies have an empty path field followed by
        // `<old>\0<new>\0`, so advance past those two path entries.
        i += if rest.is_empty() { 3 } else { 1 };
    }
    size
}

/// Computes the stable git patch-id (`git patch-id --stable`) for raw patch bytes.
/// Returns `Ok(None)` when `patch` is empty or `git patch-id --stable` emits no line.
pub fn patch_id(patch: &[u8], runner: &dyn CommandRunner) -> Result<Option<String>, PatchError> {
    if patch.is_empty() {
        return Ok(None);
    }
    let env = [("LC_ALL", "C".into())];
    let out = runner.run_with_stdin(
        "git",
        &["-c", "patchid.verbatim=false", "patch-id", "--stable"],
        RunOptions {
            cwd: None,
            env: &env,
            timeout: Some(TREE_TIMEOUT),
        },
        patch,
    );
    if out.code != 0 {
        return Err(PatchError::GitFailed {
            command: "patch-id",
            code: out.code,
            detail: first_line(&out),
        });
    }
    Ok(out.stdout.split_whitespace().next().map(str::to_string))
}

/// Returns the merge-base commit OID of `worktree`'s `HEAD` and `base_branch`
/// (resolved origin-first: `refs/remotes/origin/<base_branch>`, else `refs/heads/<base_branch>`).
pub fn merge_base(
    worktree: &Path,
    base_branch: &str,
    runner: &dyn CommandRunner,
) -> Result<String, PatchError> {
    ensure_worktree(worktree, runner)?;
    let base_ref = resolve_base_branch(worktree, base_branch, runner)?;
    let out = run_git(
        worktree,
        &["merge-base", "HEAD", &base_ref],
        &[],
        None,
        runner,
    );
    if out.code == 1 {
        return Err(PatchError::BaseNotFound {
            base: base_branch.to_string(),
            detail: "no common ancestor with HEAD".into(),
        });
    }
    if out.code != 0 {
        return Err(PatchError::GitFailed {
            command: "merge-base",
            code: out.code,
            detail: first_line(&out),
        });
    }
    Ok(out.stdout.trim().to_string())
}

fn run_diff(
    worktree: &Path,
    target_args: &[&str],
    extra_env: &[(&str, String)],
    tmp_dir: &Path,
    runner: &dyn CommandRunner,
) -> Result<PatchDiff, PatchError> {
    let patch_file = tmp_dir.join("out.patch");
    let output_arg = format!("--output={}", patch_file.display());
    let mut diff_args = vec![
        "-c",
        "core.quotepath=true",
        "diff",
        "--binary",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--no-relative",
        "--submodule=short",
        "--ignore-submodules=none",
        "-M",
        output_arg.as_str(),
    ];
    diff_args.extend_from_slice(target_args);
    let diff_out = run_git(worktree, &diff_args, extra_env, Some(TREE_TIMEOUT), runner);
    if diff_out.code != 0 {
        return Err(PatchError::GitFailed {
            command: "diff",
            code: diff_out.code,
            detail: first_line(&diff_out),
        });
    }
    let patch = fs::read(&patch_file).map_err(|e| io_err("read patch", e))?;

    let mut stat_args = vec![
        "diff",
        "--numstat",
        "-z",
        "--no-textconv",
        "--no-relative",
        "--ignore-submodules=none",
        "-M",
    ];
    stat_args.extend_from_slice(target_args);
    let numstat_out = run_git(worktree, &stat_args, extra_env, Some(TREE_TIMEOUT), runner);
    if numstat_out.code != 0 {
        return Err(PatchError::GitFailed {
            command: "diff",
            code: numstat_out.code,
            detail: first_line(&numstat_out),
        });
    }
    let size = parse_numstat_z(&numstat_out.stdout);
    let id = patch_id(&patch, runner)?;
    Ok(PatchDiff {
        patch,
        patch_id: id,
        size,
    })
}

/// Captures `worktree`'s working files (tracked changes and untracked non-ignored files, including
/// binaries) against `base` without modifying `HEAD`, the real index, working files, or stashes.
pub fn capture_patch(
    worktree: &Path,
    base: &str,
    runner: &dyn CommandRunner,
) -> Result<CapturedPatch, PatchError> {
    ensure_worktree(worktree, runner)?;
    let base_oid = resolve_commit(worktree, base, runner)?;

    let idx_out = run_git(
        worktree,
        &["rev-parse", "--git-path", "index"],
        &[],
        None,
        runner,
    );
    if idx_out.code != 0 {
        return Err(PatchError::GitFailed {
            command: "rev-parse",
            code: idx_out.code,
            detail: first_line(&idx_out),
        });
    }
    let real_index = worktree.join(idx_out.stdout.trim());

    let tmp = TempDir::new()?;
    let tmp_index = tmp.path.join("index");
    if real_index.is_file() {
        fs::copy(&real_index, &tmp_index).map_err(|e| io_err("copy index", e))?;
        // Preserve the real index's mtime so git's racy-clean check still fires for files modified
        // in the same second as the index.
        if let Ok(mtime) = fs::metadata(&real_index).and_then(|m| m.modified())
            && let Ok(f) = fs::File::options().write(true).open(&tmp_index)
        {
            let _ = f.set_modified(mtime);
        }
    }
    let idx_env = [("GIT_INDEX_FILE", tmp_index.to_string_lossy().into_owned())];

    let add_out = run_git(
        worktree,
        &["add", "--sparse", "-A"],
        &idx_env,
        Some(TREE_TIMEOUT),
        runner,
    );
    if add_out.code != 0 {
        return Err(PatchError::GitFailed {
            command: "add",
            code: add_out.code,
            detail: first_line(&add_out),
        });
    }

    let diff = run_diff(
        worktree,
        &["--cached", &base_oid],
        &idx_env,
        &tmp.path,
        runner,
    )?;
    Ok(CapturedPatch {
        base: base_oid,
        patch: diff.patch,
        patch_id: diff.patch_id,
        size: diff.size,
    })
}

fn materialize_tree(
    worktree: &Path,
    cap: &CapturedPatch,
    name: &str,
    tmp_dir: &Path,
    runner: &dyn CommandRunner,
) -> Result<String, PatchError> {
    let base_oid = resolve_commit(worktree, &cap.base, runner)?;
    let idx_path = tmp_dir.join(format!("{name}.index"));
    let idx_env = [("GIT_INDEX_FILE", idx_path.to_string_lossy().into_owned())];

    let rt_out = run_git(
        worktree,
        &["read-tree", &base_oid],
        &idx_env,
        Some(TREE_TIMEOUT),
        runner,
    );
    if rt_out.code != 0 {
        return Err(PatchError::GitFailed {
            command: "read-tree",
            code: rt_out.code,
            detail: first_line(&rt_out),
        });
    }

    if !cap.patch.is_empty() {
        let patch_path = tmp_dir.join(format!("{name}.patch"));
        fs::write(&patch_path, &cap.patch).map_err(|e| io_err("write patch", e))?;
        let patch_s = patch_path.to_string_lossy();
        let apply_out = run_git(
            worktree,
            &["apply", "--cached", "--whitespace=nowarn", patch_s.as_ref()],
            &idx_env,
            Some(TREE_TIMEOUT),
            runner,
        );
        if apply_out.code != 0 {
            return Err(PatchError::ApplyFailed {
                detail: first_line(&apply_out),
            });
        }
    }

    let wt_out = run_git(
        worktree,
        &["write-tree"],
        &idx_env,
        Some(TREE_TIMEOUT),
        runner,
    );
    if wt_out.code != 0 {
        return Err(PatchError::GitFailed {
            command: "write-tree",
            code: wt_out.code,
            detail: first_line(&wt_out),
        });
    }
    Ok(wt_out.stdout.trim().to_string())
}

/// Computes the step-to-step change between two captures of the same working copy.
pub fn diff_captures(
    worktree: &Path,
    before: &CapturedPatch,
    after: &CapturedPatch,
    runner: &dyn CommandRunner,
) -> Result<PatchDiff, PatchError> {
    ensure_worktree(worktree, runner)?;
    let tmp = TempDir::new()?;
    let tree1 = materialize_tree(worktree, before, "before", &tmp.path, runner)?;
    let tree2 = materialize_tree(worktree, after, "after", &tmp.path, runner)?;

    if tree1 == tree2 {
        return Ok(PatchDiff {
            patch: Vec::new(),
            patch_id: None,
            size: PatchSize::default(),
        });
    }

    run_diff(worktree, &[&tree1, &tree2], &[], &tmp.path, runner)
}

#[cfg(test)]
#[path = "patch_tests.rs"]
mod tests;

#[cfg(test)]
#[path = "patch_error_tests.rs"]
mod error_tests;
