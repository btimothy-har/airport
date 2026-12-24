use super::CopyError;
use super::worktree_lock::with_repo_worktree_lock;
use super::{
    CopyContext, Git, Repo, TREE_TIMEOUT, WorkingCopy, WorkingCopyKind, claim_folder, first_line,
    folder_name, io_error_code, make_full_copy, mkdir_0700, real, stamp_of, start_point,
    subfolder_of,
};
use crate::run::{CommandOutput, RunOptions};
use crate::text::prompt_line;
pub use airport_protocol::PlaceSettings;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Debug, Clone, Copy)]
pub struct ServerCopyOptions<'a> {
    pub tower_dir: &'a Path,
    pub place: Option<&'a PlaceSettings>,
}

fn output_line(done: &CommandOutput) -> String {
    let src = if !done.stdout.trim().is_empty() {
        &done.stdout
    } else {
        &done.stderr
    };
    first_line(src)
}

pub(super) fn checked(git: &Git<'_>, args: &[&str], label: &str) -> Result<CommandOutput, String> {
    let out = git.timed(args, TREE_TIMEOUT);
    if out.code == 0 {
        Ok(out)
    } else {
        Err(format!(
            "{label} failed: {}",
            prompt_line(&first_line(&out.stderr))
        ))
    }
}

pub fn checkout_kind(
    ctx: &CopyContext<'_>,
    tower_dir: &Path,
) -> Result<WorkingCopyKind, CopyError> {
    let res = Git {
        ctx,
        dir: tower_dir,
    }
    .run(&["config", "--bool", "--get", "core.sparseCheckout"]);
    if res.code == 0 && res.stdout.trim() == "true" {
        return Ok(WorkingCopyKind::Partial);
    }
    if res.code == 1 || (res.code == 0 && res.stdout.trim() == "false") {
        return Ok(WorkingCopyKind::Full);
    }
    let raw = if !res.stderr.is_empty() {
        &res.stderr
    } else {
        &res.stdout
    };
    Err(CopyError::new(format!(
        "git cannot read core.sparseCheckout in {}: {}",
        tower_dir.display(),
        prompt_line(&first_line(raw))
    )))
}

pub(super) fn rollback(ctx: &CopyContext<'_>, place: &Repo, folder: &Path, added: bool) -> String {
    let mut left = Vec::new();
    let folder_s = folder.to_string_lossy();
    if added {
        let _ = (Git { ctx, dir: folder }).timed(&["fsmonitor--daemon", "stop"], TREE_TIMEOUT);
        let main = Git {
            ctx,
            dir: &place.main,
        };
        if with_repo_worktree_lock(&place.main, || {
            main.timed(&["worktree", "remove", "--force", &folder_s], TREE_TIMEOUT)
        })
        .code
            != 0
        {
            left.push("worktree registration".to_string());
        }
    }
    let _ = fs::remove_dir_all(folder);
    if folder.exists() {
        left.push(format!("folder {}", folder.display()));
    }
    if left.is_empty() {
        String::new()
    } else {
        format!(" (clean-up left {})", left.join(" and "))
    }
}

/// Resolved sparse-checkout settings for a working copy or controller checkout.
pub(super) struct CheckoutConfig {
    pub(super) kind: WorkingCopyKind,
    pub(super) rel: Option<String>,
    pub(super) sparse_paths: Vec<String>,
}

pub(super) fn resolve_checkout_config(
    ctx: &CopyContext<'_>,
    place: &Repo,
    server: ServerCopyOptions<'_>,
) -> Result<CheckoutConfig, CopyError> {
    let rel = subfolder_of(&place.main, server.tower_dir);
    let kind = checkout_kind(ctx, server.tower_dir)?;
    let mut seen = HashSet::new();
    let extra = server
        .place
        .map(|s| s.extra_paths.as_slice())
        .unwrap_or(&[]);
    let sparse_paths: Vec<String> = rel
        .iter()
        .chain(extra.iter())
        .filter(|p| seen.insert((*p).clone()))
        .cloned()
        .collect();
    if kind == WorkingCopyKind::Partial && sparse_paths.is_empty() {
        return Err(CopyError::new(
            "this repository has a sparse checkout: open the tower in a subfolder, or set --extra-path for this place",
        ));
    }
    if kind == WorkingCopyKind::Partial {
        let cfg = Git {
            ctx,
            dir: server.tower_dir,
        }
        .run(&[
            "config",
            "--local",
            "--bool",
            "--get",
            "extensions.worktreeConfig",
        ]);
        if cfg.code == 1 || (cfg.code == 0 && cfg.stdout.trim() == "false") {
            return Err(CopyError::new(format!(
                "this repository's sparse checkout does not have extensions.worktreeConfig enabled; run `git -C \"{}\" config extensions.worktreeConfig true` once so partial copies do not modify shared git config",
                place.main.display()
            )));
        }
        if cfg.code != 0 || cfg.stdout.trim() != "true" {
            let raw = if !cfg.stderr.is_empty() {
                &cfg.stderr
            } else {
                &cfg.stdout
            };
            return Err(CopyError::new(format!(
                "git cannot read extensions.worktreeConfig in {}: {}",
                server.tower_dir.display(),
                prompt_line(&first_line(raw))
            )));
        }
    }
    Ok(CheckoutConfig {
        kind,
        rel,
        sparse_paths,
    })
}

