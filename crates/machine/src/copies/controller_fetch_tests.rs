use super::*;
use crate::copies::test_support::{
    FixedClock, Intercept, SandboxRunner, Scratch, cmd_out, commit_file, fixed_time, git_exit,
    run_git,
};
use crate::copies::{RandomUuid, ServerCopyOptions, make_controller_checkout};
use crate::host::env_of;
use std::fs;

fn make_checkout(s: &Scratch, tower_id: &str) -> std::path::PathBuf {
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    make_controller_checkout(
        &ctx,
        &s.repo("app"),
        tower_id,
        ServerCopyOptions {
            tower_dir: &s.main_dir,
            place: None,
        },
    )
    .expect("make controller checkout")
    .path
}

fn fetch_default_branch(
    ctx: &CopyContext<'_>,
    place: &Repo,
) -> Result<DefaultBranchTarget, FetchError> {
    try_fetch_default_branch(ctx, place).map(|opt| opt.expect("fetch lock should be free"))
}

#[test]
fn origin_fetch_uses_timeout_and_batch_mode_and_leaves_checkout_untouched() {
    let s = Scratch::new("ctrl-fetch-origin");
    let checkout = make_checkout(&s, "tw_origin1");
    let head_before = run_git(&checkout, &["rev-parse", "HEAD"]);

    fs::write(checkout.join("a.txt"), "local-edit").unwrap();
    fs::write(checkout.join("untracked.txt"), "keep-me").unwrap();
    let status_before = run_git(&checkout, &["status", "--porcelain"]);

    commit_file(&s.peer, "first.txt", "1\n");
    let tip = commit_file(&s.peer, "second.txt", "2\n");
    run_git(&s.peer, &["push", "-q", "origin", "main"]);

    let runner = Intercept::new(|_, _, _| None);
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&runner, &env, &clock, &RandomUuid);

    let target = fetch_default_branch(&ctx, &s.repo("app")).expect("fetch default branch");
    assert_eq!(
        target,
        DefaultBranchTarget {
            branch: "main".into(),
            target_sha: tip.clone(),
        }
    );

    let calls = runner.calls.lock().unwrap();
    let fetch_call = calls
        .iter()
        .find(|(prog, args, ..)| prog == "git" && args.iter().any(|a| a == "fetch"))
        .expect("expected a git fetch invocation");
    assert_eq!(fetch_call.3, Some(NET_TIMEOUT));
    assert!(
        fetch_call
            .2
            .iter()
            .any(|(k, v)| k == "GIT_SSH_COMMAND" && v.contains("-o BatchMode=yes"))
    );
    drop(calls);

    assert_eq!(run_git(&checkout, &["rev-parse", "HEAD"]), head_before);
    assert_eq!(
        run_git(&checkout, &["status", "--porcelain"]),
        status_before
    );
    assert_eq!(
        fs::read_to_string(checkout.join("a.txt")).unwrap(),
        "local-edit"
    );
    assert_eq!(
        fs::read_to_string(checkout.join("untracked.txt")).unwrap(),
        "keep-me"
    );
}

#[test]
fn fetch_leaves_fetch_head_untouched_and_skips_remote_tags() {
    let s = Scratch::new("ctrl-fetch-no-side-effects");
    let fetch_head = s.main_dir.join(".git/FETCH_HEAD");
    fs::write(&fetch_head, "sentinel-fetch-head\n").unwrap();

    commit_file(&s.peer, "tagged.txt", "tag\n");
    run_git(&s.peer, &["tag", "v1.0"]);
    run_git(&s.peer, &["push", "-q", "origin", "main", "refs/tags/v1.0"]);

    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    fetch_default_branch(&ctx, &s.repo("app")).expect("fetch default branch");

    assert_eq!(
        fs::read_to_string(&fetch_head).unwrap(),
        "sentinel-fetch-head\n"
    );
    assert_ne!(
        git_exit(
            &s.main_dir,
            &["show-ref", "--verify", "--quiet", "refs/tags/v1.0"]
        ),
        0,
        "fetch must not import remote tags"
    );
}

