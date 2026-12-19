use super::test_support::*;
use super::*;
use crate::test_env::env_of;
use std::sync::Barrier;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;

#[test]
fn subfolder_of_could_not_make_and_folder_name_match_rules() {
    let s = Scratch::new("sub", false);
    assert_eq!(
        subfolder_of(&s.main_dir, &s.main_dir.join("areas/team-a")),
        Some("areas/team-a".into())
    );
    assert_eq!(subfolder_of(&s.main_dir, &s.main_dir), None);
    assert_eq!(subfolder_of(&s.main_dir, &s.root.join("other")), None);
    assert_eq!(
        could_not_make("heron-1", AirportError::new("boom")).message,
        "flight heron-1: could not make its working copy: boom"
    );
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    for (label, expected) in [("..My Repo/Name!!", "My-Repo-Name-"), ("...", "place")] {
        let copy = make_full_copy(&ctx, &s.repo(label), &s.main_dir).unwrap();
        assert_eq!(
            copy.path.parent().unwrap(),
            s.home.join(".airport/wt").join(expected)
        );
    }
}

#[test]
fn full_copy_fetches_origin_tip_preserves_ssh_command_and_handles_nested_subfolder() {
    let s = Scratch::new("plain", false);
    let pushed = commit_file(&s.peer, "b.txt", "two");
    run_git(&s.peer, &["push", "-q", "origin", "main"]);
    run_git(
        &s.main_dir,
        &["config", "core.sshCommand", "ssh -i /custom/key"],
    );
    let runner = Intercept::new(|_, _, _| None);
    let copy = s
        .make_full(&runner, &s.main_dir.join("areas/team-a"))
        .unwrap();
    assert_eq!(copy.kind, WorkingCopyKind::Full);
    assert_eq!(copy.base, "refs/remotes/origin/main");
    assert_eq!(copy.subfolder.as_deref(), Some("areas/team-a"));
    let name = copy.path.file_name().unwrap().to_string_lossy();
    let uuid_part = name
        .strip_prefix("20261208-144223-")
        .expect("local timestamp prefix");
    assert!(is_uuid_v4(uuid_part), "not UUIDv4: {uuid_part}");
    assert_eq!(copy.branch, format!("wt/{name}"));
    assert_eq!(run_git(&copy.path, &["rev-parse", "HEAD"]), pushed);
    assert_ne!(
        git_exit(
            &copy.path,
            &["config", "--get", &format!("branch.{}.remote", copy.branch)]
        ),
        0
    );
    assert_ne!(
        git_exit(
            &copy.path,
            &["config", "--get", &format!("branch.{}.merge", copy.branch)]
        ),
        0
    );
    let calls = runner.calls.lock().unwrap();
    assert!(calls.iter().any(|(p, a, e, t)| {
        p == "git"
            && a.contains(&"fetch".into())
            && *t == Some(NET_TIMEOUT)
            && e.iter()
                .any(|(k, v)| k == "GIT_SSH_COMMAND" && v == "ssh -i /custom/key -o BatchMode=yes")
            && e.iter().any(|(k, v)| k == "LC_ALL" && v == "C")
    }));

    let untracked_sub = s.main_dir.join("areas/only-local");
    fs::create_dir_all(&untracked_sub).unwrap();
    assert_eq!(
        s.make_full(&SandboxRunner, &untracked_sub)
            .unwrap()
            .subfolder,
        None
    );
}

#[test]
fn start_point_handles_ls_remote_errors_hook_cleanup_and_local_fallbacks() {
    let s = Scratch::new("startpt", false);
    run_git(&s.main_dir, &["remote", "set-head", "origin", "-d"]);
    let ls_trace = Intercept::new(|_, _, _| None);
    assert_eq!(
        s.make_full(&ls_trace, &s.main_dir).unwrap().base,
        "refs/remotes/origin/main"
    );
    assert!(ls_trace.calls.lock().unwrap().iter().any(|(p, a, e, t)| {
        p == "git"
            && a.contains(&"ls-remote".into())
            && *t == Some(NET_TIMEOUT)
            && e.iter()
                .any(|(k, v)| k == "GIT_SSH_COMMAND" && v.contains("-o BatchMode=yes"))
    }));

    let fail_ls = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"ls-remote"))
            .then(|| cmd_out(128, "", "warning: noise\nfatal: auth refused\n"))
    });
    assert!(
        s.make_full(&fail_ls, &s.main_dir)
            .unwrap_err()
            .message
            .ends_with("git ls-remote --symref origin HEAD failed: fatal: auth refused")
    );

    let empty_ls = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"ls-remote")).then(|| cmd_out(0, "deadbeef\tHEAD\n", ""))
    });
    assert_eq!(
        s.make_full(&empty_ls, &s.main_dir).unwrap_err().message,
        "origin has no default branch to start from"
    );

    let fail_fetch = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"fetch"))
            .then(|| cmd_out(128, "", "warning: retrying\nfatal: remote down\n"))
    });
    assert!(s.make_full(&fail_fetch, &s.main_dir).unwrap_err().message.contains("git fetch origin +refs/heads/main:refs/remotes/origin/main failed: fatal: remote down"));

    // Real failing post-checkout hook leaves no folder and no worktree registration.
    let hooks = s.root.join("fail-hooks");
    fs::create_dir_all(&hooks).unwrap();
    let hook = hooks.join("post-checkout");
    fs::write(&hook, "#!/bin/sh\necho 'fatal: hook boom' >&2\nexit 1\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    }
    run_git(
        &s.main_dir,
        &["config", "core.hooksPath", hooks.to_str().unwrap()],
    );
    let wt_before = fs::read_dir(s.home.join(".airport/wt/alpha"))
        .unwrap()
        .count();
    let err = s.make_full(&SandboxRunner, &s.main_dir).unwrap_err();
    assert!(err.message.contains("git worktree add") && err.message.contains("fatal: hook boom"));
    assert_eq!(
        fs::read_dir(s.home.join(".airport/wt/alpha"))
            .unwrap()
            .count(),
        wt_before
    );
    let wt_count = run_git(&s.main_dir, &["worktree", "list", "--porcelain"])
        .lines()
        .filter(|l| l.starts_with("worktree "))
        .count();
    assert_eq!(wt_count, wt_before + 1);
    run_git(&s.main_dir, &["config", "--unset", "core.hooksPath"]);

    run_git(&s.main_dir, &["remote", "remove", "origin"]);
    assert_eq!(
        s.make_full(&SandboxRunner, &s.main_dir).unwrap().base,
        "refs/heads/main"
    );
    run_git(&s.main_dir, &["branch", "-m", "main", "master"]);
    assert_eq!(
        s.make_full(&SandboxRunner, &s.main_dir).unwrap().base,
        "refs/heads/master"
    );
    run_git(&s.main_dir, &["branch", "-m", "master", "trunk"]);
    assert!(
        s.make_full(&SandboxRunner, &s.main_dir)
            .unwrap_err()
            .message
            .contains("has no origin and no local main or master branch")
    );
}