pub(super) fn worktree_root_dir(
    ctx: &CopyContext<'_>,
    place: &Repo,
    server: ServerCopyOptions<'_>,
) -> PathBuf {
    server
        .place
        .and_then(|p| p.worktree_folder.as_deref())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            ctx.user_home
                .join(".airport/wt")
                .join(folder_name(&place.label))
        })
}

pub(super) fn ensure_worktree_root_dir(
    ctx: &CopyContext<'_>,
    place: &Repo,
    server: ServerCopyOptions<'_>,
) -> Result<PathBuf, CopyError> {
    let wt_opt = server.place.and_then(|p| p.worktree_folder.as_deref());
    let dir = worktree_root_dir(ctx, place, server);
    if let Err(e) = mkdir_0700(&dir) {
        let code = io_error_code(&e);
        let msg = if wt_opt.is_some() {
            format!(
                "cannot use worktree_folder {} from place settings: {code}",
                dir.display()
            )
        } else {
            format!(
                "cannot create working copy folder {}: {code}",
                dir.display()
            )
        };
        return Err(CopyError::new(msg));
    }
    Ok(real(&dir))
}

pub(super) enum CheckoutRole<'a> {
    Flight { flight: &'a str, branch: &'a str },
    Controller { tower_id: &'a str },
}

pub(super) struct DetachedWorktreeParams<'a> {
    pub(super) folder: &'a Path,
    pub(super) base: &'a str,
    pub(super) cfg: &'a CheckoutConfig,
    pub(super) server: ServerCopyOptions<'a>,
    pub(super) role: CheckoutRole<'a>,
    pub(super) setup_timeout: Duration,
}

fn has_prunable_registration(list_stdout: &str, target: &Path) -> bool {
    let target_real = real(target);
    for stanza in list_stdout.split("\n\n") {
        let mut wt_path = None;
        let mut prunable = false;
        for line in stanza.lines() {
            if let Some(p) = line.strip_prefix("worktree ") {
                wt_path = Some(Path::new(p));
            } else if line == "prunable" || line.starts_with("prunable ") {
                prunable = true;
            }
        }
        if prunable && wt_path.is_some_and(|p| real(p) == target_real) {
            return true;
        }
    }
    false
}

pub(super) struct DetachedWorktreeOutcome {
    pub(super) subfolder: Option<String>,
}

/// Creates a detached linked worktree at `params.folder`, applies sparse checkout when configured,
/// checks out `HEAD`, and runs `setup_command` (if configured), rolling back on any failure.
pub(super) fn populate_detached_worktree(
    ctx: &CopyContext<'_>,
    place: &Repo,
    params: &DetachedWorktreeParams<'_>,
) -> Result<DetachedWorktreeOutcome, CopyError> {
    let folder = params.folder;
    let folder_s = folder.to_string_lossy().into_owned();
    let wt_opt = params
        .server
        .place
        .and_then(|p| p.worktree_folder.as_deref());
    let fail = |msg: String, added: bool| {
        CopyError::new(format!("{msg}{}", rollback(ctx, place, folder, added)))
    };

    let main_git = Git {
        ctx,
        dir: &place.main,
    };
    let inside = Git { ctx, dir: folder };
    let added = with_repo_worktree_lock(&place.main, || {
        if matches!(params.role, CheckoutRole::Controller { .. }) {
            let listed = main_git.timed(&["worktree", "list", "--porcelain"], TREE_TIMEOUT);
            if listed.code == 0 && has_prunable_registration(&listed.stdout, folder) {
                let _ = main_git.timed(&["worktree", "prune", "--expire=now"], TREE_TIMEOUT);
            }
        }
        main_git.timed(
            &[
                "worktree",
                "add",
                "--detach",
                "--no-checkout",
                &folder_s,
                params.base,
            ],
            TREE_TIMEOUT,
        )
    });
    if added.code != 0 {
        let hint = if wt_opt.is_some() {
            String::new()
        } else {
            format!(
                "; if this repository restricts where worktrees live, ask the user to run `airport place set \"{}\" --worktree-folder <dir>` in a terminal of their own",
                params.server.tower_dir.display()
            )
        };
        return Err(fail(
            format!(
                "git worktree add {} failed: {}{hint}",
                folder.display(),
                prompt_line(&first_line(&added.stderr))
            ),
            false,
        ));
    }
    if params.cfg.kind == WorkingCopyKind::Partial {
        let mut args = vec!["sparse-checkout", "set", "--cone", "--"];
        args.extend(params.cfg.sparse_paths.iter().map(String::as_str));
        checked(&inside, &args, "git sparse-checkout set").map_err(|m| fail(m, true))?;
    }
    checked(&inside, &["checkout", "HEAD"], "git checkout HEAD").map_err(|m| fail(m, true))?;
    let has_sub = params
        .cfg
        .rel
        .as_ref()
        .is_some_and(|r| folder.join(r).is_dir());
    if params.cfg.kind == WorkingCopyKind::Partial
        && let Some(r) = params.cfg.rel.as_deref()
        && !has_sub
    {
        return Err(fail(
            format!("folder {r} does not exist on {}", params.base),
            true,
        ));
    }
    if let Some(setup) = params.server.place.and_then(|p| p.setup_command.as_deref()) {
        let work_dir = params
            .cfg
            .rel
            .as_deref()
            .filter(|_| has_sub)
            .map(|r| folder.join(r))
            .unwrap_or_else(|| folder.to_path_buf());
        let mut env = vec![
            ("AIRPORT_COPY", folder_s),
            ("AIRPORT_WORK_DIR", work_dir.to_string_lossy().into_owned()),
            (
                "AIRPORT_SUBFOLDER",
                params.cfg.rel.clone().unwrap_or_default(),
            ),
            (
                "AIRPORT_PLACE",
                params.server.tower_dir.to_string_lossy().into_owned(),
            ),
        ];
        let env_remove: &[&str] = match params.role {
            CheckoutRole::Flight { flight, branch } => {
                env.push(("AIRPORT_FLIGHT", flight.to_string()));
                env.push(("AIRPORT_BRANCH", branch.to_string()));
                &[]
            }
            CheckoutRole::Controller { tower_id } => {
                env.push(("AIRPORT_ROLE", "controller".into()));
                env.push(("AIRPORT_TOWER", tower_id.to_string()));
                &["AIRPORT_FLIGHT", "AIRPORT_BRANCH"]
            }
        };
        let done = ctx.runner.run(
            &ctx.shell,
            &["-c", setup],
            RunOptions {
                cwd: Some(folder),
                env: &env,
                env_remove,
                timeout: Some(params.setup_timeout),
                stdin_file: None,
            },
        );
        if done.code != 0 {
            let detail: String = prompt_line(&output_line(&done)).chars().take(200).collect();
            let suffix = if detail.is_empty() {
                String::new()
            } else {
                format!(": {detail}")
            };
            return Err(fail(
                format!("the setup command failed (exit {}){suffix}", done.code),
                true,
            ));
        }
    }
    Ok(DetachedWorktreeOutcome {
        subfolder: has_sub.then(|| params.cfg.rel.clone()).flatten(),
    })
}

