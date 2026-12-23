//! Patch capture, stable patch identity, and tree-to-tree diffs for git working copies.

use crate::copies::{
    BINARY_DIFF_FLAGS, TREE_TIMEOUT, first_line, git_exec, io_error_code, mkdir_0700,
};
use crate::run::{CommandOutput, CommandRunner};
use std::path::{Path, PathBuf};
use std::time::Duration;
use std::{fmt, fs};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PatchError {
    pub message: String,
}

impl PatchError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl fmt::Display for PatchError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for PatchError {}

/// A captured patch and its metadata.
///
/// `tree` is an unreachable loose git tree object written into the repository's object store;
/// `git gc` can prune it after its grace period, so comparing captures with [`diff_trees`] weeks
/// later can fail with [`PatchError`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedPatch {
    pub base: String,
    pub tree: String,
    pub patch: Vec<u8>,
    pub patch_id: Option<String>,
    pub added: u64,
    pub deleted: u64,
}

struct TempDir(PathBuf);

impl TempDir {
    fn new() -> Result<Self, PatchError> {
        let mut bytes = [0u8; 8];
        getrandom::getrandom(&mut bytes).map_err(|e| PatchError::new(format!("temp dir: {e}")))?;
        let hex: String = bytes.iter().map(|b| format!("{b:02x}")).collect();
        let path = std::env::temp_dir().join(format!("airport-patch-{}-{hex}", std::process::id()));
        mkdir_0700(&path)
            .map_err(|e| PatchError::new(format!("create temp dir: {}", io_error_code(&e))))?;
        Ok(Self(path))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn git_ok(
    runner: &dyn CommandRunner,
    dir: &Path,
    args: &[&str],
    timeout: Option<Duration>,
    env: &[(&str, String)],
    stdin_file: Option<&Path>,
) -> Result<CommandOutput, PatchError> {
    let out = git_exec(runner, dir, args, timeout, env, stdin_file);
    if out.code == 0 {
        return Ok(out);
    }
    let detail = first_line(&out.stderr);
    let msg = if detail.is_empty() {
        format!(
            "git {} failed (exit {})",
            args.first().copied().unwrap_or(""),
            out.code
        )
    } else {
        detail
    };
    Err(PatchError::new(msg))
}

fn parse_numstat(raw: &str) -> (u64, u64) {
    let (mut added, mut deleted) = (0u64, 0u64);
    for line in raw.lines() {
        let mut cols = line.split('\t');
        if let Some(a) = cols.next().and_then(|s| s.parse::<u64>().ok()) {
            added += a;
        }
        if let Some(d) = cols.next().and_then(|s| s.parse::<u64>().ok()) {
            deleted += d;
        }
    }
    (added, deleted)
}

fn patch_id(
    runner: &dyn CommandRunner,
    worktree: &Path,
    id_patch_file: &Path,
) -> Result<Option<String>, PatchError> {
    if fs::metadata(id_patch_file)
        .map(|m| m.len() == 0)
        .unwrap_or(true)
    {
        return Ok(None);
    }
    let out = git_ok(
        runner,
        worktree,
        &["patch-id", "--verbatim"],
        Some(TREE_TIMEOUT),
        &[],
        Some(id_patch_file),
    )?;
    Ok(out.stdout.split_whitespace().next().map(str::to_string))
}

fn diff_into(
    worktree: &Path,
    from: &str,
    to: &str,
    tmp: &Path,
    runner: &dyn CommandRunner,
) -> Result<CapturedPatch, PatchError> {
    // Clear GIT_DIFF_OPTS so host environment cannot override context size or diff algorithm.
    let diff_env = [("GIT_DIFF_OPTS", String::new())];
    let patch_file = tmp.join("out.patch");
    let id_file = tmp.join("id.patch");

    let write_diff = |file: &Path, unified: &str| -> Result<(), PatchError> {
        let out_arg = format!("--output={}", file.display());
        let mut args = vec!["-c", "core.quotepath=true", "diff"];
        args.extend_from_slice(BINARY_DIFF_FLAGS);
        args.extend_from_slice(&[
            unified,
            "--inter-hunk-context=0",
            "--diff-algorithm=myers",
            "--submodule=short",
            "--ignore-submodules=none",
            "-M",
            &out_arg,
            from,
            to,
        ]);
        git_ok(runner, worktree, &args, Some(TREE_TIMEOUT), &diff_env, None)?;
        Ok(())
    };

    write_diff(&patch_file, "--unified=3")?;
    write_diff(&id_file, "--unified=0")?;

    let patch = fs::read(&patch_file)
        .map_err(|e| PatchError::new(format!("read patch: {}", io_error_code(&e))))?;
    let stat = git_ok(
        runner,
        worktree,
        &[
            "diff",
            "--numstat",
            "--no-textconv",
            "--no-relative",
            "--diff-algorithm=myers",
            "--ignore-submodules=none",
            "-M",
            from,
            to,
        ],
        Some(TREE_TIMEOUT),
        &diff_env,
        None,
    )?;
    let (added, deleted) = parse_numstat(&stat.stdout);
    let patch_id = patch_id(runner, worktree, &id_file)?;

    Ok(CapturedPatch {
        base: from.to_string(),
        tree: to.to_string(),
        patch,
        patch_id,
        added,
        deleted,
    })
}

fn write_worktree_tree(
    worktree: &Path,
    tmp_dir: &Path,
    runner: &dyn CommandRunner,
) -> Result<String, PatchError> {
    let idx_rel = git_ok(
        runner,
        worktree,
        &["rev-parse", "--git-path", "index"],
        None,
        &[],
        None,
    )?
    .stdout
    .trim()
    .to_string();
    let real_index = worktree.join(idx_rel);

    let tmp_index = tmp_dir.join("index");
    if real_index.is_file() {
        fs::copy(&real_index, &tmp_index)
            .map_err(|e| PatchError::new(format!("copy index: {}", io_error_code(&e))))?;
        if let Ok(mtime) = fs::metadata(&real_index).and_then(|m| m.modified())
            && let Ok(f) = fs::File::options().write(true).open(&tmp_index)
        {
            let _ = f.set_modified(mtime);
        }
    }
    let idx_env = [("GIT_INDEX_FILE", tmp_index.to_string_lossy().into_owned())];
    git_ok(
        runner,
        worktree,
        &[
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.splitIndex=false",
            "-c",
            "core.fsmonitor=false",
            "add",
            "--sparse",
            "-A",
        ],
        Some(TREE_TIMEOUT),
        &idx_env,
        None,
    )?;
    Ok(git_ok(
        runner,
        worktree,
        &[
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.splitIndex=false",
            "-c",
            "core.fsmonitor=false",
            "write-tree",
        ],
        Some(TREE_TIMEOUT),
        &idx_env,
        None,
    )?
    .stdout
    .trim()
    .to_string())
}

/// Captures `worktree`'s working files (tracked changes and untracked non-ignored files) as an
/// unreachable git tree OID without running `git diff` or modifying `HEAD`, the real index, or
/// working files. Compare two tree OIDs for an exact files-unchanged check.
pub fn capture_tree(worktree: &Path, runner: &dyn CommandRunner) -> Result<String, PatchError> {
    let tmp = TempDir::new()?;
    write_worktree_tree(worktree, &tmp.0, runner)
}

/// The commit [`capture_patch`] measures from: the merge base of `HEAD` and `base_ref`.
pub fn base_commit(
    worktree: &Path,
    base_ref: &str,
    runner: &dyn CommandRunner,
) -> Result<String, PatchError> {
    Ok(git_ok(
        runner,
        worktree,
        &["merge-base", "HEAD", base_ref],
        None,
        &[],
        None,
    )?
    .stdout
    .trim()
    .to_string())
}

/// Captures `worktree`'s working files (tracked changes and untracked non-ignored files, including
/// binaries) against the merge base of `HEAD` and `base_ref`, without modifying `HEAD`, the real
/// index, working files, stashes, or hooks.
///
/// A nested git repository or submodule is recorded only as a gitlink; its files are not included
/// in the patch.
pub fn capture_patch(
    worktree: &Path,
    base_ref: &str,
    runner: &dyn CommandRunner,
) -> Result<CapturedPatch, PatchError> {
    let base = base_commit(worktree, base_ref, runner)?;
    let tmp = TempDir::new()?;
    let tree = write_worktree_tree(worktree, &tmp.0, runner)?;
    diff_into(worktree, &base, &tree, &tmp.0, runner)
}

/// Diffs two tree (or commit) IDs in `worktree` using the same canonical diff and patch-id rules as
/// [`capture_patch`]. Compare two captures' `tree` fields to check whether files changed; pass
/// `(&before.tree, &after.tree)` here for a step's own change.
///
/// Fails with [`PatchError`] if either tree object has been pruned by `git gc`.
pub fn diff_trees(
    worktree: &Path,
    from_tree: &str,
    to_tree: &str,
    runner: &dyn CommandRunner,
) -> Result<CapturedPatch, PatchError> {
    let tmp = TempDir::new()?;
    diff_into(worktree, from_tree, to_tree, &tmp.0, runner)
}

/// Names the files that differ between two trees; a renamed file is named by both its names.
pub fn changed_paths(
    worktree: &Path,
    from_tree: &str,
    to_tree: &str,
    runner: &dyn CommandRunner,
) -> Result<Vec<String>, PatchError> {
    let out = git_ok(
        runner,
        worktree,
        &[
            "diff",
            "--name-only",
            "-z",
            "--no-renames",
            "--no-relative",
            "--ignore-submodules=none",
            from_tree,
            to_tree,
        ],
        Some(TREE_TIMEOUT),
        &[],
        None,
    )?;
    Ok(out
        .stdout
        .split('\0')
        .filter(|path| !path.is_empty())
        .map(str::to_string)
        .collect())
}

#[cfg(test)]
#[path = "patch_tests.rs"]
mod tests;
