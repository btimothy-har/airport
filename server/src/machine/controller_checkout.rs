//! Controller detached-worktree lifecycle helpers for `open_tower`.

use crate::machine::open_tower_claims::OpenError;
use crate::places::store::resolve_place;
use crate::routes::AppState;
use airport_machine::controller::shell_line;
use airport_machine::copies::{
    ControllerCheckoutState, CopyContext, CopyError, RandomUuid, Repo, ServerCopyOptions,
    WorkingCopy, WorkingCopyKind, check_controller_checkout, controller_checkout_path,
    make_controller_checkout, remove_controller_checkout_on_abort, remove_copy, subfolder_of,
};
use airport_machine::host::{ProcessEnv, SystemClock, user_shell};
use airport_machine::launch::launch_cwd;
use airport_machine::run::{RunOptions, SystemRunner};
use airport_protocol::{PlaceRef, Tower};
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Environment variable naming the controller's detached checkout root when launched in a repo.
pub(super) const CONTROLLER_CHECKOUT_ENV: &str = "AIRPORT_CONTROLLER_CHECKOUT";

/// Inserts `AIRPORT_CONTROLLER_CHECKOUT=<path>` into a `controller_argv` `env ...` command right
/// after `AIRPORT_SPACE=...` (or after `"env"` if not present).
pub(super) fn with_controller_checkout_env(
    mut argv: Vec<String>,
    checkout_path: &Path,
) -> Vec<String> {
    let entry = format!("{CONTROLLER_CHECKOUT_ENV}={}", checkout_path.display());
    let pos = argv
        .iter()
        .position(|a| a.starts_with("AIRPORT_SPACE="))
        .map(|i| i + 1)
        .unwrap_or_else(|| usize::from(argv.first().is_some_and(|a| a == "env")));
    argv.insert(pos, entry);
    argv
}

/// Shell command line for `ownShell` relaunch: changes into `launch_dir` before running `argv`.
pub(super) fn relaunch_shell_line(launch_dir: &Path, argv: &[String]) -> String {
    let dir = shell_line(&[launch_dir.display().to_string()]);
    let cmd = shell_line(argv);
    format!("cd -- {dir} && {cmd}")
}

