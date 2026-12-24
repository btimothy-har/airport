//! Detached linked worktrees for repository controllers.

use super::partial::{
    CheckoutRole, DetachedWorktreeParams, ServerCopyOptions, ensure_worktree_root_dir,
    populate_detached_worktree, resolve_checkout_config, rollback, worktree_root_dir,
};
use super::remove::is_linked_worktree;
use super::{
    CopyContext, CopyError, Git, Repo, TREE_TIMEOUT, controller_start_point, first_line,
    io_error_code, real,
};
use crate::text::prompt_line;
use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

static IN_FLIGHT_CONTROLLERS: LazyLock<Mutex<HashSet<PathBuf>>> = LazyLock::new(Mutex::default);

struct InFlightGuard(PathBuf);

impl InFlightGuard {
    fn try_acquire(path: &Path) -> Option<Self> {
        let mut set = IN_FLIGHT_CONTROLLERS
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let owned = path.to_path_buf();
        set.insert(owned.clone()).then(|| Self(owned))
    }
}

impl Drop for InFlightGuard {
    fn drop(&mut self) {
        IN_FLIGHT_CONTROLLERS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.0);
    }
}

const READY_MARKER: &str = "airport-controller-ready";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControllerCheckout {
    pub path: PathBuf,
    pub subfolder: Option<String>,
    pub base: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ControllerCheckoutState {
    Missing,
    Complete,
    Incomplete,
}

fn validate_tower_id(tower_id: &str) -> Result<(), CopyError> {
    if tower_id.is_empty()
        || !tower_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(CopyError::new(format!(
            "invalid tower id for controller checkout: {}",
            prompt_line(tower_id)
        )));
    }
    Ok(())
}

/// Returns the expected directory path for a tower's controller checkout:
/// `<worktree_folder or $HOME/.airport/wt/<sanitized-label>>/controller-<tower_id>`.
pub fn controller_checkout_path(
    ctx: &CopyContext<'_>,
    place: &Repo,
    tower_id: &str,
    server: &ServerCopyOptions<'_>,
) -> Result<PathBuf, CopyError> {
    validate_tower_id(tower_id)?;
    let dir = worktree_root_dir(ctx, place, *server);
    Ok(real(&dir).join(format!("controller-{tower_id}")))
}

fn worktree_git_dir(ctx: &CopyContext<'_>, folder: &Path) -> Result<PathBuf, CopyError> {
    let out = Git { ctx, dir: folder }.timed(&["rev-parse", "--git-dir"], TREE_TIMEOUT);
    if out.code != 0 {
        return Err(CopyError::new(format!(
            "git rev-parse --git-dir failed in {}: {}",
            folder.display(),
            first_line(&out.stderr)
        )));
    }
    let raw = out.stdout.trim();
    if raw.is_empty() {
        return Err(CopyError::new(format!(
            "git rev-parse --git-dir returned empty output in {}",
            folder.display()
        )));
    }
    let git_dir = PathBuf::from(raw);
    Ok(if git_dir.is_absolute() {
        git_dir
    } else {
        folder.join(git_dir)
    })
}

/// Inspects `path` as a controller checkout of `place.main`.
///
/// - `Ok(Missing)` when `path` does not exist on disk.
/// - `Ok(Complete)` when `path` is a real linked worktree of `place.main` and carries the ready
///   marker inside its private git dir.
/// - `Ok(Incomplete)` when `path` is a real linked worktree of `place.main` without the ready
///   marker.
/// - `Err(CopyError)` when `path` is a symlink, cannot be inspected, or is not a linked worktree
///   of `place.main`.
pub fn check_controller_checkout(
    ctx: &CopyContext<'_>,
    place: &Repo,
    path: &Path,
) -> Result<ControllerCheckoutState, CopyError> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(CopyError::new(format!(
                "{} is a symlink, not a valid linked worktree of {}",
                path.display(),
                place.main.display()
            )));
        }
        Ok(meta) if meta.file_type().is_dir() => {
            let mut entries = fs::read_dir(path).map_err(|err| {
                CopyError::new(format!(
                    "cannot inspect controller checkout path {}: {err}",
                    path.display()
                ))
            })?;
            if entries.next().is_none() {
                return Ok(ControllerCheckoutState::Missing);
            }
        }
        Ok(_) => {}
        Err(err) if err.kind() == ErrorKind::NotFound => {
            return Ok(ControllerCheckoutState::Missing);
        }
        Err(err) => {
            return Err(CopyError::new(format!(
                "cannot inspect controller checkout path {}: {err}",
                path.display()
            )));
        }
    }
    let linked = is_linked_worktree(ctx, place, path).map_err(CopyError::new)?;
    if !linked {
        return Err(CopyError::new(format!(
            "{} exists on disk and is not a valid linked worktree of {}",
            path.display(),
            place.main.display()
        )));
    }
    let git_dir = worktree_git_dir(ctx, path)?;
    let marker = git_dir.join(READY_MARKER);
    match fs::symlink_metadata(&marker) {
        Ok(meta) if meta.file_type().is_file() => Ok(ControllerCheckoutState::Complete),
        Ok(_) => Ok(ControllerCheckoutState::Incomplete),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(ControllerCheckoutState::Incomplete),
        Err(err) => Err(CopyError::new(format!(
            "cannot inspect controller checkout ready marker {}: {err}",
            marker.display()
        ))),
    }
}

