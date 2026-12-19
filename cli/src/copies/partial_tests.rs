use super::test_support::*;
use super::*;
use crate::run::{CommandRunner, RunOptions, SystemRunner};
use crate::test_env::env_of;
use std::fs;

#[test]
fn plain_full_copy_uses_fast_worktree_add_path() {
    let s = Scratch::new("plain-fast");
    let tracer = Intercept::new(|_, _, _| None);
    let copy = make_with(&s, &tracer, "f1", &s.main_dir, None).unwrap();
    assert_eq!(copy.kind, WorkingCopyKind::Full);
    assert!(
        tracer
            .git_calls()
            .iter()
            .any(|a| a.contains(&"worktree".into())
                && a.contains(&"add".into())
                && a.contains(&"-b".into()))
    );
    assert!(
        !tracer
            .git_calls()
            .iter()
            .any(|a| a.contains(&"sparse-checkout".into()))
    );
}

#[test]
fn configured_full_copy_resolves_symlinked_worktree_folder_and_creates_untracked_branch() {
    let s = Scratch::new("full-cfg");
    let real_wt = s.root.join("real-wt");
    fs::create_dir_all(&real_wt).unwrap();
    let link_wt = s.root.join("wt-link");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&real_wt, &link_wt).unwrap();
    let place = place_of(&s, Some(&link_wt), &[], None);
    let copy = make_with(&s, &SandboxRunner, "owl-3", &s.main_dir, Some(&place)).unwrap();
    assert_eq!(copy.kind, WorkingCopyKind::Full);
    assert!(copy.path.starts_with(&real_wt));
    assert_eq!(
        run_git(&copy.path, &["symbolic-ref", "--short", "HEAD"]),
        copy.branch
    );
    assert_eq!(
        git_exit(
            &copy.path,
            &["config", &format!("branch.{}.remote", copy.branch)]
        ),
        1
    );
}

#[test]
fn partial_copy_limits_cone_and_saves_outside_cone_files_on_close() {
    let s = Scratch::new_sparse("partial-ok");
    let team_a = s.main_dir.join("areas/team-a");
    let place = place_of(&s, Some(&s.wt_root), &["tools/meta"], None);
    let copy = make_with(&s, &SandboxRunner, "heron-11", &team_a, Some(&place)).unwrap();
    assert_eq!(copy.kind, WorkingCopyKind::Partial);
    assert_eq!(copy.subfolder.as_deref(), Some("areas/team-a"));
    assert!(copy.path.starts_with(&s.wt_root));
    assert!(copy.path.join("areas/team-a/a.txt").exists());
    assert!(copy.path.join("tools/meta/cfg.yml").exists());
    assert!(!copy.path.join("areas/team-b/b.txt").exists());

    fs::create_dir_all(copy.path.join("areas/team-b")).unwrap();
    fs::write(copy.path.join("areas/team-b/extra.txt"), "outside cone\n").unwrap();
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    let res = remove_copy(&ctx, &s.repo("alpha"), &copy);
    assert!(!res.kept);
    let stamp = copy.path.file_name().unwrap().to_str().unwrap();
    let patch_file = s
        .home
        .join(".airport/wt/alpha")
        .join(format!("{stamp}.patch"));
    assert!(patch_file.exists());
    let patch = fs::read_to_string(&patch_file).unwrap();
    assert!(patch.contains("areas/team-b/extra.txt") && patch.contains("outside cone"));
}