#[test]
fn inspect_checkout_status_counts_not_moved_behind_force_back_and_diverged() {
    enum Case {
        NotMoved,
        BehindTwo,
        ForcePushedBack,
        Diverged,
    }
    let rows = [
        ("not moved", Case::NotMoved, 0u32, 0u32),
        ("behind by two", Case::BehindTwo, 0, 2),
        ("force-pushed backwards", Case::ForcePushedBack, 1, 0),
        ("diverged", Case::Diverged, 1, 1),
    ];
    for (label, case, want_ahead, want_behind) in rows {
        let s = Scratch::new(&format!("ctrl-status-{}", label.replace([' ', '-'], "_")));
        let base_tip = run_git(&s.peer, &["rev-parse", "HEAD"]);
        let checkout = match case {
            Case::NotMoved | Case::BehindTwo => make_checkout(&s, "tw_status"),
            Case::ForcePushedBack | Case::Diverged => {
                commit_file(&s.peer, "extra.txt", "extra\n");
                run_git(&s.peer, &["push", "-q", "origin", "main"]);
                make_checkout(&s, "tw_status")
            }
        };
        let head = run_git(&checkout, &["rev-parse", "HEAD"]);
        let want_target = match case {
            Case::NotMoved => head.clone(),
            Case::BehindTwo => {
                commit_file(&s.peer, "first.txt", "1\n");
                let tip = commit_file(&s.peer, "second.txt", "2\n");
                run_git(&s.peer, &["push", "-q", "origin", "main"]);
                tip
            }
            Case::ForcePushedBack => {
                run_git(&s.peer, &["reset", "--hard", &base_tip]);
                run_git(&s.peer, &["push", "-q", "--force", "origin", "main"]);
                base_tip
            }
            Case::Diverged => {
                run_git(&s.peer, &["reset", "--hard", &base_tip]);
                let tip = commit_file(&s.peer, "other.txt", "other\n");
                run_git(&s.peer, &["push", "-q", "--force", "origin", "main"]);
                tip
            }
        };

        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
        let target = fetch_default_branch(&ctx, &s.repo("app")).expect(label);
        let status = inspect_checkout_status(&SandboxRunner, &checkout, &target).expect(label);
        assert_eq!(
            status,
            CheckoutStatus {
                head: head.clone(),
                target: want_target,
                branch: "main".into(),
                ahead: want_ahead,
                behind: want_behind,
            },
            "case: {label}"
        );
        assert_eq!(
            read_checkout_head(&SandboxRunner, &checkout),
            Some(head),
            "case: {label}"
        );
    }
}

#[test]
fn origin_default_branch_resolution_handles_missing_dangling_and_renamed_head() {
    enum Case {
        MissingOriginHead,
        DanglingLocalOriginHead,
        RenamedOnRemote,
    }
    for (label, case) in [
        ("missing origin/HEAD", Case::MissingOriginHead),
        ("dangling local origin/HEAD", Case::DanglingLocalOriginHead),
        ("renamed default branch on remote", Case::RenamedOnRemote),
    ] {
        let s = Scratch::new(&format!("ctrl-origin-{}", label.replace([' ', '/'], "_")));
        let (want_branch, want_tip) = match case {
            Case::MissingOriginHead => {
                run_git(
                    &s.main_dir,
                    &["symbolic-ref", "-d", "refs/remotes/origin/HEAD"],
                );
                let tip = commit_file(&s.peer, "next.txt", "next\n");
                run_git(&s.peer, &["push", "-q", "origin", "main"]);
                ("main", tip)
            }
            Case::DanglingLocalOriginHead => {
                run_git(
                    &s.main_dir,
                    &["update-ref", "-d", "refs/remotes/origin/main"],
                );
                let tip = commit_file(&s.peer, "next.txt", "next\n");
                run_git(&s.peer, &["push", "-q", "origin", "main"]);
                ("main", tip)
            }
            Case::RenamedOnRemote => {
                run_git(&s.peer, &["checkout", "-q", "-b", "trunk"]);
                let tip = commit_file(&s.peer, "trunk.txt", "trunk\n");
                run_git(&s.peer, &["push", "-q", "origin", "trunk"]);
                run_git(&s.origin, &["symbolic-ref", "HEAD", "refs/heads/trunk"]);
                run_git(&s.peer, &["push", "-q", "origin", ":main"]);
                ("trunk", tip)
            }
        };

        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
        let target = fetch_default_branch(&ctx, &s.repo("app")).expect(label);
        assert_eq!(
            target,
            DefaultBranchTarget {
                branch: want_branch.into(),
                target_sha: want_tip,
            },
            "case: {label}"
        );
        if matches!(case, Case::RenamedOnRemote) {
            assert_eq!(
                run_git(&s.main_dir, &["symbolic-ref", "refs/remotes/origin/HEAD"]),
                "refs/remotes/origin/main",
                "fetch must never rewrite refs/remotes/origin/HEAD"
            );
        }
    }
}

