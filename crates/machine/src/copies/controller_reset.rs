//! Resets a repository controller's detached linked worktree to the fetched default branch.

use super::controller::{ControllerCheckoutState, check_controller_checkout};
use super::worktree_lock::with_repo_worktree_lock;
use super::{CopyContext, Git, Repo, TREE_TIMEOUT, controller_start_point, first_line, real};
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResetCheckoutOutcome {
    pub branch: String,
    pub previous_head: String,
    pub head: String,
    pub discarded_tracked: u64,
    pub discarded_untracked: u64,
    pub discarded_commits: u64,
    pub kept_nested_repos: u64,
    pub kept_submodules: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResetCheckoutError {
    CheckoutMissing(String),
    CheckoutInvalid(String),
    SubfolderMissing(String),
    FetchFailed(String),
    Internal(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct StatusCounts {
    tracked: u64,
    untracked: u64,
    nested_repos: u64,
}

fn branch_display_name(start_ref: &str) -> String {
    start_ref
        .strip_prefix("refs/remotes/origin/")
        .or_else(|| start_ref.strip_prefix("refs/heads/"))
        .unwrap_or("")
        .to_string()
}

fn check_complete_checkout(
    ctx: &CopyContext<'_>,
    place: &Repo,
    checkout_path: &Path,
) -> Result<(), ResetCheckoutError> {
    match check_controller_checkout(ctx, place, checkout_path) {
        Ok(ControllerCheckoutState::Complete) => Ok(()),
        Ok(ControllerCheckoutState::Missing) => Err(ResetCheckoutError::CheckoutMissing(format!(
            "controller checkout {} does not exist",
            checkout_path.display()
        ))),
        Ok(ControllerCheckoutState::Incomplete) => {
            Err(ResetCheckoutError::CheckoutInvalid(format!(
                "controller checkout {} is incomplete (missing ready marker)",
                checkout_path.display()
            )))
        }
        Err(err) => Err(ResetCheckoutError::CheckoutInvalid(err.message)),
    }
}

/// Counts tracked, untracked, and untracked nested-repository entries reported by
/// `git status --porcelain=v1 -z --untracked-files=all --ignore-submodules=all`.
fn count_porcelain_z(stdout: &str) -> StatusCounts {
    let mut tracked = 0u64;
    let mut untracked = 0u64;
    let mut nested_repos = 0u64;
    let mut records = stdout.split('\0');
    while let Some(rec) = records.next() {
        let bytes = rec.as_bytes();
        if bytes.len() < 3 || bytes[2] != b' ' {
            continue;
        }
        let (x, y) = (bytes[0], bytes[1]);
        if x == b'?' && y == b'?' {
            // With `--untracked-files=all`, git emits a trailing `/` on `??` only for untracked nested repos.
            if bytes.last() == Some(&b'/') {
                nested_repos += 1;
            } else {
                untracked += 1;
            }
        } else if !(x == b'!' && y == b'!') {
            tracked += 1;
            // Porcelain v1 `-z` appends the original path as an extra NUL-terminated field for renames/copies.
            if matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C') {
                let _ = records.next();
            }
        }
    }
    StatusCounts {
        tracked,
        untracked,
        nested_repos,
    }
}

fn count_skipped_repos(stdout: &str, stderr: &str) -> u64 {
    stdout
        .lines()
        .chain(stderr.lines())
        .filter(|line| line.starts_with("Skipping repository "))
        .count() as u64
}

fn count_submodules(wt_git: &Git<'_>) -> u64 {
    let ls = wt_git.timed(&["ls-files", "--stage"], TREE_TIMEOUT);
    if ls.code != 0 {
        return 0;
    }
    ls.stdout
        .lines()
        .filter(|line| line.starts_with("160000 "))
        .count() as u64
}

/// Fetches the default branch and hard-resets the controller's detached linked worktree to it,
/// preserving git-ignored warmed caches, untracked nested repositories, and submodules.
///
/// Fails closed before mutating if the checkout is missing, incomplete, or not a linked worktree
/// of `place.main`, if `git fetch` fails, or if a nested-folder tower's `subfolder` is absent
/// from the target commit.
pub fn reset_controller_checkout(
    ctx: &CopyContext<'_>,
    place: &Repo,
    checkout_path: &Path,
    subfolder: Option<&str>,
) -> Result<ResetCheckoutOutcome, ResetCheckoutError> {
    check_complete_checkout(ctx, place, checkout_path)?;

    let base = controller_start_point(ctx, place)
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
        // Re-verify inside the worktree lock and confirm git sees this exact path as top-level
        // so a forced checkout can never walk up into an enclosing repository.
        check_complete_checkout(ctx, place, checkout_path)?;
        let wt_git = Git {
            ctx,
            dir: checkout_path,
        };
        let top = wt_git.timed(&["rev-parse", "--show-toplevel"], TREE_TIMEOUT);
        if top.code != 0 || real(Path::new(top.stdout.trim())) != real(checkout_path) {
            return Err(ResetCheckoutError::CheckoutInvalid(format!(
                "controller checkout {} is not its own git top-level",
                checkout_path.display()
            )));
        }

        let prev = wt_git.timed(&["rev-parse", "HEAD"], TREE_TIMEOUT);
        if prev.code != 0 {
            return Err(ResetCheckoutError::Internal(format!(
                "cannot read controller checkout HEAD: {}",
                first_line(&prev.stderr)
            )));
        }
        let previous_head = prev.stdout.trim().to_string();

        let rev_list = wt_git.timed(
            &[
                "rev-list",
                "--count",
                "HEAD",
                "--not",
                "--branches",
                "--tags",
                "--remotes",
            ],
            TREE_TIMEOUT,
        );
        if rev_list.code != 0 {
            return Err(ResetCheckoutError::Internal(format!(
                "cannot count detached commits in controller checkout: {}",
                first_line(&rev_list.stderr)
            )));
        }
        let discarded_commits = rev_list.stdout.trim().parse::<u64>().map_err(|err| {
            ResetCheckoutError::Internal(format!("invalid detached commit count: {err}"))
        })?;

        let status = wt_git.timed(
            &[
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=all",
                "--ignore-submodules=all",
            ],
            TREE_TIMEOUT,
        );
        if status.code != 0 {
            return Err(ResetCheckoutError::Internal(format!(
                "git status failed in controller checkout: {}",
                first_line(&status.stderr)
            )));
        }
        let counts = count_porcelain_z(&status.stdout);
        let kept_submodules = count_submodules(&wt_git);

        let checkout = wt_git.timed(
            &[
                "checkout",
                "--detach",
                "--force",
                "--no-recurse-submodules",
                &target_sha,
            ],
            TREE_TIMEOUT,
        );
        if checkout.code != 0 {
            return Err(ResetCheckoutError::Internal(format!(
                "git checkout failed in controller checkout: {}",
                first_line(&checkout.stderr)
            )));
        }

        // Single `-f` removes untracked files and empty dirs while keeping untracked nested repos and ignored caches.
        let clean = wt_git.timed(&["clean", "-fd"], TREE_TIMEOUT);
        if clean.code != 0 {
            return Err(ResetCheckoutError::Internal(format!(
                "git clean failed after checkout moved HEAD from {previous_head} (discarded {} tracked, {} untracked, {discarded_commits} detached commits): {}",
                counts.tracked,
                counts.untracked,
                first_line(&clean.stderr)
            )));
        }
        let kept_nested_repos = counts
            .nested_repos
            .max(count_skipped_repos(&clean.stdout, &clean.stderr));

        Ok(ResetCheckoutOutcome {
            branch,
            previous_head,
            head: target_sha,
            discarded_tracked: counts.tracked,
            discarded_untracked: counts.untracked,
            discarded_commits,
            kept_nested_repos,
            kept_submodules,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn count_porcelain_z_table() {
        let cases: &[(&str, &str, u64, u64, u64)] = &[
            ("empty", "", 0, 0, 0),
            ("modified and untracked", " M a.txt\0?? b.txt\0", 1, 1, 0),
            ("ignored skipped", "!! cache/x\0", 0, 0, 0),
            (
                "untracked nested repo kept",
                "?? nested/\0?? f.txt\0",
                0,
                1,
                1,
            ),
            (
                "index rename skips orig path",
                "R  new.txt\0old.txt\0",
                1,
                0,
                0,
            ),
            (
                "worktree rename skips orig path",
                " R new.txt\0old.txt\0",
                1,
                0,
                0,
            ),
            (
                "index copy skips orig path",
                "C  dup.txt\0src.txt\0",
                1,
                0,
                0,
            ),
            (
                "worktree copy skips orig path",
                " C dup.txt\0src.txt\0",
                1,
                0,
                0,
            ),
            (
                "multibyte path safe",
                " M café/π.txt\0?? 日本語.txt\0",
                1,
                1,
                0,
            ),
            (
                "malformed multibyte leading bytes no panic",
                "éx\0",
                0,
                0,
                0,
            ),
        ];
        for &(name, input, exp_tracked, exp_untracked, exp_nested) in cases {
            let got = count_porcelain_z(input);
            assert_eq!(
                got,
                StatusCounts {
                    tracked: exp_tracked,
                    untracked: exp_untracked,
                    nested_repos: exp_nested,
                },
                "case {name}"
            );
        }
    }
}