#[test]
fn refuses_sparse_misconfigurations_and_unusable_worktree_folder() {
    let s = Scratch::new_sparse("refuse");
    let err = make_with(&s, &SandboxRunner, "f1", &s.main_dir, None).unwrap_err();
    assert!(
        err.message
            .contains("open the tower in a subfolder, or set --extra-path")
    );
    assert_eq!(
        run_git(&s.main_dir, &["worktree", "list", "--porcelain"])
            .lines()
            .filter(|l| l.starts_with("worktree "))
            .count(),
        1
    );

    let sp = Scratch::new("refuse-wtc");
    run_git(&sp.main_dir, &["config", "core.sparseCheckout", "true"]);
    let err = make_with(
        &sp,
        &SandboxRunner,
        "f2",
        &sp.main_dir.join("areas/team-a"),
        None,
    )
    .unwrap_err();
    assert!(err.message.contains("extensions.worktreeConfig true"));
    assert_eq!(
        git_exit(
            &sp.main_dir,
            &["config", "--bool", "--get", "extensions.worktreeConfig"]
        ),
        1
    );

    let global_cfg = sp.root.join("global.gitconfig");
    fs::write(&global_cfg, "[extensions]\n\tworktreeConfig = true\n").unwrap();
    struct GlobalCfgRunner(std::path::PathBuf);
    impl CommandRunner for GlobalCfgRunner {
        fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
            let mut env = options.env.to_vec();
            env.push(("GIT_CONFIG_NOSYSTEM", "1".into()));
            env.push(("GIT_CONFIG_GLOBAL", self.0.to_string_lossy().into_owned()));
            SystemRunner.run(
                program,
                args,
                RunOptions {
                    cwd: options.cwd,
                    env: &env,
                    timeout: options.timeout,
                },
            )
        }
    }
    let err = make_with(
        &sp,
        &GlobalCfgRunner(global_cfg),
        "f2g",
        &sp.main_dir.join("areas/team-a"),
        None,
    )
    .unwrap_err();
    assert!(err.message.contains("extensions.worktreeConfig true"));

    let broken_wt = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"extensions.worktreeConfig"))
            .then(|| cmd_out(128, "", "fatal: unreadable config\n"))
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

    let bad_file = sp.root.join("not-a-dir");
    fs::write(&bad_file, "x").unwrap();
    let bad_place = place_of(&sp, Some(&bad_file), &[], None);
    run_git(&sp.main_dir, &["config", "core.sparseCheckout", "false"]);
    let err = make_with(&sp, &SandboxRunner, "f4", &sp.main_dir, Some(&bad_place)).unwrap_err();
    assert!(
        err.message.contains("cannot use worktree_folder")
            && (err.message.ends_with(": EEXIST") || err.message.ends_with(": ENOTDIR")),
        "unexpected error: {}",
        err.message
    );
}

