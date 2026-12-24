//! Per-repository in-process locks for worktree mutations and fetches.
//!
//! - `with_repo_worktree_lock` serializes `git worktree add`, `git worktree prune`,
//!   `git worktree remove`, and `reset_controller_checkout`'s detached checkout/clean per
//!   canonical repository path so concurrent calls do not race git's `.git/worktrees/*`
//!   enumeration (`failed to read .git/worktrees/<other>/commondir`) or tower-end removal of
//!   the controller checkout.
//! - `with_repo_fetch_lock` serializes remote default-branch resolution and `git fetch` per
//!   canonical repository path so concurrent fetches do not collide on ref updates.
//!
//! Lock ordering: `with_repo_fetch_lock` ranks before `with_repo_worktree_lock` (never acquire the
//! fetch lock while holding the worktree lock), and neither lock is ever held across a
//! `setup_command`.

use super::real;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

type RepoLockMap = Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>;

static LOCKS: LazyLock<RepoLockMap> = LazyLock::new(|| Mutex::new(HashMap::new()));

static FETCH_LOCKS: LazyLock<RepoLockMap> = LazyLock::new(|| Mutex::new(HashMap::new()));

fn lock_for(table: &LazyLock<RepoLockMap>, repo_main: &Path) -> Arc<Mutex<()>> {
    let key = real(repo_main);
    let mut guard = table.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(guard.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))))
}

/// Runs `f` while holding the per-repository worktree mutex. Hold only around `git worktree add`
/// and its rollback `git worktree remove`, never across setup commands.
pub(super) fn with_repo_worktree_lock<T>(repo_main: &Path, f: impl FnOnce() -> T) -> T {
    let lock = lock_for(&LOCKS, repo_main);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    f()
}

/// Runs `f` while holding the per-repository fetch mutex (keyed by canonical `repo_main`).
/// Hold only around fetch and default-branch resolution so concurrent fetches on the same
/// repository serialize without blocking unrelated repositories or setup commands.
pub(super) fn with_repo_fetch_lock<T>(repo_main: &Path, f: impl FnOnce() -> T) -> T {
    let lock = lock_for(&FETCH_LOCKS, repo_main);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    f()
}

/// Non-blocking variant of `with_repo_fetch_lock`: runs `f` and returns `Some` when the
/// repository's fetch lock is free, or returns `None` immediately when another fetch holds it.
pub(super) fn try_with_repo_fetch_lock<T>(repo_main: &Path, f: impl FnOnce() -> T) -> Option<T> {
    let lock = lock_for(&FETCH_LOCKS, repo_main);
    let _guard = match lock.try_lock() {
        Ok(guard) => guard,
        Err(std::sync::TryLockError::Poisoned(e)) => e.into_inner(),
        Err(std::sync::TryLockError::WouldBlock) => return None,
    };
    Some(f())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::copies::test_support::{FixedClock, Intercept, SandboxRunner, Scratch, fixed_time};
    use crate::copies::{RandomUuid, Repo, start_point};
    use crate::host::env_of;
    use crate::run::{CommandRunner, RunOptions};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::mpsc;
    use std::thread;
    use std::time::Duration;

    #[test]
    fn start_point_serializes_same_repo_via_symlink_without_blocking_other_repos() {
        let repo_a = Scratch::new("fetch-lock-a");
        let repo_b = Scratch::new("fetch-lock-b");
        #[cfg(unix)]
        let symlink_a = {
            let link = repo_a.home.join("repo-a-link");
            std::os::unix::fs::symlink(&repo_a.main_dir, &link).unwrap();
            link
        };
        #[cfg(not(unix))]
        let symlink_a = repo_a.main_dir.clone();

        let (f1_tx, f1_rx) = mpsc::channel();
        let (f2_tx, f2_rx) = mpsc::channel();
        let (go_tx, go_rx) = mpsc::channel();
        let (f1_tx, f2_tx, go_rx) = (
            Mutex::new(Some(f1_tx)),
            Mutex::new(Some(f2_tx)),
            Mutex::new(Some(go_rx)),
        );
        let (active_a, max_active_a, fetches_a) = (
            AtomicUsize::new(0),
            AtomicUsize::new(0),
            AtomicUsize::new(0),
        );
        let blocking_fetch = Intercept::new(|p, a, opts| {
            if p != "git" || !a.contains(&"fetch") {
                return None;
            }
            let idx = fetches_a.fetch_add(1, Ordering::SeqCst);
            let cur = active_a.fetch_add(1, Ordering::SeqCst) + 1;
            max_active_a.fetch_max(cur, Ordering::SeqCst);
            if idx == 0 {
                // Acquiring the worktree lock while holding the fetch lock must not deadlock.
                with_repo_worktree_lock(&repo_a.main_dir, || {});
                if let Some(tx) = f1_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                if let Some(rx) = go_rx.lock().unwrap().take() {
                    let _ = rx.recv();
                }
            } else if let Some(tx) = f2_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            let out = SandboxRunner.run(
                p,
                a,
                RunOptions {
                    cwd: opts.cwd,
                    env: opts.env,
                    env_remove: opts.env_remove,
                    timeout: opts.timeout,
                    stdin_file: opts.stdin_file,
                },
            );
            active_a.fetch_sub(1, Ordering::SeqCst);
            Some(out)
        });

        let a = repo_a.repo("app-a");
        let a_via_link = Repo {
            main: symlink_a,
            label: "app-a".into(),
        };
        let b = repo_b.repo("app-b");
        thread::scope(|scope| {
            let t1 = scope.spawn(|| {
                let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
                start_point(&repo_a.ctx(&blocking_fetch, &env, &clock, &RandomUuid), &a).unwrap()
            });
            f1_rx.recv_timeout(Duration::from_secs(5)).unwrap();

            // Unrelated repository must not block while repo A holds its fetch lock.
            let (env_b, clock_b) = (env_of(&[]), FixedClock(fixed_time()));
            let b_ref = start_point(
                &repo_b.ctx(&SandboxRunner, &env_b, &clock_b, &RandomUuid),
                &b,
            )
            .unwrap();
            assert_eq!(b_ref, "refs/remotes/origin/main");

            // Same repository reached through a symlink must wait until t1 finishes.
            let t2 = scope.spawn(|| {
                let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
                start_point(
                    &repo_a.ctx(&blocking_fetch, &env, &clock, &RandomUuid),
                    &a_via_link,
                )
                .unwrap()
            });
            assert!(
                f2_rx.recv_timeout(Duration::from_millis(80)).is_err(),
                "second fetch on the same repo (via symlink) must wait while first holds the fetch lock"
            );
            go_tx.send(()).unwrap();
            f2_rx.recv_timeout(Duration::from_secs(5)).unwrap();
            assert_eq!(t1.join().unwrap(), "refs/remotes/origin/main");
            assert_eq!(t2.join().unwrap(), "refs/remotes/origin/main");
        });
        assert_eq!(fetches_a.load(Ordering::SeqCst), 2);
        assert_eq!(max_active_a.load(Ordering::SeqCst), 1);
    }
}