/// Makes a server-mode Git working copy: delegates ordinary full copies with no place settings
/// to `make_full_copy`, and builds configured full copies or sparse partial copies with late,
/// hook-free branch creation and full rollback on failure (never deleting any branch).
pub fn make_copy(
    ctx: &CopyContext<'_>,
    place: &Repo,
    flight: &str,
    server: ServerCopyOptions<'_>,
) -> Result<WorkingCopy, CopyError> {
    make_copy_with_setup_timeout(ctx, place, flight, server, TREE_TIMEOUT)
}
pub(super) fn make_copy_with_setup_timeout(
    ctx: &CopyContext<'_>,
    place: &Repo,
    flight: &str,
    server: ServerCopyOptions<'_>,
    setup_timeout: Duration,
) -> Result<WorkingCopy, CopyError> {
    let cfg = resolve_checkout_config(ctx, place, server)?;
    if cfg.kind == WorkingCopyKind::Full && server.place.is_none() {
        return make_full_copy(ctx, place, server.tower_dir);
    }
    let base = start_point(ctx, place)?;
    let patch_dir = ctx
        .user_home
        .join(".airport/wt")
        .join(folder_name(&place.label));
    let wt_opt = server.place.and_then(|p| p.worktree_folder.as_deref());
    let real_dir = ensure_worktree_root_dir(ctx, place, server)?;
    let ts = stamp_of(ctx.clock.now_system());
    let (folder, branch) = claim_folder(
        ctx,
        place,
        &real_dir,
        &patch_dir,
        &ts,
        wt_opt.map(Path::new),
    )?;
    let outcome = populate_detached_worktree(
        ctx,
        place,
        &DetachedWorktreeParams {
            folder: &folder,
            base: &base,
            cfg: &cfg,
            server,
            role: CheckoutRole::Flight {
                flight,
                branch: &branch,
            },
            setup_timeout,
        },
    )?;
    let fail =
        |msg: String| CopyError::new(format!("{msg}{}", rollback(ctx, place, &folder, true)));
    let inside = Git { ctx, dir: &folder };
    // Create the branch last, atomically (create-only) and without running checkout hooks.
    let head = checked(&inside, &["rev-parse", "HEAD"], "git rev-parse HEAD").map_err(fail)?;
    let ref_name = format!("refs/heads/{branch}");
    checked(
        &inside,
        &["symbolic-ref", "HEAD", &ref_name],
        "git symbolic-ref HEAD",
    )
    .map_err(fail)?;
    checked(
        &inside,
        &["update-ref", &ref_name, head.stdout.trim(), ""],
        &format!("git update-ref {branch}"),
    )
    .map_err(fail)?;
    Ok(WorkingCopy {
        kind: cfg.kind,
        path: folder,
        branch,
        base,
        subfolder: outcome.subfolder,
    })
}
