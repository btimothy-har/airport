use super::test_support::*;
use super::*;
use crate::run::{CommandRunner, RunOptions, SystemRunner};
use crate::test_env::env_of;
use std::fs;
use std::path::Path;

fn place_of(s: &Scratch, wt: Option<&Path>, extra: &[&str]) -> PlaceSettings {
    PlaceSettings {
        folder: s.main_dir.to_string_lossy().into(),
        worktree_folder: wt.map(|p| p.to_string_lossy().into()),
        extra_paths: extra.iter().map(|p| (*p).into()).collect(),
        setup_command: None,
        updated_at: 1,
    }
}

fn make_with(
    s: &Scratch,
    runner: &dyn CommandRunner,
    flight: &str,
    tower: &Path,
    place: Option<&PlaceSettings>,
) -> Result<WorkingCopy, AirportError> {
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    make_copy(
        &s.ctx(runner, &env, &clock, &RandomUuid),
        &s.repo("alpha"),
        flight,
        ServerCopyOptions {
            tower_dir: tower,
            place,
        },
    )
}

#[test]
fn plain_full_copy_uses_fast_worktree_add_path() {
    let s = Scratch::new("fast", false);
    let runner = Intercept::new(|_, _, _| None);
    let copy = make_with(&s, &runner, "heron-9", &s.main_dir, None).unwrap();
    assert_eq!(copy.kind, WorkingCopyKind::Full);
    assert!(
        runner
            .git_calls()
            .iter()
            .any(|a| a.contains(&"-b".into()) && !a.contains(&"--detach".into()))
    );
}

#[test]
fn configured_full_copy_resolves_symlinked_worktree_folder_and_creates_untracked_branch() {
    let s = Scratch::new("cfgfull", false);
    let link = s.root.join("wt-link");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&s.wt_root, &link).unwrap();
    let place = place_of(&s, Some(&link), &[]);
    let copy = make_with(&s, &SandboxRunner, "heron-10", &s.main_dir, Some(&place)).unwrap();
    assert_eq!(
        (copy.kind, copy.subfolder.as_deref()),
        (WorkingCopyKind::Full, None)
    );
    assert_eq!(copy.path.parent().unwrap(), s.wt_root.as_path());
    assert_eq!(
        run_git(&copy.path, &["symbolic-ref", "--short", "HEAD"]),
        copy.branch
    );
    assert_eq!(run_git(&copy.path, &["rev-parse", "HEAD"]), s.tip);
    assert_ne!(
        git_exit(
            &copy.path,
            &["config", "--get", &format!("branch.{}.remote", copy.branch)]
        ),
        0
    );
}

#[test]
fn partial_copy_limits_cone_and_saves_outside_cone_files_on_close() {
    let s = Scratch::new("partial", true);
    let team_a = s.main_dir.join("areas/team-a");
    let place = place_of(&s, Some(&s.wt_root), &["tools/meta"]);
    let copy = make_with(&s, &SandboxRunner, "heron-11", &team_a, Some(&place)).unwrap();
    assert_eq!(
        (copy.kind, copy.subfolder.as_deref()),
        (WorkingCopyKind::Partial, Some("areas/team-a"))
    );
    assert!(
        copy.path.join("areas/team-a/a.txt").exists()
            && copy.path.join("tools/meta/cfg.yml").exists()
            && !copy.path.join("areas/team-b").exists()
    );
    let mut main_sparse: Vec<String> = run_git(&s.main_dir, &["sparse-checkout", "list"])
        .lines()
        .map(String::from)
        .collect();
    main_sparse.sort();
    assert_eq!(
        main_sparse,
        vec!["areas/team-a", "areas/team-b", "tools/meta"]
    );

    fs::create_dir_all(copy.path.join("areas/team-b")).unwrap();
    fs::write(copy.path.join("areas/team-b/outside.txt"), "outside-cone\n").unwrap();
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    assert!(!remove_copy(&ctx, &s.repo("alpha"), &copy).kept);
    let patch = s.home.join(".airport/wt/alpha").join(format!(
        "{}.patch",
        copy.path.file_name().unwrap().to_string_lossy()
    ));
    assert!(
        fs::read_to_string(&patch)
            .unwrap()
            .contains("areas/team-b/outside.txt")
    );
    assert!(run_git(&s.main_dir, &["branch", "--list", &copy.branch]).contains(&copy.branch));
}