#[test]
fn fetch_failure_cases_fail_closed() {
    enum Case {
        BrokenUrl,
        Timeout,
        DeletedDefaultBranch,
        RemoteGetUrlError,
    }
    let rows = [
        ("broken URL", Case::BrokenUrl, "git fetch origin"),
        ("timeout", Case::Timeout, "timed out"),
        (
            "deleted default branch",
            Case::DeletedDefaultBranch,
            "git fetch origin",
        ),
        (
            "remote get-url error",
            Case::RemoteGetUrlError,
            "remote get-url",
        ),
    ];
    for (label, case, want_fragment) in rows {
        let s = Scratch::new(&format!("ctrl-fail-{}", label.replace(' ', "_")));
        let runner = Intercept::new(|p, a, _| match case {
            Case::Timeout if p == "git" && a.contains(&"fetch") => {
                Some(cmd_out(124, "", "timed out after 120000 ms"))
            }
            Case::RemoteGetUrlError
                if p == "git" && a.ends_with(&["remote", "get-url", "origin"]) =>
            {
                Some(cmd_out(128, "", "fatal: corrupt config\n"))
            }
            _ => None,
        });
        match case {
            Case::BrokenUrl => {
                run_git(
                    &s.main_dir,
                    &[
                        "remote",
                        "set-url",
                        "origin",
                        "file:///nonexistent-remote-path",
                    ],
                );
            }
            Case::DeletedDefaultBranch => {
                run_git(&s.origin, &["symbolic-ref", "HEAD", "refs/heads/ghost"]);
                run_git(&s.peer, &["push", "-q", "origin", ":main"]);
            }
            Case::Timeout | Case::RemoteGetUrlError => {}
        }

        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        let ctx = s.ctx(&runner, &env, &clock, &RandomUuid);
        let err = fetch_default_branch(&ctx, &s.repo("app"))
            .expect_err(&format!("{label} must fail closed"));
        assert!(
            err.message.contains(want_fragment),
            "case {label}: expected `{want_fragment}` in `{}`",
            err.message
        );
    }
}

#[test]
fn no_origin_resolves_local_main_and_master_without_fetch() {
    for (branch_name, want_ok) in [("main", true), ("master", true), ("dev", false)] {
        let s = Scratch::new(&format!("ctrl-fetch-local-{branch_name}"));
        run_git(&s.main_dir, &["remote", "remove", "origin"]);
        if branch_name != "main" {
            run_git(&s.main_dir, &["branch", "-m", "main", branch_name]);
        }

        let runner = Intercept::new(|_, _, _| None);
        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        let ctx = s.ctx(&runner, &env, &clock, &RandomUuid);

        if !want_ok {
            assert!(fetch_default_branch(&ctx, &s.repo("app")).is_err());
            continue;
        }

        let checkout = make_checkout(&s, &format!("tw_local_{branch_name}"));
        let head_before = run_git(&checkout, &["rev-parse", "HEAD"]);
        let tip = commit_file(&s.main_dir, "local.txt", "local\n");

        let target =
            fetch_default_branch(&ctx, &s.repo("app")).expect("resolve local default branch");
        assert_eq!(
            target,
            DefaultBranchTarget {
                branch: branch_name.into(),
                target_sha: tip.clone(),
            }
        );
        assert!(
            !runner
                .git_calls()
                .iter()
                .any(|args| args.iter().any(|a| a == "fetch")),
            "no-origin repo must not run git fetch"
        );

        let status = inspect_checkout_status(&SandboxRunner, &checkout, &target)
            .expect("inspect local checkout status");
        assert_eq!(
            status,
            CheckoutStatus {
                head: head_before,
                target: tip,
                branch: branch_name.into(),
                ahead: 0,
                behind: 1,
            }
        );
    }
}

