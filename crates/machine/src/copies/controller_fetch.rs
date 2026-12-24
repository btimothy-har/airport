//! Fetch-only default-branch inspection for detached controller checkouts.

use super::{CopyContext, CopyError, Git, NET_TIMEOUT, Repo, first_line, git_exec};
use crate::run::{CommandRunner, DEFAULT_TIMEOUT};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DefaultBranchTarget {
    pub branch: String,
    pub target_ref: String,
    pub target_sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CheckoutStatus {
    pub head: String,
    pub target: String,
    pub branch: String,
    pub behind: u32,
}

/// Fetches the repository's default branch ref on `place.main` without touching any checkout.
///
/// When `origin` is configured, resolves the default branch via `refs/remotes/origin/HEAD`
/// (falling back to `git ls-remote --symref origin HEAD`), runs `git -c gc.auto=0 fetch` with
/// non-interactive SSH/prompt settings and `NET_TIMEOUT`, and fails closed on any error.
/// When `origin` is absent, resolves local `refs/heads/main` or `refs/heads/master` without
/// running `git fetch`.
pub fn fetch_default_branch(
    ctx: &CopyContext<'_>,
    place: &Repo,
) -> Result<DefaultBranchTarget, CopyError> {
    super::worktree_lock::with_repo_fetch_lock(&place.main, || {
        fetch_default_branch_locked(ctx, place)
    })
}

fn fetch_default_branch_locked(
    ctx: &CopyContext<'_>,
    place: &Repo,
) -> Result<DefaultBranchTarget, CopyError> {
    let git = Git {
        ctx,
        dir: &place.main,
    };
    if git.run(&["remote", "get-url", "origin"]).code != 0 {
        for name in ["main", "master"] {
            let target_ref = format!("refs/heads/{name}");
            let rev = git.run(&["rev-parse", "--verify", &target_ref]);
            let sha = rev.stdout.trim();
            if rev.code == 0 && !sha.is_empty() {
                return Ok(DefaultBranchTarget {
                    branch: name.into(),
                    target_ref,
                    target_sha: sha.into(),
                });
            }
        }
        return Err(CopyError::new(format!(
            "{} has no origin and no local main or master branch",
            place.main.display()
        )));
    }

    let sym = git.run(&["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    let mut branch = if sym.code == 0 {
        let trimmed = sym.stdout.trim();
        trimmed
            .strip_prefix("origin/")
            .unwrap_or(trimmed)
            .to_string()
    } else {
        String::new()
    };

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
    let quiet = [
        ("GIT_SSH_COMMAND", format!("{ssh_base} -o BatchMode=yes")),
        ("GIT_TERMINAL_PROMPT", "0".into()),
    ];

    if branch.is_empty() {
        let asked = git.exec(
            &["ls-remote", "--symref", "origin", "HEAD"],
            Some(NET_TIMEOUT),
            &quiet,
        );
        if asked.code != 0 {
            return Err(CopyError::new(format!(
                "git ls-remote --symref origin HEAD failed: {}",
                first_line(&asked.stderr)
            )));
        }
        branch = asked
            .stdout
            .lines()
            .find_map(|l| l.strip_prefix("ref: refs/heads/")?.strip_suffix("\tHEAD"))
            .unwrap_or("")
            .to_string();
        if branch.is_empty() {
            return Err(CopyError::new("origin has no default branch to fetch"));
        }
    }

    let refspec = format!("+refs/heads/{branch}:refs/remotes/origin/{branch}");
    let fetched = git.exec(
        &["-c", "gc.auto=0", "fetch", "origin", &refspec],
        Some(NET_TIMEOUT),
        &quiet,
    );
    if fetched.code != 0 {
        return Err(CopyError::new(format!(
            "git fetch origin {refspec} failed: {}",
            first_line(&fetched.stderr)
        )));
    }

    let target_ref = format!("refs/remotes/origin/{branch}");
    let rev = git.run(&["rev-parse", "--verify", &target_ref]);
    if rev.code != 0 {
        return Err(CopyError::new(format!(
            "git rev-parse --verify {target_ref} failed: {}",
            first_line(&rev.stderr)
        )));
    }
    let target_sha = rev.stdout.trim().to_string();
    if target_sha.is_empty() {
        return Err(CopyError::new(format!(
            "git rev-parse --verify {target_ref} returned empty output"
        )));
    }

    Ok(DefaultBranchTarget {
        branch,
        target_ref,
        target_sha,
    })
}

/// Inspects a controller checkout's `HEAD` and how many commits it is behind `target`.
pub fn inspect_checkout_status(
    runner: &dyn CommandRunner,
    checkout_path: &Path,
    target: &DefaultBranchTarget,
) -> Result<CheckoutStatus, CopyError> {
    let prompt_env = [("GIT_TERMINAL_PROMPT", "0".into())];
    let head_out = git_exec(
        runner,
        checkout_path,
        &["rev-parse", "HEAD"],
        Some(DEFAULT_TIMEOUT),
        &prompt_env,
        None,
    );
    if head_out.code != 0 {
        return Err(CopyError::new(format!(
            "git rev-parse HEAD failed: {}",
            first_line(&head_out.stderr)
        )));
    }
    let head = head_out.stdout.trim().to_string();
    if head.is_empty() {
        return Err(CopyError::new("git rev-parse HEAD returned empty output"));
    }

    let range = format!("{head}..{}", target.target_sha);
    let count_out = git_exec(
        runner,
        checkout_path,
        &["rev-list", "--count", &range],
        Some(DEFAULT_TIMEOUT),
        &prompt_env,
        None,
    );
    if count_out.code != 0 {
        return Err(CopyError::new(format!(
            "git rev-list --count {range} failed: {}",
            first_line(&count_out.stderr)
        )));
    }
    let behind = count_out.stdout.trim().parse::<u32>().map_err(|_| {
        CopyError::new(format!(
            "unexpected git rev-list --count output: {}",
            first_line(&count_out.stdout)
        ))
    })?;

    Ok(CheckoutStatus {
        head,
        target: target.target_sha.clone(),
        branch: target.branch.clone(),
        behind,
    })
}

/// Best-effort read of `checkout_path`'s current 40-hex `HEAD` commit SHA.
pub fn read_checkout_head(runner: &dyn CommandRunner, checkout_path: &Path) -> Option<String> {
    let prompt_env = [("GIT_TERMINAL_PROMPT", "0".into())];
    let out = git_exec(
        runner,
        checkout_path,
        &["rev-parse", "HEAD"],
        Some(DEFAULT_TIMEOUT),
        &prompt_env,
        None,
    );
    if out.code != 0 {
        return None;
    }
    let sha = out.stdout.trim();
    (sha.len() == 40 && sha.bytes().all(|b| b.is_ascii_hexdigit())).then(|| sha.to_string())
}

#[cfg(test)]
#[path = "controller_fetch_tests.rs"]
mod tests;
