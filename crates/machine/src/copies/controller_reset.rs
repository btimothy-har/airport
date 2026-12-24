//! Resets a repository controller's detached linked worktree to the fetched default branch.

use super::controller::{ControllerCheckoutState, check_controller_checkout};
use super::worktree_lock::with_repo_worktree_lock;
use super::{CopyContext, Git, Repo, TREE_TIMEOUT, first_line, start_point};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResetCheckoutOutcome {
    pub branch: String,
    pub previous_head: String,
    pub head: String,
    pub discarded_tracked: u64,
    pub discarded_untracked: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResetCheckoutError {
    CheckoutMissing(String),
    SubfolderMissing(String),
    FetchFailed(String),
    Internal(String),
}

fn branch_display_name(start_ref: &str) -> String {
    start_ref
        .strip_prefix("refs/remotes/origin/")
        .or_else(|| start_ref.strip_prefix("refs/heads/"))
        .unwrap_or(start_ref)
        .to_string()
}

/// Counts tracked and untracked entries reported by `git status --porcelain=v1 -z --untracked-files=all`.
fn count_porcelain_z(stdout: &str) -> (u64, u64) {
    let mut tracked = 0u64;
    let mut untracked = 0u64;
    let mut records = stdout.split('\0').peekable();
    while let Some(rec) = records.next() {
        if rec.len() < 3 {
            continue;
        }
        let xy = &rec[..2];
        if xy == "??" {
            untracked += 1;
        } else if xy != "!!" {
            tracked += 1;
            // Porcelain v1 `-z` appends the original path as an extra NUL-terminated field for renames/copies.
            if matches!(xy.as_bytes()[0], b'R' | b'C') {
                let _ = records.next();
            }
        }
    }
    (tracked, untracked)
}

/// Fetches the default branch and hard-resets the controller's detached linked worktree to it,
/// preserving git-ignored warmed caches.
///
/// Fails closed before mutating if the checkout is missing or not a linked worktree of `place.main`,
/// if `git fetch` fails, or if a nested-folder tower's `subfolder` is absent from the target commit.
pub fn reset_controller_checkout(
    ctx: &CopyContext<'_>,
    place: &Repo,
    checkout_path: &Path,
    subfolder: Option<&str>,
) -> Result<ResetCheckoutOutcome, ResetCheckoutError> {
    match check_controller_checkout(ctx, place, checkout_path) {
        Ok(ControllerCheckoutState::Complete) => {}
        Ok(ControllerCheckoutState::Missing | ControllerCheckoutState::Incomplete) => {
            return Err(ResetCheckoutError::CheckoutMissing(format!(
                "controller checkout {} does not exist",
                checkout_path.display()
            )));
        }
        Err(err) => return Err(ResetCheckoutError::CheckoutMissing(err.message)),
    }

    let base = start_point(ctx, place)
        .map_err(|err| ResetCheckoutError::FetchFailed(err.message))?;
    let branch = branch_display_name(&base);

    let main_git = Git {
        ctx,
        dir: &place.main,
    };
    let target_spec = format!("{base}^{{commit}}");
    let resolved = main_git.timed(&["rev-parse", "--verify", &target_spec], TREE_TIMEOUT);
    if resolved.code != 0 {
        return Err(ResetCheckoutError::Internal(format!(
            "cannot resolve {base}: {}",
            first_line(&resolved.stderr)
        )));
    }
    let target_sha = resolved.stdout.trim().to_string();

    if let Some(sub) = subfolder {
        let tree_spec = format!("{target_sha}:{sub}");
        let check = main_git.timed(&["cat-file", "-t", &tree_spec], TREE_TIMEOUT);
        if check.code != 0 || check.stdout.trim() != "tree" {
            let short = &target_sha[..target_sha.len().min(7)];
            return Err(ResetCheckoutError::SubfolderMissing(format!(
                "subfolder {sub} does not exist in {branch} ({short})"
            )));
        }
    }

    with_repo_worktree_lock(&place.main, || {
        let wt_git = Git {
            ctx,
            dir: checkout_path,
        };
        let prev = wt_git.timed(&["rev-parse", "HEAD"], TREE_TIMEOUT);
        if prev.code != 0 {
            return Err(ResetCheckoutError::Internal(format!(
                "cannot read controller checkout HEAD: {}",
                first_line(&prev.stderr)
            )));
        }
        let previous_head = prev.stdout.trim().to_string();

        let status = wt_git.timed(
            &["status", "--porcelain=v1", "-z", "--untracked-files=all"],
            TREE_TIMEOUT,
        );
        if status.code != 0 {
            return Err(ResetCheckoutError::Internal(format!(
                "git status failed in controller checkout: {}",
                first_line(&status.stderr)
            )));
        }
        let (discarded_tracked, discarded_untracked) = count_porcelain_z(&status.stdout);

        let checkout = wt_git.timed(
            &["checkout", "--detach", "--force", &target_sha],
            TREE_TIMEOUT,
        );
        if checkout.code != 0 {
            return Err(ResetCheckoutError::Internal(format!(
                "git checkout failed in controller checkout: {}",
                first_line(&checkout.stderr)
            )));
        }

        // `-ffd` removes untracked files and nested untracked repos while preserving git-ignored caches.
        let clean = wt_git.timed(&["clean", "-ffd"], TREE_TIMEOUT);
        if clean.code != 0 {
            return Err(ResetCheckoutError::Internal(format!(
                "git clean failed in controller checkout: {}",
                first_line(&clean.stderr)
            )));
        }

        Ok(ResetCheckoutOutcome {
            branch,
            previous_head,
            head: target_sha,
            discarded_tracked,
            discarded_untracked,
        })
    })
}
