//! Controller detached-worktree lifecycle helpers for `open_tower`.

use crate::machine::open_tower_claims::OpenError;
use crate::places::store::resolve_place;
use crate::routes::AppState;
use airport_machine::copies::{
    CopyContext, RandomUuid, Repo, ServerCopyOptions, controller_checkout_path,
    is_valid_controller_checkout, make_controller_checkout, remove_controller_checkout_on_abort,
    subfolder_of,
};
use airport_machine::host::{ProcessEnv, SystemClock, user_shell};
use airport_machine::launch::launch_cwd;
use airport_machine::run::SystemRunner;
use airport_protocol::{PlaceRef, Tower};
use std::path::{Path, PathBuf};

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
    tower
        .repo
        .as_ref()
        .map(|r| PathBuf::from(&r.main))
        .unwrap_or_else(|| PathBuf::from(&tower.place_key))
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
            let server_opts = ServerCopyOptions {
                tower_dir: Path::new(&place_key),
                place: place_settings.as_ref(),
            };
            if let Some(existing_path) = existing.as_deref() {
                let p = Path::new(existing_path);
                if is_valid_controller_checkout(ctx, &copy_repo, p)
                    .map_err(|e| OpenError::Internal(e.to_string()))?
                {
                    return Ok(Some((p.to_path_buf(), false)));
                }
                // Path is missing on disk: clear any stale worktree admin entry for it before recreating.
                remove_controller_checkout_on_abort(ctx, &copy_repo, p);
            }
            let candidate = controller_checkout_path(ctx, &copy_repo, &tower_id, &server_opts);
            if is_valid_controller_checkout(ctx, &copy_repo, &candidate)
                .map_err(|e| OpenError::Internal(e.to_string()))?
            {
                return Ok(Some((candidate, false)));
            }
            remove_controller_checkout_on_abort(ctx, &copy_repo, &candidate);
            let made = make_controller_checkout(ctx, &copy_repo, &tower_id, server_opts)
                .map_err(|e| OpenError::Internal(e.to_string()))?;
            Ok(Some((made.path, true)))
        })
    })
    .await
    .map_err(|e| OpenError::Internal(format!("controller checkout task failed: {e}")))?
}

/// Best-effort cleanup of a freshly created controller checkout when its tower was ended
/// while `setup_command` ran.
pub(super) async fn abort_fresh_checkout(state: &AppState, repo: PlaceRef, checkout_path: PathBuf) {
    let Some(user_home) = state.machine.user_home.clone() else {
        return;
    };
    let copy_repo = Repo {
        main: PathBuf::from(&repo.main),
        label: repo.label,
    };
    let _ = tokio::task::spawn_blocking(move || {
        with_copy_ctx(user_home, |ctx| {
            remove_controller_checkout_on_abort(ctx, &copy_repo, &checkout_path);
        });
    })
    .await;
}