/// Creates a detached linked worktree for a repository controller at
/// `<root>/controller-<tower_id>`, applying sparse checkout and `setup_command` when configured,
/// writing the completion marker, and rolling back on failure.
pub fn make_controller_checkout(
    ctx: &CopyContext<'_>,
    place: &Repo,
    tower_id: &str,
    server: ServerCopyOptions<'_>,
) -> Result<ControllerCheckout, CopyError> {
    make_controller_checkout_with_setup_timeout(ctx, place, tower_id, server, TREE_TIMEOUT)
}

pub(super) fn make_controller_checkout_with_setup_timeout(
    ctx: &CopyContext<'_>,
    place: &Repo,
    tower_id: &str,
    server: ServerCopyOptions<'_>,
    setup_timeout: Duration,
) -> Result<ControllerCheckout, CopyError> {
    validate_tower_id(tower_id)?;
    let cfg = resolve_checkout_config(ctx, place, server)?;
    let base = controller_start_point(ctx, place)?;
    let real_dir = ensure_worktree_root_dir(ctx, place, server)?;
    let folder = real_dir.join(format!("controller-{tower_id}"));
    let Some(_in_flight) = InFlightGuard::try_acquire(&folder) else {
        return Err(CopyError::new(format!(
            "controller checkout path {} already exists",
            folder.display()
        )));
    };
    match check_controller_checkout(ctx, place, &folder)? {
        ControllerCheckoutState::Complete => {
            return Err(CopyError::new(format!(
                "controller checkout path {} already exists",
                folder.display()
            )));
        }
        ControllerCheckoutState::Incomplete => {
            let leftover = rollback(ctx, place, &folder, true);
            if !leftover.is_empty() {
                return Err(CopyError::new(format!(
                    "could not clean incomplete controller checkout {}{leftover}",
                    folder.display()
                )));
            }
        }
        ControllerCheckoutState::Missing => {
            if let Err(err) = fs::remove_dir(&folder)
                && err.kind() != ErrorKind::NotFound
            {
                return Err(CopyError::new(format!(
                    "cannot remove empty controller checkout folder {}: {}",
                    folder.display(),
                    io_error_code(&err)
                )));
            }
        }
    }
    if let Err(err) = fs::create_dir(&folder) {
        if err.kind() == ErrorKind::AlreadyExists {
            return Err(CopyError::new(format!(
                "controller checkout path {} already exists",
                folder.display()
            )));
        }
        return Err(CopyError::new(format!(
            "cannot create controller checkout folder {}: {}",
            folder.display(),
            io_error_code(&err)
        )));
    }
    let outcome = populate_detached_worktree(
        ctx,
        place,
        &DetachedWorktreeParams {
            folder: &folder,
            base: &base,
            cfg: &cfg,
            server,
            role: CheckoutRole::Controller { tower_id },
            setup_timeout,
        },
    )?;
    let mark = worktree_git_dir(ctx, &folder).and_then(|git_dir| {
        fs::write(git_dir.join(READY_MARKER), b"ready\n").map_err(|err| {
            CopyError::new(format!(
                "cannot write controller checkout ready marker in {}: {}",
                git_dir.display(),
                io_error_code(&err)
            ))
        })
    });
    if let Err(err) = mark {
        let leftover = rollback(ctx, place, &folder, true);
        return Err(CopyError::new(format!("{}{leftover}", err.message)));
    }
    Ok(ControllerCheckout {
        path: folder,
        subfolder: outcome.subfolder,
        base,
    })
}

#[cfg(test)]
#[path = "controller_tests.rs"]
mod tests;