#[test]
fn refuses_sparse_misconfigurations_and_unusable_worktree_folder() {
    let sp = Scratch::new("refuse-root", true);
    assert!(
        make_with(&sp, &SandboxRunner, "f1", &sp.main_dir, None)
            .unwrap_err()
            .message
            .contains("open the tower in a subfolder, or set --extra-path")
    );

    let s = Scratch::new("refuse-cfg", false);
    run_git(&s.main_dir, &["config", "core.sparseCheckout", "true"]);
    let before = fs::read_to_string(s.main_dir.join(".git/config")).unwrap();
    let err = make_with(
        &s,
        &SandboxRunner,
        "f2",
        &s.main_dir.join("areas/team-a"),
        None,
    )
    .unwrap_err();
    assert!(err.message.contains(&format!(
        "git -C \"{}\" config extensions.worktreeConfig true",
        s.main_dir.display()
    )));
    assert_eq!(
        fs::read_to_string(s.main_dir.join(".git/config")).unwrap(),
        before
    );

    // Global extensions.worktreeConfig=true must not bypass the --local gate.
    let global_cfg = s.root.join("global.gitconfig");
    fs::write(&global_cfg, "[extensions]\n\tworktreeConfig = true\n").unwrap();
    let global_runner = Intercept::new(|program, args, opts| {
        let mut env = opts.env.to_vec();
        env.push(("GIT_CONFIG_NOSYSTEM", "1".into()));
        env.push((
            "GIT_CONFIG_GLOBAL",
            global_cfg.to_string_lossy().into_owned(),
        ));
        Some(SystemRunner.run(
            program,
            args,
            RunOptions {
                cwd: opts.cwd,
                env: &env,
                timeout: opts.timeout,
            },
        ))
    });
    assert!(
        make_with(
            &s,
            &global_runner,
            "f2g",
            &s.main_dir.join("areas/team-a"),
            None
        )
        .unwrap_err()
        .message
        .contains("extensions.worktreeConfig")
    );
    assert_eq!(
        fs::read_to_string(s.main_dir.join(".git/config")).unwrap(),
        before
    );

    let broken_wt = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"extensions.worktreeConfig"))
            .then(|| cmd_out(128, "", "fatal: bad wt cfg\n"))
    });
    assert!(
        make_with(
            &sp,
            &broken_wt,
            "f2b",
            &sp.main_dir.join("areas/team-a"),
            None
        )
        .unwrap_err()
        .message
        .contains("git cannot read extensions.worktreeConfig")
    );

    let broken = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"core.sparseCheckout"))
            .then(|| cmd_out(128, "", "fatal: bad config\n"))
    });
    assert!(
        make_with(&sp, &broken, "f3", &sp.main_dir.join("areas/team-a"), None)
            .unwrap_err()
            .message
            .contains("git cannot read core.sparseCheckout")
    );

    let bad_file = s.root.join("not-a-dir");
    fs::write(&bad_file, "x").unwrap();
    let bad_place = place_of(&s, Some(&bad_file), &[]);
    run_git(&s.main_dir, &["config", "core.sparseCheckout", "false"]);
    let err = make_with(&s, &SandboxRunner, "f4", &s.main_dir, Some(&bad_place)).unwrap_err();
    assert!(
        err.message.contains("cannot use worktree_folder")
            && (err.message.ends_with(": EEXIST") || err.message.ends_with(": ENOTDIR")),
        "unexpected error: {}",
        err.message
    );
}
