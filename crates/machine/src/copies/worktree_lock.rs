//! Per-repository in-process serialization for `git worktree add` and rollback `git worktree remove`.
//!
//! Git's `worktree add` enumerates `.git/worktrees/*` and reads each entry's `commondir` without
//! locking against concurrent `worktree add` or `worktree remove` calls on the same repository, so
//! parallel calls can fail with `failed to read .git/worktrees/<other>/commondir`.

use super::real;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

static LOCKS: LazyLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn repo_lock(repo_main: &Path) -> Arc<Mutex<()>> {
    let key = real(repo_main);
    let mut guard = LOCKS.lock().unwrap_or_else(|e| e.into_inner());
    Arc::clone(guard.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))))
}

/// Runs `f` while holding the per-repository worktree mutex. Hold only around `git worktree add`
/// and its rollback `git worktree remove`, never across setup commands.
pub(super) fn with_repo_worktree_lock<T>(repo_main: &Path, f: impl FnOnce() -> T) -> T {
    let lock = repo_lock(repo_main);
    let _guard = lock.lock().unwrap_or_else(|e| e.into_inner());
    f()
}
