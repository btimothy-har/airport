//! Shared default-branch resolution and fetch for flights' copies and detached controller checkouts.

use super::worktree_lock::try_with_repo_fetch_lock;
use super::{CopyContext, CopyError, Git, NET_TIMEOUT, Repo, first_line, git_exec, real};
use crate::run::{CommandOutput, CommandRunner, DEFAULT_TIMEOUT};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DefaultBranchTarget {
    pub branch: String,
    pub target_sha: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FetchErrorKind {
    FetchFailed,
    NoDefaultBranch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FetchError {
    pub kind: FetchErrorKind,
    pub message: String,
}

impl FetchError {
    fn failed(message: impl Into<String>) -> Self {
        Self {
            kind: FetchErrorKind::FetchFailed,
            message: message.into(),
        }
    }

    fn no_default_branch(message: impl Into<String>) -> Self {
        Self {
            kind: FetchErrorKind::NoDefaultBranch,
            message: message.into(),
        }
    }
}

impl From<FetchError> for CopyError {
    fn from(err: FetchError) -> Self {
        CopyError::new(err.message)
    }
}

pub(super) struct ResolvedDefaultBranch {
    pub(super) branch: String,
    pub(super) target_ref: String,
    pub(super) target_sha: String,
}

impl ResolvedDefaultBranch {
    fn into_target(self) -> DefaultBranchTarget {
        DefaultBranchTarget {
            branch: self.branch,
            target_sha: self.target_sha,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckoutStatus {
    pub head: String,
    pub target: String,
    pub branch: String,
    pub ahead: u32,
    pub behind: u32,
}

fn is_commit_oid(s: &str) -> bool {
    (s.len() == 40 || s.len() == 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}

fn is_missing_remote_ref(stderr: &str) -> bool {
    stderr.contains("couldn't find remote ref")
}

fn ask_remote_default_branch(
    git: &Git<'_>,
    quiet: &[(&str, String)],
) -> Result<String, FetchError> {
    let asked = git.exec(
        &["ls-remote", "--symref", "origin", "HEAD"],
        Some(NET_TIMEOUT),
        quiet,
    );
    if asked.code != 0 {
        return Err(FetchError::failed(format!(
            "git ls-remote --symref origin HEAD failed: {}",
            first_line(&asked.stderr)
        )));
    }
    let branch = asked
        .stdout
        .lines()
        .find_map(|l| l.strip_prefix("ref: refs/heads/")?.strip_suffix("\tHEAD"))
        .unwrap_or("");
    if branch.is_empty() {
        return Err(FetchError::no_default_branch(
            "origin has no default branch to start from",
        ));
    }
    Ok(branch.to_string())
}

fn run_default_fetch(git: &Git<'_>, branch: &str, quiet: &[(&str, String)]) -> CommandOutput {
    let refspec = format!("+refs/heads/{branch}:refs/remotes/origin/{branch}");
    git.exec(
        &[
            "-c",
            "gc.auto=0",
            "fetch",
            "--no-write-fetch-head",
            "--no-tags",
            "--no-recurse-submodules",
            "origin",
            &refspec,
        ],
        Some(NET_TIMEOUT),
        quiet,
    )
}

/// Non-blocking fetch of the repository's default branch ref on `place.main` without touching any
/// checkout, returning `Ok(None)` immediately when another operation already holds the
/// repository's fetch lock.
///
/// When `origin` is configured, resolves the default branch via `refs/remotes/origin/HEAD`
/// (falling back to `git ls-remote --symref origin HEAD`, and retrying once via `ls-remote`
/// without rewriting `origin/HEAD` when the recorded remote branch is missing). When `origin` does
/// not exist (exit 2), resolves local `main` or `master` without fetching; any other `remote
/// get-url` failure is an error.
pub fn try_fetch_default_branch(
    ctx: &CopyContext<'_>,
    place: &Repo,
) -> Result<Option<DefaultBranchTarget>, FetchError> {
    match try_with_repo_fetch_lock(&place.main, || {
        resolve_default_branch_locked(ctx, place, true).map(ResolvedDefaultBranch::into_target)
    }) {
        Some(res) => res.map(Some),
        None => Ok(None),
    }
}

pub(super) fn resolve_default_branch_locked(
    ctx: &CopyContext<'_>,
    place: &Repo,
    allow_head_fallback: bool,
) -> Result<ResolvedDefaultBranch, FetchError> {
    let git = Git {
        ctx,
        dir: &place.main,
    };
    let remote = git.run(&["remote", "get-url", "origin"]);
    if remote.code == 2 {
        for name in ["main", "master"] {
            let target_ref = format!("refs/heads/{name}");
            let rev = git.run(&["rev-parse", "--verify", &target_ref]);
            let sha = rev.stdout.trim();
            if rev.code == 0 && is_commit_oid(sha) {
                return Ok(ResolvedDefaultBranch {
                    branch: name.into(),
                    target_ref,
                    target_sha: sha.into(),
                });
            }
        }
        if allow_head_fallback {
            let rev = git.run(&["rev-parse", "--verify", "HEAD^{commit}"]);
            let sha = rev.stdout.trim();
            if rev.code == 0 && is_commit_oid(sha) {
                return Ok(ResolvedDefaultBranch {
                    branch: String::new(),
                    target_ref: sha.into(),
                    target_sha: sha.into(),
                });
            }
            return Err(FetchError::no_default_branch(format!(
                "{} has no origin, no local main or master branch, and no commit on HEAD to start from",
                place.main.display()
            )));
        }
        return Err(FetchError::no_default_branch(format!(
            "{} has no origin and no local main or master branch to start from",
            place.main.display()
        )));
    }
    if remote.code != 0 {
        return Err(FetchError::failed(format!(
            "git remote get-url origin failed: {}",
            first_line(&remote.stderr)
        )));
    }

    let sym = git.run(&["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    let recorded_branch = (sym.code == 0)
        .then(|| {
            let trimmed = sym.stdout.trim();
            trimmed.strip_prefix("origin/").unwrap_or(trimmed)
        })
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let ssh_base = ctx
        .env
        .get("GIT_SSH_COMMAND")
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let cfg = git.run(&["config", "--get", "core.sshCommand"]);
            let val = cfg.stdout.trim();
            (cfg.code == 0 && !val.is_empty()).then(|| val.to_string())
        })
        .unwrap_or_else(|| "ssh".into());
    let quiet = [("GIT_SSH_COMMAND", format!("{ssh_base} -o BatchMode=yes"))];

    let (mut branch, from_recorded_head) = match recorded_branch {
        Some(b) => (b, true),
        None => (ask_remote_default_branch(&git, &quiet)?, false),
    };

    let mut fetched = run_default_fetch(&git, &branch, &quiet);
    if fetched.code != 0
        && from_recorded_head
        && is_missing_remote_ref(&fetched.stderr)
        && let Ok(remote_branch) = ask_remote_default_branch(&git, &quiet)
        && remote_branch != branch
    {
        branch = remote_branch;
        fetched = run_default_fetch(&git, &branch, &quiet);
    }
    if fetched.code != 0 {
        let refspec = format!("+refs/heads/{branch}:refs/remotes/origin/{branch}");
        return Err(FetchError::failed(format!(
            "git fetch origin {refspec} failed: {}",
            first_line(&fetched.stderr)
        )));
    }

    let target_ref = format!("refs/remotes/origin/{branch}");
    let rev = git.run(&["rev-parse", "--verify", &target_ref]);
    if rev.code != 0 {
        return Err(FetchError::failed(format!(
            "git rev-parse --verify {target_ref} failed: {}",
            first_line(&rev.stderr)
        )));
    }
    let target_sha = rev.stdout.trim().to_string();
    if !is_commit_oid(&target_sha) {
        return Err(FetchError::failed(format!(
            "git rev-parse --verify {target_ref} returned invalid oid: {}",
            first_line(&rev.stdout)
        )));
    }

    Ok(ResolvedDefaultBranch {
        branch,
        target_ref,
        target_sha,
    })
}

fn ceiling_env(checkout_path: &Path) -> Vec<(&'static str, String)> {
    match real(checkout_path).parent() {
        Some(parent) => vec![(
            "GIT_CEILING_DIRECTORIES",
            parent.to_string_lossy().into_owned(),
        )],
        None => Vec::new(),
    }
}

fn read_checkout_head_checked(
    runner: &dyn CommandRunner,
    checkout_path: &Path,
) -> Result<String, CopyError> {
    let env = ceiling_env(checkout_path);
    let out = git_exec(
        runner,
        checkout_path,
        &["rev-parse", "--verify", "HEAD"],
        Some(DEFAULT_TIMEOUT),
        &env,
        None,
    );
    if out.code != 0 {
        return Err(CopyError::new(format!(
            "git rev-parse HEAD failed: {}",
            first_line(&out.stderr)
        )));
    }
    let sha = out.stdout.trim();
    if !is_commit_oid(sha) {
        return Err(CopyError::new(format!(
            "git rev-parse HEAD returned invalid oid: {}",
            first_line(&out.stdout)
        )));
    }
    Ok(sha.to_string())
}

/// Inspects a controller checkout's `HEAD` and how many commits it is ahead of and behind `target`.
pub fn inspect_checkout_status(
    runner: &dyn CommandRunner,
    checkout_path: &Path,
    target: &DefaultBranchTarget,
) -> Result<CheckoutStatus, CopyError> {
    let head = read_checkout_head_checked(runner, checkout_path)?;
    let env = ceiling_env(checkout_path);
    let range = format!("{head}...{}", target.target_sha);
    let count_out = git_exec(
        runner,
        checkout_path,
        &["rev-list", "--left-right", "--count", &range],
        Some(DEFAULT_TIMEOUT),
        &env,
        None,
    );
    if count_out.code != 0 {
        return Err(CopyError::new(format!(
            "git rev-list --left-right --count {range} failed: {}",
            first_line(&count_out.stderr)
        )));
    }
    let mut parts = count_out.stdout.split_whitespace();
    let (ahead, behind) = match (parts.next(), parts.next(), parts.next()) {
        (Some(a), Some(b), None) => a.parse::<u32>().ok().zip(b.parse::<u32>().ok()),
        _ => None,
    }
    .ok_or_else(|| {
        CopyError::new(format!(
            "unexpected git rev-list --left-right --count output: {}",
            first_line(&count_out.stdout)
        ))
    })?;

    Ok(CheckoutStatus {
        head,
        target: target.target_sha.clone(),
        branch: target.branch.clone(),
        ahead,
        behind,
    })
}

/// Best-effort read of `checkout_path`'s current 40- or 64-hex `HEAD` commit SHA,
/// bounded so a checkout that lost its `.git` never walks into an enclosing repository.
pub fn read_checkout_head(runner: &dyn CommandRunner, checkout_path: &Path) -> Option<String> {
    read_checkout_head_checked(runner, checkout_path).ok()
}

#[cfg(test)]
#[path = "controller_fetch_tests.rs"]
mod tests;