fn with_copy_ctx<T>(user_home: PathBuf, f: impl FnOnce(&CopyContext<'_>) -> T) -> T {
    let (runner, clock, uuid) = (SystemRunner, SystemClock, RandomUuid);
    let ctx = CopyContext {
        runner: &runner,
        env: &ProcessEnv,
        clock: &clock,
        uuid: &uuid,
        user_home,
        shell: user_shell(&ProcessEnv),
    };
    f(&ctx)
}

/// Computes the directory a tower's controller launches or relaunches in.
///
/// For repository towers with a detached controller checkout, resolves the tower's
/// subfolder within `repo.main` and enters `<checkout>/<subfolder>` when that directory
/// exists, otherwise `<checkout>`. Non-repository towers launch at `tower.place_key`.
pub(super) fn controller_launch_dir(tower: &Tower) -> PathBuf {
    if let (Some(repo), Some(checkout)) = (&tower.repo, tower.controller_checkout_path.as_deref()) {
        let sub = subfolder_of(Path::new(&repo.main), Path::new(&tower.place_key));
        return launch_cwd(
            Path::new(&repo.main),
            Some(Path::new(checkout)),
            sub.as_deref(),
        );
    }
    PathBuf::from(&tower.place_key)
}

/// Ensures a repository tower's detached controller checkout exists on disk.
///
/// Returns:
/// - `Ok(None)` for non-repository towers.
/// - `Ok(Some((path, false)))` when an existing valid linked worktree of `repo.main` was reused
///   (without re-running `setup_command`).
/// - `Ok(Some((path, true)))` when a new detached linked worktree was created in this call.
/// - `Err(OpenError)` when the recorded or candidate path exists as an unrecognized non-worktree
///   entry or when checkout creation fails (failing closed without deleting unrecognized paths).
pub(super) async fn ensure_checkout_on_disk(
    state: &AppState,
    tower: &Tower,
) -> Result<Option<(PathBuf, bool)>, OpenError> {
    let Some(place_ref) = tower.repo.as_ref() else {
        return Ok(None);
    };
    let user_home = state
        .machine
        .user_home
        .clone()
        .ok_or_else(|| OpenError::Internal("cannot locate user home directory".into()))?;
    let place_settings = resolve_place(&state.store, &tower.place_key)?;
    let copy_repo = Repo {
        main: PathBuf::from(&place_ref.main),
        label: place_ref.label.clone(),
    };
    let tower_id = tower.id.clone();
    let place_key = tower.place_key.clone();
    let existing = tower.controller_checkout_path.clone();

    tokio::task::spawn_blocking(move || {
        with_copy_ctx(user_home, |ctx| {
            let fail = |e: CopyError| {
                OpenError::WorktreeFailed(format!(
                    "could not make the controller's checkout: {e}; fix it and open the tower again"
                ))
            };
            let server_opts = ServerCopyOptions {
                tower_dir: Path::new(&place_key),
                place: place_settings.as_ref(),
            };
            let candidate =
                controller_checkout_path(ctx, &copy_repo, &tower_id, &server_opts).map_err(fail)?;
            if let Some(existing_path) = existing.as_deref() {
                let p = Path::new(existing_path);
                match check_controller_checkout(ctx, &copy_repo, p).map_err(fail)? {
                    ControllerCheckoutState::Complete => {
                        return Ok(Some((p.to_path_buf(), false)));
                    }
                    ControllerCheckoutState::Missing | ControllerCheckoutState::Incomplete => {}
                }
            }
            match check_controller_checkout(ctx, &copy_repo, &candidate).map_err(fail)? {
                ControllerCheckoutState::Complete => Ok(Some((candidate, false))),
                ControllerCheckoutState::Missing | ControllerCheckoutState::Incomplete => {
                    let made = make_controller_checkout(ctx, &copy_repo, &tower_id, server_opts)
                        .map_err(fail)?;
                    Ok(Some((made.path, true)))
                }
            }
        })
    })
    .await
    .map_err(|e| OpenError::Internal(format!("controller checkout task failed: {e}")))?
}

/// Best-effort cleanup of a freshly created controller checkout when its tower was ended
/// while `setup_command` ran.
pub(super) async fn abort_fresh_checkout(state: &AppState, tower: &Tower) {
    let Some(repo) = tower.repo.as_ref() else {
        return;
    };
    let Some(user_home) = state.machine.user_home.clone() else {
        return;
    };
    let place_settings = resolve_place(&state.store, &tower.place_key).ok().flatten();
    let copy_repo = Repo {
        main: PathBuf::from(&repo.main),
        label: repo.label.clone(),
    };
    let tower_id = tower.id.clone();
    let place_key = tower.place_key.clone();
    let _ = tokio::task::spawn_blocking(move || {
        with_copy_ctx(user_home, |ctx| {
            let server_opts = ServerCopyOptions {
                tower_dir: Path::new(&place_key),
                place: place_settings.as_ref(),
            };
            match remove_controller_checkout_on_abort(ctx, &copy_repo, &tower_id, server_opts) {
                Ok(leftover) if !leftover.is_empty() => {
                    eprintln!(
                        "airport-server controller checkout abort cleanup warning (tower {tower_id}): {leftover}"
                    );
                }
                Err(err) => {
                    eprintln!(
                        "airport-server controller checkout abort cleanup failed (tower {tower_id}): {err}"
                    );
                }
                Ok(_) => {}
            }
        });
    })
    .await;
}

/// Removes an ended repository tower's controller checkout after saving any uncommitted changes as
/// a binary `.patch` file under `$HOME/.airport/wt/<label>/`.
pub(crate) async fn remove_checkout_on_end(
    state: &AppState,
    tower_id: &str,
    repo: PlaceRef,
    checkout_path: String,
) {
    let Some(user_home) = state.machine.user_home.clone() else {
        return;
    };
    let _tower_guard = state.machine.tower_lock(tower_id).lock_owned().await;
    let copy_repo = Repo {
        main: PathBuf::from(&repo.main),
        label: repo.label,
    };
    let tower_id = tower_id.to_string();
    let _ = tokio::task::spawn_blocking(move || {
        with_copy_ctx(user_home, |ctx| {
            let checkout = PathBuf::from(&checkout_path);
            let is_sparse = checkout.is_dir()
                && ctx
                    .runner
                    .run(
                        "git",
                        &["config", "--bool", "--get", "core.sparseCheckout"],
                        RunOptions {
                            cwd: Some(&checkout),
                            timeout: Some(Duration::from_secs(30)),
                            ..RunOptions::default()
                        },
                    )
                    .stdout
                    .trim()
                    == "true";
            let copy = WorkingCopy {
                kind: if is_sparse {
                    WorkingCopyKind::Partial
                } else {
                    WorkingCopyKind::Full
                },
                path: checkout,
                branch: format!("controller-{tower_id}"),
                base: String::new(),
                subfolder: None,
            };
            let removed = remove_copy(ctx, &copy_repo, &copy);
            if removed.kept {
                eprintln!(
                    "airport-server end_tower checkout cleanup (tower {tower_id}): {}",
                    removed.line
                );
            }
        });
    })
    .await;
}
