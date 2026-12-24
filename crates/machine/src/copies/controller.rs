//! Detached linked worktrees for repository controllers.

use super::partial::{
    DetachedWorktreeParams, ServerCopyOptions, ensure_worktree_root_dir,
    populate_detached_worktree, resolve_checkout_config, rollback, worktree_root_dir,
};
use super::worktree_lock::with_repo_fetch_lock;
use super::{CopyContext, CopyError, Git, Repo, TREE_TIMEOUT, first_line, real, start_point};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControllerCheckout {
    pub path: PathBuf,
    pub subfolder: Option<String>,
    pub base: String,
}

/// Returns the expected directory path for a tower's controller checkout:
/// `<worktree_folder or $HOME/.airport/wt/<sanitized-label>>/controller-<tower_id>`.
pub fn controller_checkout_path(
    ctx: &CopyContext<'_>,
    place: &Repo,
    tower_id: &str,
    server: &ServerCopyOptions<'_>,
) -> PathBuf {
    let dir = worktree_root_dir(ctx, place, *server);
    real(&dir).join(format!("controller-{tower_id}"))
}

/// Checks whether `path` is an existing linked worktree of `place.main`.
///
/// Returns `Ok(true)` if `path` exists on disk as a linked worktree registered under `place.main`
/// (`.git` is a regular file and canonical `path` appears as a non-main worktree in
/// `git -C <place.main> worktree list --porcelain`), `Ok(false)` if `path` does not exist on disk,
/// and `Err(CopyError)` if `path` exists on disk but is not a valid linked worktree of `place.main`.
pub fn is_valid_controller_checkout(
    ctx: &CopyContext<'_>,
    place: &Repo,
    path: &Path,
) -> Result<bool, CopyError> {
    match fs::symlink_metadata(path) {
        Ok(_) => {}
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(false),
        Err(err) => {
            return Err(CopyError::new(format!(
                "cannot inspect controller checkout path {}: {err}",
                path.display()
            )));
        }
    }
    let invalid = || {
        CopyError::new(format!(
            "{} exists on disk and is not a valid linked worktree of {}",
            path.display(),
            place.main.display()
        ))
    };
    let is_dir = fs::metadata(path).map(|m| m.is_dir()).unwrap_or(false);
    let has_git_file = fs::metadata(path.join(".git"))
        .map(|m| m.is_file())
        .unwrap_or(false);
    if !is_dir || !has_git_file {
        return Err(invalid());
    }
    let target = real(path);
    let main_real = real(&place.main);
    if target == main_real {
        return Err(invalid());
    }
    let list = Git {
        ctx,
        dir: &place.main,
    }
    .run(&["worktree", "list", "--porcelain"]);
    if list.code != 0 {
        return Err(CopyError::new(format!(
            "git worktree list failed in {}: {}",
            place.main.display(),
            first_line(&list.stderr)
        )));
    }
    let mut worktrees = list
        .stdout
        .lines()
        .filter_map(|line| line.strip_prefix("worktree "))
        .map(|p| real(Path::new(p)));
    // The first entry in porcelain output is the main worktree; only linked worktrees qualify.
    let _main_entry = worktrees.next();
    if worktrees.any(|wt| wt == target && wt != main_real) {
        Ok(true)
    } else {
        Err(invalid())
    }
}