#[test]
fn mid_flight_failures_and_real_hooks_roll_back_cleanly() {
    let cases: &[(&str, &str, bool)] = &[
        (
            "worktree_add",
            "ask the user to run `airport place set",
            false,
        ),
        ("sparse_checkout", "git sparse-checkout set failed", true),
        ("checkout_head", "git checkout HEAD failed", true),
        (
            "missing_sub",
            "does not exist on refs/remotes/origin/main",
            true,
        ),
        ("rev_parse", "git rev-parse HEAD failed", true),
        ("symbolic_ref", "git symbolic-ref HEAD failed", true),
        ("update_ref", "git update-ref", true),
    ];
    for &(kind, expect_sub, use_wt_root) in cases {
        let s = Scratch::new_sparse(kind);
        let tower = if kind == "missing_sub" {
            let d = s.main_dir.join("areas/untracked");
            fs::create_dir_all(&d).unwrap();
            d
        } else {
            s.main_dir.join("areas/team-a")
        };
        let place = use_wt_root.then(|| place_of(&s, Some(&s.wt_root), &[], None));
        let runner = Intercept::new(|p, a, _| match (kind, p) {
            ("worktree_add", "git") if a.contains(&"worktree") && a.contains(&"add") => {
                Some(cmd_out(128, "", "fatal: refused\n"))
            }
            ("sparse_checkout", "git") if a.contains(&"sparse-checkout") => {
                Some(cmd_out(1, "", "fatal: sparse boom\n"))
            }
            ("checkout_head", "git") if a.contains(&"checkout") && a.contains(&"HEAD") => {
                Some(cmd_out(1, "", "fatal: checkout boom\n"))
            }
            ("rev_parse", "git") if a.contains(&"rev-parse") => {
                Some(cmd_out(1, "", "fatal: no head\n"))
            }
            ("symbolic_ref", "git")
                if a.contains(&"symbolic-ref")
                    && a.contains(&"HEAD")
                    && !a.contains(&"--short") =>
            {
                Some(cmd_out(1, "", "fatal: bad symref\n"))
            }
            ("update_ref", "git") if a.contains(&"update-ref") => {
                Some(cmd_out(1, "", "fatal: cannot lock ref\n"))
            }
            _ => None,
        });
        let err = make_with(&s, &runner, "f1", &tower, place.as_ref()).unwrap_err();
        assert!(err.message.contains(expect_sub), "{kind}: {}", err.message);
        let saw_fsmon = runner
            .git_calls()
            .iter()
            .any(|a| a.contains(&"fsmonitor--daemon".into()) && a.contains(&"stop".into()));
        assert_eq!(
            saw_fsmon,
            kind != "worktree_add",
            "{kind} fsmonitor stop mismatch"
        );
        assert!(
            !runner
                .git_calls()
                .iter()
                .any(|a| a.contains(&"branch".into())
                    && (a.contains(&"-D".into())
                        || a.contains(&"-d".into())
                        || a.contains(&"--delete".into())))
        );
        let used_dir = if use_wt_root {
            s.wt_root.clone()
        } else {
            s.home.join(".airport/wt/alpha")
        };
        assert_eq!(
            fs::read_dir(&used_dir).unwrap().count(),
            0,
            "{kind} left folder"
        );
        assert_eq!(
            run_git(&s.main_dir, &["worktree", "list", "--porcelain"])
                .lines()
                .filter(|l| l.starts_with("worktree "))
                .count(),
            1
        );
        assert!(run_git(&s.main_dir, &["branch", "--list", "wt/*"]).is_empty());
    }

    // Rollback clean-up failure preserves original error and appends leftover note.
    let s = Scratch::new_sparse("rb-left");
    let place = place_of(&s, Some(&s.wt_root), &[], None);
    let runner = Intercept::new(|p, a, _| {
        if p == "git" && a.contains(&"sparse-checkout") {
            return Some(cmd_out(1, "", "fatal: sparse boom\n"));
        }
        if p == "git" && a.contains(&"worktree") && a.contains(&"remove") {
            return Some(cmd_out(1, "", "fatal: locked\n"));
        }
        None
    });
    assert_eq!(
        make_with(
            &s,
            &runner,
            "f-r5",
            &s.main_dir.join("areas/team-a"),
            Some(&place)
        )
        .unwrap_err()
        .message,
        "git sparse-checkout set failed: fatal: sparse boom (clean-up left worktree registration)"
    );

    // Real failing post-checkout hook and real failing reference-transaction hook both roll back cleanly.
    for (tag, hook_name, script, expect_err) in [
        (
            "hook-post-checkout",
            "post-checkout",
            "#!/bin/sh\necho 'fatal: post-checkout refused' >&2\nexit 1\n",
            "git checkout HEAD failed",
        ),
        (
            "hook-ref-tx",
            "reference-transaction",
            "#!/bin/sh\nif [ \"$1\" = prepared ] && grep -q '^000000.* refs/heads/wt/'; then\n  echo 'fatal: ref hook refused' >&2\n  exit 1\nfi\n",
            "git update-ref wt/",
        ),
    ] {
        let s = Scratch::new_sparse(tag);
        let hooks = s.root.join("hooks");
        fs::create_dir_all(&hooks).unwrap();
        let hook = hooks.join(hook_name);
        fs::write(&hook, script).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }
        run_git(
            &s.main_dir,
            &["config", "core.hooksPath", hooks.to_str().unwrap()],
        );
        let place = place_of(&s, Some(&s.wt_root), &[], None);
        let err = make_with(
            &s,
            &SandboxRunner,
            "f-hook",
            &s.main_dir.join("areas/team-a"),
            Some(&place),
        )
        .unwrap_err();
        assert!(err.message.contains(expect_err), "{tag}: {}", err.message);
        assert_eq!(fs::read_dir(&s.wt_root).unwrap().count(), 0);
        assert_eq!(
            run_git(&s.main_dir, &["worktree", "list", "--porcelain"])
                .lines()
                .filter(|l| l.starts_with("worktree "))
                .count(),
            1
        );
        assert!(run_git(&s.main_dir, &["branch", "--list", "wt/*"]).is_empty());
    }
}