#[test]
fn head_reads_bound_ceiling_and_validate_oid_length() {
    let s = Scratch::new("ctrl-fetch-ceiling");
    let lost_git = s.main_dir.join("lost-git-checkout");
    fs::create_dir_all(&lost_git).unwrap();
    let target = DefaultBranchTarget {
        branch: "main".into(),
        target_sha: run_git(&s.main_dir, &["rev-parse", "HEAD"]),
    };

    assert_eq!(read_checkout_head(&SandboxRunner, &lost_git), None);
    assert!(inspect_checkout_status(&SandboxRunner, &lost_git, &target).is_err());
    assert_eq!(
        read_checkout_head(&SandboxRunner, &s.root.join("missing-checkout")),
        None
    );

    let sha256 = "a".repeat(64);
    let sha256_runner = Intercept::new(|p, a, _| {
        if p == "git" && a.contains(&"rev-parse") {
            Some(cmd_out(0, &format!("{sha256}\n"), ""))
        } else if p == "git" && a.contains(&"rev-list") {
            Some(cmd_out(0, "0\t3\n", ""))
        } else {
            None
        }
    });
    assert_eq!(
        read_checkout_head(&sha256_runner, &lost_git),
        Some(sha256.clone())
    );
    let status = inspect_checkout_status(&sha256_runner, &lost_git, &target).unwrap();
    assert_eq!((status.head, status.ahead, status.behind), (sha256, 0, 3));

    let bad_oid = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"rev-parse")).then(|| cmd_out(0, "not-a-sha\n", ""))
    });
    assert_eq!(read_checkout_head(&bad_oid, &lost_git), None);
    assert!(inspect_checkout_status(&bad_oid, &lost_git, &target).is_err());
}

#[test]
fn try_fetch_default_branch_skips_when_fetch_lock_is_held() {
    use crate::run::RunOptions;
    use std::sync::{Mutex, mpsc};
    use std::thread;
    use std::time::Duration;

    let s = Scratch::new("ctrl-fetch-trylock");
    let ((in_fetch_tx, in_fetch_rx), (release_tx, release_rx)) = (mpsc::channel(), mpsc::channel());
    let (in_fetch_tx, release_rx) = (Mutex::new(Some(in_fetch_tx)), Mutex::new(Some(release_rx)));
    let blocking_runner = Intercept::new(|p, a, opts| {
        if p != "git" || !a.contains(&"fetch") {
            return None;
        }
        if let Some(tx) = in_fetch_tx.lock().unwrap().take() {
            let _ = tx.send(());
        }
        if let Some(rx) = release_rx.lock().unwrap().take() {
            let _ = rx.recv();
        }
        Some(SandboxRunner.run(
            p,
            a,
            RunOptions {
                cwd: opts.cwd,
                env: opts.env,
                env_remove: opts.env_remove,
                timeout: opts.timeout,
                stdin_file: opts.stdin_file,
            },
        ))
    });

    let repo = s.repo("app");
    thread::scope(|scope| {
        let holder = scope.spawn(|| {
            let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
            let ctx = s.ctx(&blocking_runner, &env, &clock, &RandomUuid);
            let opts = ServerCopyOptions {
                tower_dir: &s.main_dir,
                place: None,
            };
            make_controller_checkout(&ctx, &repo, "tw_trylock", opts).unwrap()
        });
        in_fetch_rx.recv_timeout(Duration::from_secs(5)).unwrap();

        let probe_runner = Intercept::new(|_, _, _| None);
        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        let probe_ctx = s.ctx(&probe_runner, &env, &clock, &RandomUuid);
        assert_eq!(
            try_fetch_default_branch(&probe_ctx, &repo).unwrap(),
            None,
            "try_fetch_default_branch must skip while another operation holds the fetch lock"
        );
        assert!(probe_runner.git_calls().is_empty());

        release_tx.send(()).unwrap();
        assert!(holder.join().unwrap().path.join(".git").is_file());

        let target = try_fetch_default_branch(&probe_ctx, &repo)
            .unwrap()
            .expect("try_fetch_default_branch must succeed once lock is released");
        assert_eq!(target.branch, "main");
    });
}
