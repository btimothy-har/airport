//! Controller detached-worktree lifecycle helpers for `open_tower`.

use crate::machine::open_tower_claims::OpenError;
use crate::places::store::resolve_place;
use crate::routes::AppState;
use airport_machine::controller::shell_line;
use airport_machine::copies::{
    ControllerCheckoutState, CopyContext, CopyError, RandomUuid, RemoveResult, Repo,
    ServerCopyOptions, WorkingCopy, WorkingCopyKind, check_controller_checkout, checkout_kind,
    controller_checkout_path, make_controller_checkout, remove_copy, subfolder_of,
};
use airport_machine::host::{ProcessEnv, SystemClock, user_shell};
use airport_machine::launch::launch_cwd;
use airport_machine::run::SystemRunner;
use airport_protocol::{PlaceRef, Tower};
use std::path::{Path, PathBuf};

/// Environment variable naming the controller's detached checkout root when launched in a repo.
pub(super) const CONTROLLER_CHECKOUT_ENV: &str = "AIRPORT_CONTROLLER_CHECKOUT";

/// Adds the checkout root to the `env` command built by `controller_argv`.
pub(super) fn with_controller_checkout_env(
    mut argv: Vec<String>,
    checkout_path: &Path,
) -> Vec<String> {
    let pos = argv
        .iter()
        .position(|a| a.starts_with("AIRPORT_SPACE="))
        .expect("controller argv has a space");
    argv.insert(
        pos + 1,
        format!("{CONTROLLER_CHECKOUT_ENV}={}", checkout_path.display()),
    );
    argv
}

/// Shell command line for `ownShell` relaunch: changes into `launch_dir` before running `argv`.
pub(super) fn relaunch_shell_line(launch_dir: &Path, argv: &[String]) -> String {
    let dir = shell_line(&[launch_dir.display().to_string()]);
    let cmd = shell_line(argv);
    format!("cd -- {dir} && {cmd}")
}

pub(super) fn with_copy_ctx<T>(user_home: PathBuf, f: impl FnOnce(&CopyContext<'_>) -> T) -> T {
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

/// Returns the ready checkout and whether this call created it. Refuses unrecognized paths.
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
            if let Some(p) = existing.as_deref().map(Path::new)
                && check_controller_checkout(ctx, &copy_repo, p).map_err(fail)?
                    == ControllerCheckoutState::Complete
            {
                return Ok(Some((p.to_path_buf(), false)));
            }
            let candidate =
                controller_checkout_path(ctx, &copy_repo, &tower_id, &server_opts).map_err(fail)?;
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

/// Saves any edits before removing a completed checkout, even if its pending launch was canceled.
pub(crate) async fn remove_checkout(
    state: &AppState,
    tower_id: &str,
    repo: PlaceRef,
    path: PathBuf,
) -> RemoveResult {
    let stays = |why: String| RemoveResult {
        line: format!("Its working copy stays at {}: {why}", path.display()),
        kept: true,
        patch_path: None,
    };
    let Some(user_home) = state.machine.user_home.clone() else {
        return stays("cannot locate user home directory".into());
    };
    let _tower = state.machine.tower_lock(tower_id).lock_owned().await;
    let tower_id = tower_id.to_string();
    let repo = Repo {
        main: repo.main.into(),
        label: repo.label,
    };
    let path_for_task = path.clone();
    match tokio::task::spawn_blocking(move || {
        with_copy_ctx(user_home, |ctx| {
            let kind = if path_for_task.is_dir() {
                match checkout_kind(ctx, &path_for_task) {
                    Ok(kind) => kind,
                    Err(err) => {
                        return RemoveResult {
                            line: format!(
                                "Its working copy stays at {}: {err}",
                                path_for_task.display()
                            ),
                            kept: true,
                            patch_path: None,
                        };
                    }
                }
            } else {
                WorkingCopyKind::Full
            };
            let copy = WorkingCopy {
                kind,
                path: path_for_task,
                branch: format!("controller-{tower_id}"),
                base: String::new(),
                subfolder: None,
            };
            remove_copy(ctx, &repo, &copy)
        })
    })
    .await
    {
        Ok(result) => result,
        Err(err) => stays(format!("checkout cleanup task failed: {err}")),
    }
}
