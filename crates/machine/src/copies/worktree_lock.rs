//! Per-repository in-process serialization for `git worktree add` and rollback `git worktree remove`.
//!
//! Git's `worktree add` enumerates `.git/worktrees/*` and reads each entry's `commondir` without
//! locking against concurrent `worktree add` or `worktree remove` calls on the same repository, so
//! parallel calls can fail with `failed to read .git/worktrees/<other>/commondir`.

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
pub fn with_repo_fetch_lock<T>(repo_main: &Path, f: impl FnOnce() -> T) -> T {
    let lock = lock_for(&FETCH_LOCKS, repo_main);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    f()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(tag: &str) -> Self {
            let ns = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir()
                .join(format!("airport-wt-lock-{tag}-{}-{ns}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            Self(fs::canonicalize(&dir).unwrap())
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn fetch_lock_serializes_same_repo_without_blocking_other_repos_or_worktree_lock() {
        let tmp = TempDir::new("fetch");
        let repo_a = tmp.0.join("repo-a");
        let repo_b = tmp.0.join("repo-b");
        fs::create_dir_all(&repo_a).unwrap();
        fs::create_dir_all(&repo_b).unwrap();
        let repo_a_link = tmp.0.join("repo-a-link");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&repo_a, &repo_a_link).unwrap();
        #[cfg(not(unix))]
        let repo_a_link = repo_a.clone();

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let a_clone = repo_a.clone();
        let holder = thread::spawn(move || {
            with_repo_fetch_lock(&a_clone, || {
                // Acquiring worktree lock while holding fetch lock on the same repo must not deadlock.
                with_repo_worktree_lock(&a_clone, || {});
                entered_tx.send(()).unwrap();
                release_rx.recv().unwrap();
            });
        });
        entered_rx.recv_timeout(Duration::from_secs(5)).unwrap();

        // Unrelated repo must not block.
        let (b_tx, b_rx) = mpsc::channel();
        let b_clone = repo_b.clone();
        let other = thread::spawn(move || {
            with_repo_fetch_lock(&b_clone, || {
                b_tx.send(()).unwrap();
            });
        });
        b_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        other.join().unwrap();

        // Same repo via symlink must block until holder releases.
        let (same_tx, same_rx) = mpsc::channel();
        let a_link_clone = repo_a_link.clone();
        let waiter = thread::spawn(move || {
            with_repo_fetch_lock(&a_link_clone, || {
                same_tx.send(()).unwrap();
            });
        });
        assert!(
            same_rx.recv_timeout(Duration::from_millis(80)).is_err(),
            "second fetch on the same repo should wait while the first holds the fetch lock"
        );
        release_tx.send(()).unwrap();
        same_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        holder.join().unwrap();
        waiter.join().unwrap();
    }
}