/// Creates a detached linked worktree for a repository controller at
/// `<root>/controller-<tower_id>`, fetching the default branch under `with_repo_fetch_lock`,
/// applying sparse checkout and `setup_command` when configured, and rolling back on failure.
pub fn make_controller_checkout(
    ctx: &CopyContext<'_>,
    place: &Repo,
    tower_id: &str,
    server: ServerCopyOptions<'_>,
) -> Result<ControllerCheckout, CopyError> {
    if tower_id.is_empty()
        || tower_id.contains('/')
        || tower_id.contains('\\')
        || tower_id.contains("..")
    {
        return Err(CopyError::new(format!(
            "invalid tower id for controller checkout: {tower_id}"
        )));
    }
    let cfg = resolve_checkout_config(ctx, place, server)?;
    let candidate = controller_checkout_path(ctx, place, tower_id, &server);
    if fs::symlink_metadata(&candidate).is_ok() {
        return Err(CopyError::new(format!(
            "controller checkout path {} already exists",
            candidate.display()
        )));
    }
    let base = with_repo_fetch_lock(&place.main, || start_point(ctx, place))?;
    let real_dir = ensure_worktree_root_dir(ctx, place, server)?;
    let folder = real_dir.join(format!("controller-{tower_id}"));
    if fs::symlink_metadata(&folder).is_ok() {
        return Err(CopyError::new(format!(
            "controller checkout path {} already exists",
            folder.display()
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
            flight: "controller",
            branch: "",
            setup_timeout: TREE_TIMEOUT,
        },
    )?;
    Ok(ControllerCheckout {
        path: folder,
        subfolder: outcome.subfolder,
        base,
    })
}

/// Best-effort cleanup of a controller checkout when its tower was ended while setup ran:
/// stops fsmonitor, removes the worktree registration under `with_repo_worktree_lock`, and
/// deletes the directory.
pub fn remove_controller_checkout_on_abort(ctx: &CopyContext<'_>, place: &Repo, path: &Path) {
    let _ = rollback(ctx, place, path, true);
}

/// Environment variable naming the controller's detached checkout root when launched in a repo.
pub const CONTROLLER_CHECKOUT_ENV: &str = "AIRPORT_CONTROLLER_CHECKOUT";

/// Inserts `AIRPORT_CONTROLLER_CHECKOUT=<path>` into a `controller_argv` `env ...` command right
/// after `AIRPORT_SPACE=...` (or after `"env"` if not present).
pub fn with_controller_checkout_env(mut argv: Vec<String>, checkout_path: &Path) -> Vec<String> {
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
pub fn relaunch_shell_line(launch_dir: &Path, argv: &[String]) -> String {
    let dir = crate::controller::shell_line(&[launch_dir.display().to_string()]);
    let cmd = crate::controller::shell_line(argv);
    format!("cd -- {dir} && {cmd}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::copies::test_support::{
        FixedClock, SandboxRunner, Scratch, fixed_time, git_exit, place_of, run_git,
    };
    use crate::copies::{PlaceSettings, RandomUuid};
    use crate::host::env_of;

    fn make_ctrl(
        s: &Scratch,
        tower_id: &str,
        tower_dir: &Path,
        place: Option<&PlaceSettings>,
    ) -> Result<ControllerCheckout, CopyError> {
        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        make_controller_checkout(
            &s.ctx(&SandboxRunner, &env, &clock, &RandomUuid),
            &s.repo("alpha"),
            tower_id,
            ServerCopyOptions { tower_dir, place },
        )
    }

    fn worktree_paths(repo_main: &Path) -> Vec<PathBuf> {
        run_git(repo_main, &["worktree", "list", "--porcelain"])
            .lines()
            .filter_map(|line| line.strip_prefix("worktree "))
            .map(|p| real(Path::new(p)))
            .collect()
    }

    #[test]
    fn fresh_checkout_creates_detached_linked_worktree_outside_main_repo() {
        let s = Scratch::new("ctrl-fresh");
        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
        let repo = s.repo("alpha");
        let opts = ServerCopyOptions {
            tower_dir: &s.main_dir,
            place: None,
        };
        let expected_path = s
            .home
            .join(".airport/wt/alpha/controller-tw_1111222233334444");
        assert_eq!(
            controller_checkout_path(&ctx, &repo, "tw_1111222233334444", &opts),
            expected_path
        );

        let checkout = make_ctrl(&s, "tw_1111222233334444", &s.main_dir, None).unwrap();
        assert_eq!(checkout.path, expected_path);
        assert_ne!(checkout.path, s.main_dir);
        assert_eq!(checkout.subfolder, None);
        assert_eq!(checkout.base, "refs/remotes/origin/main");

        let origin_sha = run_git(&s.origin, &["rev-parse", "refs/heads/main"]);
        assert_eq!(run_git(&checkout.path, &["rev-parse", "HEAD"]), origin_sha);
        assert_ne!(git_exit(&checkout.path, &["symbolic-ref", "-q", "HEAD"]), 0);
        assert_eq!(
            run_git(
                &s.main_dir,
                &["for-each-ref", "--format=%(refname:short)", "refs/heads"]
            ),
            "main"
        );
        assert!(is_valid_controller_checkout(&ctx, &repo, &checkout.path).unwrap());
    }

    #[test]
    fn folder_settings_applies_custom_worktree_folder_sparse_extra_paths_and_setup_command() {
        let s = Scratch::new_sparse("ctrl-settings");
        run_git(
            &s.main_dir,
            &["config", "extensions.worktreeConfig", "true"],
        );
        let setup = "cat >/dev/null && printf '%s|%s|%s|%s' \"$AIRPORT_FLIGHT\" \"$AIRPORT_BRANCH\" \"$AIRPORT_SUBFOLDER\" \"$GIT_TERMINAL_PROMPT\" > .setup-ran";
        let place = place_of(&s, Some(&s.wt_root), &["tools/meta"], Some(setup));
        let sub = s.main_dir.join("areas/team-a");

        let checkout = make_ctrl(&s, "tw_sparse", &sub, Some(&place)).unwrap();
        assert_eq!(checkout.path, s.wt_root.join("controller-tw_sparse"));
        assert_eq!(checkout.subfolder, Some("areas/team-a".into()));
        assert!(checkout.path.join("areas/team-a/a.txt").is_file());
        assert!(checkout.path.join("tools/meta/cfg.yml").is_file());
        assert!(!checkout.path.join("areas/team-b/b.txt").exists());
        assert_eq!(
            fs::read_to_string(checkout.path.join(".setup-ran")).unwrap(),
            "controller||areas/team-a|0"
        );
        assert_ne!(git_exit(&checkout.path, &["symbolic-ref", "-q", "HEAD"]), 0);
    }

    #[test]
    fn absent_subfolder_in_full_checkout_falls_back_to_checkout_root() {
        let s = Scratch::new("ctrl-absent-sub");
        let untracked_sub = s.main_dir.join("untracked-sub");
        fs::create_dir_all(&untracked_sub).unwrap();
        let place = place_of(
            &s,
            None,
            &[],
            Some("printf '%s' \"$AIRPORT_WORK_DIR\" > .work-dir"),
        );

        let checkout = make_ctrl(&s, "tw_sub", &untracked_sub, Some(&place)).unwrap();
        assert_eq!(checkout.subfolder, None);
        assert_eq!(
            fs::read_to_string(checkout.path.join(".work-dir")).unwrap(),
            checkout.path.display().to_string()
        );
    }

    #[test]
    fn fetch_failure_fails_closed_without_creating_worktree() {
        let s = Scratch::new("ctrl-fetch-fail");
        run_git(
            &s.main_dir,
            &[
                "remote",
                "set-url",
                "origin",
                "file:///nonexistent-remote-path",
            ],
        );
        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
        let repo = s.repo("alpha");
        let opts = ServerCopyOptions {
            tower_dir: &s.main_dir,
            place: None,
        };
        let expected_path = controller_checkout_path(&ctx, &repo, "tw_fail", &opts);

        let err = make_ctrl(&s, "tw_fail", &s.main_dir, None).unwrap_err();
        assert!(
            err.message.contains("git fetch"),
            "unexpected error: {}",
            err.message
        );
        assert!(!expected_path.exists());
        assert_eq!(worktree_paths(&s.main_dir), vec![real(&s.main_dir)]);
    }

    #[test]
    fn setup_command_failure_rolls_back_worktree_and_directory() {
        let s = Scratch::new("ctrl-setup-fail");
        let place = place_of(&s, Some(&s.wt_root), &[], Some("exit 7"));

        let err = make_ctrl(&s, "tw_bad_setup", &s.main_dir, Some(&place)).unwrap_err();
        assert!(
            err.message.contains("exit 7"),
            "unexpected error: {}",
            err.message
        );
        assert!(!s.wt_root.join("controller-tw_bad_setup").exists());
        assert_eq!(worktree_paths(&s.main_dir), vec![real(&s.main_dir)]);
    }

    #[test]
    fn valid_checkout_check_distinguishes_missing_valid_and_unrecognized_paths() {
        let s = Scratch::new("ctrl-valid");
        let other = Scratch::new("ctrl-other");
        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
        let repo = s.repo("alpha");

        // Missing path -> Ok(false).
        let missing = s.wt_root.join("controller-missing");
        assert!(!is_valid_controller_checkout(&ctx, &repo, &missing).unwrap());

        // Valid detached linked worktree -> Ok(true).
        let place = place_of(&s, Some(&s.wt_root), &[], None);
        let checkout = make_ctrl(&s, "tw_ok", &s.main_dir, Some(&place)).unwrap();
        assert!(is_valid_controller_checkout(&ctx, &repo, &checkout.path).unwrap());

        // Unrecognized plain directory -> Err and untouched.
        let plain_dir = s.wt_root.join("controller-plain");
        fs::create_dir_all(&plain_dir).unwrap();
        fs::write(plain_dir.join("keep.txt"), "keep").unwrap();
        assert!(is_valid_controller_checkout(&ctx, &repo, &plain_dir).is_err());
        assert!(make_ctrl(&s, "plain", &s.main_dir, Some(&place)).is_err());
        assert_eq!(
            fs::read_to_string(plain_dir.join("keep.txt")).unwrap(),
            "keep"
        );

        // Regular file at path -> Err.
        let regular_file = s.wt_root.join("controller-file");
        fs::write(&regular_file, "data").unwrap();
        assert!(is_valid_controller_checkout(&ctx, &repo, &regular_file).is_err());

        // Main checkout itself -> Err.
        assert!(is_valid_controller_checkout(&ctx, &repo, &s.main_dir).is_err());

        // Linked worktree belonging to a different repository -> Err.
        let other_place = place_of(&other, Some(&other.wt_root), &[], None);
        let other_checkout =
            make_ctrl(&other, "tw_other", &other.main_dir, Some(&other_place)).unwrap();
        assert!(is_valid_controller_checkout(&ctx, &repo, &other_checkout.path).is_err());
    }

    #[test]
    fn remove_controller_checkout_on_abort_unregisters_and_deletes_checkout() {
        let s = Scratch::new("ctrl-abort");
        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
        let repo = s.repo("alpha");
        let place = place_of(&s, Some(&s.wt_root), &[], None);

        let checkout = make_ctrl(&s, "tw_abort", &s.main_dir, Some(&place)).unwrap();
        assert!(checkout.path.is_dir());

        remove_controller_checkout_on_abort(&ctx, &repo, &checkout.path);
        assert!(!checkout.path.exists());
        assert!(!is_valid_controller_checkout(&ctx, &repo, &checkout.path).unwrap());
        assert_eq!(worktree_paths(&s.main_dir), vec![real(&s.main_dir)]);
    }

    #[test]
    fn with_controller_checkout_env_inserts_checkout_var_after_airport_space() {
        let argv = vec![
            "env".into(),
            "AIRPORT_ROLE=controller".into(),
            "AIRPORT_SPACE=tw_1".into(),
            "/install/controller.sh".into(),
        ];
        let out = with_controller_checkout_env(argv, Path::new("/wt/app/controller-tw_1"));
        assert_eq!(
            out,
            vec![
                "env",
                "AIRPORT_ROLE=controller",
                "AIRPORT_SPACE=tw_1",
                "AIRPORT_CONTROLLER_CHECKOUT=/wt/app/controller-tw_1",
                "/install/controller.sh",
            ]
        );
    }

    #[test]
    fn relaunch_shell_line_quotes_launch_dir_and_argv() {
        let line = relaunch_shell_line(
            Path::new("/wt/my app/controller-tw_1/web"),
            &["env".into(), "FOO=bar baz".into(), "controller.sh".into()],
        );
        assert_eq!(
            line,
            "cd -- '/wt/my app/controller-tw_1/web' && env 'FOO=bar baz' controller.sh"
        );
    }
}