#[test]
fn atomic_claim_resampling_and_non_eexist_failure_match_rules() {
    let s = Scratch::new("conc", false);
    let ts = "20261208-144223";
    let dir = s.home.join(".airport/wt/alpha");
    fs::create_dir_all(&dir).unwrap();

    struct RaceUuid<'a>(&'a Barrier, SeqUuid, AtomicBool);
    impl UuidGen for RaceUuid<'_> {
        fn next_uuid_v4(&self) -> String {
            if self.2.swap(false, Ordering::SeqCst) {
                self.0.wait();
            }
            self.1.next_uuid_v4()
        }
    }
    let shared = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let (env, clock, barrier) = (env_of(&[]), FixedClock(fixed_time()), Barrier::new(2));
    let (env_r, clock_r, s_r, b_r) = (&env, &clock, &s, &barrier);
    let pair: Vec<WorkingCopy> = thread::scope(|scope| {
        let handles: Vec<_> = [
            "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        ]
        .into_iter()
        .map(|fb| {
            scope.spawn(move || {
                let u = RaceUuid(b_r, SeqUuid::new(&[shared, fb]), AtomicBool::new(true));
                make_full_copy(
                    &s_r.ctx(&SandboxRunner, env_r, clock_r, &u),
                    &s_r.repo("alpha"),
                    &s_r.main_dir,
                )
                .unwrap()
            })
        })
        .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    assert_ne!(pair[0].path, pair[1].path);
    assert!(
        pair.iter()
            .any(|c| c.path == dir.join(format!("{ts}-{shared}")))
    );
    for c in &pair {
        assert_eq!(
            run_git(&c.path, &["symbolic-ref", "--short", "HEAD"]),
            c.branch
        );
    }

    let ids = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
        "33333333-3333-4333-8333-333333333333",
        "44444444-4444-4444-8444-444444444444",
    ];
    fs::create_dir(dir.join(format!("{ts}-{}", ids[0]))).unwrap();
    fs::write(dir.join(format!("{ts}-{}.patch", ids[1])), "x").unwrap();
    run_git(&s.main_dir, &["branch", &format!("wt/{ts}-{}", ids[2])]);
    let uuids = SeqUuid::new(&ids);
    let copy = make_full_copy(
        &s.ctx(&SandboxRunner, &env, &clock, &uuids),
        &s.repo("alpha"),
        &s.main_dir,
    )
    .unwrap();
    assert_eq!(copy.path, dir.join(format!("{ts}-{}", ids[3])));
    assert!(dir.join(format!("{ts}-{}", ids[0])).is_dir());
    assert_eq!(
        fs::read_to_string(dir.join(format!("{ts}-{}.patch", ids[1]))).unwrap(),
        "x"
    );
    assert_eq!(
        git_exit(
            &s.main_dir,
            &[
                "show-ref",
                "--verify",
                "--quiet",
                &format!("refs/heads/wt/{ts}-{}", ids[2])
            ]
        ),
        0
    );
    assert!(!dir.join(format!("{ts}-{}", ids[2])).exists());

    // Non-AlreadyExists claim error returns immediately with OS error code (EACCES).
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let ro_dir = s.home.join(".airport/wt/readonly-place");
        fs::create_dir_all(&ro_dir).unwrap();
        fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o500)).unwrap();
        let u = SeqUuid::new(&["55555555-5555-4555-8555-555555555555"]);
        let err = make_full_copy(
            &s.ctx(&SandboxRunner, &env, &clock, &u),
            &s.repo("readonly-place"),
            &s.main_dir,
        )
        .unwrap_err();
        fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(
            err.message.contains("cannot create working copy folder")
                && err.message.ends_with(": EACCES")
        );
    }
}
