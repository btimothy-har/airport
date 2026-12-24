use super::*;
use crate::copies::test_support::{
    FixedClock, Intercept, SandboxRunner, Scratch, cmd_out, fixed_time, git_exit, place_of, run_git,
};
use crate::copies::{PlaceSettings, RandomUuid, make_copy, make_full_copy};
use crate::host::env_of;
use crate::run::CommandRunner;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::Instant;

fn make_ctrl_with(
    s: &Scratch,
    runner: &dyn CommandRunner,
    tower_id: &str,
    tower_dir: &Path,
    place: Option<&PlaceSettings>,
) -> Result<ControllerCheckout, CopyError> {
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    make_controller_checkout(
        &s.ctx(runner, &env, &clock, &RandomUuid),
        &s.repo("app"),
        tower_id,
        ServerCopyOptions { tower_dir, place },
    )
}

fn make_ctrl(
    s: &Scratch,
    tower_id: &str,
    tower_dir: &Path,
    place: Option<&PlaceSettings>,
) -> Result<ControllerCheckout, CopyError> {
    make_ctrl_with(s, &SandboxRunner, tower_id, tower_dir, place)
}

fn worktree_paths(repo_main: &Path) -> Vec<PathBuf> {
    run_git(repo_main, &["worktree", "list", "--porcelain"])
        .lines()
        .filter_map(|line| line.strip_prefix("worktree "))
        .map(|p| real(Path::new(p)))
        .collect()
}

#[test]
fn fresh_checkout_and_invalid_tower_ids() {
    let s = Scratch::new("ctrl-fresh");
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    let repo = s.repo("app");
    let opts = ServerCopyOptions {
        tower_dir: &s.main_dir,
        place: None,
    };
    for bad in ["", "../escape", "a/b", "a\\b", "tw.1", "tw 1", "tw\n1"] {
        assert!(controller_checkout_path(&ctx, &repo, bad, &opts).is_err());
        assert!(make_controller_checkout(&ctx, &repo, bad, opts).is_err());
    }
    let expected = s
        .home
        .join(".airport/wt/app/controller-tw_1111222233334444");
    assert_eq!(
        controller_checkout_path(&ctx, &repo, "tw_1111222233334444", &opts).unwrap(),
        expected
    );
    let checkout = make_ctrl(&s, "tw_1111222233334444", &s.main_dir, None).unwrap();
    assert_eq!(checkout.path, expected);
    assert_ne!(checkout.path, s.main_dir);
    assert_eq!(checkout.subfolder, None);
    assert_eq!(checkout.base, "refs/remotes/origin/main");
    assert_eq!(
        run_git(&checkout.path, &["rev-parse", "HEAD"]),
        run_git(&s.origin, &["rev-parse", "refs/heads/main"])
    );
    assert_ne!(git_exit(&checkout.path, &["symbolic-ref", "-q", "HEAD"]), 0);
    assert_eq!(
        run_git(
            &s.main_dir,
            &["for-each-ref", "--format=%(refname:short)", "refs/heads"]
        ),
        "main"
    );
    assert_eq!(run_git(&checkout.path, &["status", "--porcelain"]), "");
    assert_eq!(
        check_controller_checkout(&ctx, &repo, &checkout.path).unwrap(),
        ControllerCheckoutState::Complete
    );
}

#[test]
fn folder_settings_sparse_setup_env_and_absent_subfolder_fallback() {
    let s = Scratch::new_sparse("ctrl-settings");
    run_git(
        &s.main_dir,
        &["config", "extensions.worktreeConfig", "true"],
    );
    let setup = "cat >/dev/null && printf '%s|%s|%s|%s|%s|%s' \"$AIRPORT_ROLE\" \"$AIRPORT_TOWER\" \"${AIRPORT_FLIGHT-UNSET}\" \"${AIRPORT_BRANCH-UNSET}\" \"$AIRPORT_SUBFOLDER\" \"$GIT_TERMINAL_PROMPT\" > .setup-ran";
    let place = place_of(&s, Some(&s.wt_root), &["tools/meta"], Some(setup));
    let sub = s.main_dir.join("areas/team-a");
    let runner = Intercept::new(|_, _, _| None);

    let checkout = make_ctrl_with(&s, &runner, "tw_sparse", &sub, Some(&place)).unwrap();
    assert_eq!(checkout.path, s.wt_root.join("controller-tw_sparse"));
    assert_eq!(checkout.subfolder, Some("areas/team-a".into()));
    assert!(checkout.path.join("areas/team-a/a.txt").is_file());
    assert!(checkout.path.join("tools/meta/cfg.yml").is_file());
    assert!(!checkout.path.join("areas/team-b/b.txt").exists());
    assert_eq!(
        fs::read_to_string(checkout.path.join(".setup-ran")).unwrap(),
        "controller|tw_sparse|UNSET|UNSET|areas/team-a|0"
    );
    let calls = runner.calls.lock().unwrap();
    let (_, _, setup_env, _) = calls.iter().find(|(p, ..)| p == "/bin/sh").unwrap();
    assert!(
        setup_env
            .iter()
            .any(|(k, v)| k == "AIRPORT_ROLE" && v == "controller")
    );
    assert!(
        setup_env
            .iter()
            .any(|(k, v)| k == "AIRPORT_TOWER" && v == "tw_sparse")
    );
    assert!(!setup_env.iter().any(|(k, _)| k == "AIRPORT_FLIGHT"));
    assert!(!setup_env.iter().any(|(k, _)| k == "AIRPORT_BRANCH"));
    assert_ne!(git_exit(&checkout.path, &["symbolic-ref", "-q", "HEAD"]), 0);

    let s2 = Scratch::new("ctrl-absent-sub");
    let untracked = s2.main_dir.join("untracked-sub");
    fs::create_dir_all(&untracked).unwrap();
    let place2 = place_of(
        &s2,
        None,
        &[],
        Some("printf '%s' \"$AIRPORT_WORK_DIR\" > .work-dir"),
    );
    let c2 = make_ctrl(&s2, "tw_sub", &untracked, Some(&place2)).unwrap();
    assert_eq!(c2.subfolder, None);
    assert_eq!(
        fs::read_to_string(c2.path.join(".work-dir")).unwrap(),
        c2.path.display().to_string()
    );
}

#[test]
fn fetch_failure_setup_failure_and_setup_timeout_roll_back() {
    let s = Scratch::new("ctrl-fail");
    let place = place_of(&s, Some(&s.wt_root), &[], Some("exit 7"));
    let err = make_ctrl(&s, "tw_bad_setup", &s.main_dir, Some(&place)).unwrap_err();
    assert!(err.message.contains("exit 7"), "got: {}", err.message);
    assert!(!s.wt_root.join("controller-tw_bad_setup").exists());
    assert_eq!(worktree_paths(&s.main_dir), vec![real(&s.main_dir)]);

    let place_to = place_of(&s, Some(&s.wt_root), &[], Some("exec sleep 5"));
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    let repo = s.repo("app");
    let start = Instant::now();
    let err = make_controller_checkout_with_setup_timeout(
        &ctx,
        &repo,
        "tw_timeout",
        ServerCopyOptions {
            tower_dir: &s.main_dir,
            place: Some(&place_to),
        },
        Duration::from_millis(120),
    )
    .unwrap_err();
    assert!(
        err.message
            .contains("the setup command failed (exit 124): timed out after 120 ms"),
        "got: {}",
        err.message
    );
    assert!(start.elapsed() < Duration::from_secs(3));
    let to_path = s.wt_root.join("controller-tw_timeout");
    assert!(!to_path.exists());
    assert_eq!(
        check_controller_checkout(&ctx, &repo, &to_path).unwrap(),
        ControllerCheckoutState::Missing
    );

    run_git(
        &s.main_dir,
        &[
            "remote",
            "set-url",
            "origin",
            "file:///nonexistent-remote-path",
        ],
    );
    let err = make_ctrl(&s, "tw_fetch", &s.main_dir, None).unwrap_err();
    assert!(err.message.contains("git fetch"), "got: {}", err.message);
    assert!(!s.home.join(".airport/wt/app/controller-tw_fetch").exists());
    assert_eq!(worktree_paths(&s.main_dir), vec![real(&s.main_dir)]);
}

#[test]
fn check_states_incomplete_recovery_complete_preservation_and_refusals() {
    let s = Scratch::new("ctrl-states");
    let other = Scratch::new("ctrl-other");
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    let repo = s.repo("app");
    let place = place_of(&s, Some(&s.wt_root), &[], None);

    assert_eq!(
        check_controller_checkout(&ctx, &repo, &s.wt_root.join("controller-missing")).unwrap(),
        ControllerCheckoutState::Missing
    );

    let checkout = make_ctrl(&s, "tw_ok", &s.main_dir, Some(&place)).unwrap();
    assert_eq!(
        check_controller_checkout(&ctx, &repo, &checkout.path).unwrap(),
        ControllerCheckoutState::Complete
    );
    fs::write(checkout.path.join("notes.txt"), "uncommitted").unwrap();
    assert!(make_ctrl(&s, "tw_ok", &s.main_dir, Some(&place)).is_err());
    assert_eq!(
        fs::read_to_string(checkout.path.join("notes.txt")).unwrap(),
        "uncommitted"
    );

    let half = s.wt_root.join("controller-tw_half");
    run_git(
        &s.main_dir,
        &[
            "worktree",
            "add",
            "--detach",
            half.to_str().unwrap(),
            "refs/remotes/origin/main",
        ],
    );
    assert_eq!(
        check_controller_checkout(&ctx, &repo, &half).unwrap(),
        ControllerCheckoutState::Incomplete
    );
    let remade = make_ctrl(&s, "tw_half", &s.main_dir, Some(&place)).unwrap();
    assert_eq!(remade.path, half);
    assert_eq!(
        check_controller_checkout(&ctx, &repo, &remade.path).unwrap(),
        ControllerCheckoutState::Complete
    );

    let plain = s.wt_root.join("controller-plain");
    fs::create_dir_all(&plain).unwrap();
    fs::write(plain.join("keep.txt"), "keep").unwrap();
    assert!(check_controller_checkout(&ctx, &repo, &plain).is_err());
    assert!(make_ctrl(&s, "plain", &s.main_dir, Some(&place)).is_err());
    assert_eq!(fs::read_to_string(plain.join("keep.txt")).unwrap(), "keep");

    let file = s.wt_root.join("controller-file");
    fs::write(&file, "data").unwrap();
    assert!(check_controller_checkout(&ctx, &repo, &file).is_err());
    assert!(check_controller_checkout(&ctx, &repo, &s.main_dir).is_err());
    let other_place = place_of(&other, Some(&other.wt_root), &[], None);
    let other_wt = make_ctrl(&other, "tw_other", &other.main_dir, Some(&other_place)).unwrap();
    assert!(check_controller_checkout(&ctx, &repo, &other_wt.path).is_err());
    #[cfg(unix)]
    {
        let link = s.wt_root.join("controller-link");
        std::os::unix::fs::symlink(&checkout.path, &link).unwrap();
        assert!(check_controller_checkout(&ctx, &repo, &link).is_err());
        let gitlink = s.wt_root.join("controller-gitlink");
        fs::create_dir_all(&gitlink).unwrap();
        std::os::unix::fs::symlink(checkout.path.join(".git"), gitlink.join(".git")).unwrap();
        assert!(check_controller_checkout(&ctx, &repo, &gitlink).is_err());
    }
}

#[test]
fn abort_removal_guards_non_controller_paths_and_returns_leftover() {
    let s = Scratch::new("ctrl-abort");
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    let repo = s.repo("app");
    let place = place_of(&s, Some(&s.wt_root), &[], None);
    let opts = ServerCopyOptions {
        tower_dir: &s.main_dir,
        place: Some(&place),
    };

    let checkout = make_ctrl(&s, "tw_abort", &s.main_dir, Some(&place)).unwrap();
    assert_eq!(
        remove_controller_checkout_on_abort(&ctx, &repo, "tw_abort", opts).unwrap(),
        ""
    );
    assert!(!checkout.path.exists());
    assert_eq!(worktree_paths(&s.main_dir), vec![real(&s.main_dir)]);

    let plain = s.wt_root.join("controller-tw_plain");
    fs::create_dir_all(&plain).unwrap();
    fs::write(plain.join("keep.txt"), "keep").unwrap();
    assert!(remove_controller_checkout_on_abort(&ctx, &repo, "tw_plain", opts).is_err());
    assert_eq!(fs::read_to_string(plain.join("keep.txt")).unwrap(), "keep");

    let flight = make_full_copy(&ctx, &repo, &s.main_dir).unwrap();
    fs::write(flight.path.join("work.txt"), "flight-work").unwrap();
    let flight_name = flight.path.file_name().unwrap().to_string_lossy();
    let def_opts = ServerCopyOptions {
        tower_dir: &s.main_dir,
        place: None,
    };
    assert!(remove_controller_checkout_on_abort(&ctx, &repo, &flight_name, def_opts).is_err());
    assert_eq!(
        fs::read_to_string(flight.path.join("work.txt")).unwrap(),
        "flight-work"
    );
    #[cfg(unix)]
    {
        let link = s.wt_root.join("controller-tw_sym");
        std::os::unix::fs::symlink(&flight.path, &link).unwrap();
        assert!(remove_controller_checkout_on_abort(&ctx, &repo, "tw_sym", opts).is_err());
        assert!(fs::symlink_metadata(&link).is_ok());
        assert_eq!(
            fs::read_to_string(flight.path.join("work.txt")).unwrap(),
            "flight-work"
        );
    }

    let stuck = make_ctrl(&s, "tw_stuck", &s.main_dir, Some(&place)).unwrap();
    let fail_rm = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"worktree") && a.contains(&"remove"))
            .then(|| cmd_out(1, "", "fatal: busy"))
    });
    let fail_ctx = s.ctx(&fail_rm, &env, &clock, &RandomUuid);
    let leftover = remove_controller_checkout_on_abort(&fail_ctx, &repo, "tw_stuck", opts).unwrap();
    assert!(
        leftover.contains("worktree registration"),
        "got: {leftover:?}"
    );
    assert!(!stuck.path.exists());
}

#[test]
fn atomic_claim_stale_prune_and_fetch_lock_serialization() {
    let s = Scratch::new("ctrl-concurrency");
    let place = place_of(&s, Some(&s.wt_root), &[], None);
    let first = make_ctrl(&s, "tw_prune", &s.main_dir, Some(&place)).unwrap();
    fs::remove_dir_all(&first.path).unwrap();
    let second = make_ctrl(&s, "tw_prune", &s.main_dir, Some(&place)).unwrap();
    assert_eq!(second.path, first.path);
    assert!(second.path.join("a.txt").is_file());

    let (ent_tx, ent_rx) = mpsc::channel();
    let (rel_tx, rel_rx) = mpsc::channel();
    let (ent_tx, rel_rx) = (Mutex::new(Some(ent_tx)), Mutex::new(Some(rel_rx)));
    let pause_add = Intercept::new(|p, a, _| {
        if p == "git" && a.contains(&"worktree") && a.contains(&"add") {
            if let Some(tx) = ent_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            if let Some(rx) = rel_rx.lock().unwrap().take() {
                let _ = rx.recv();
            }
        }
        None
    });
    thread::scope(|scope| {
        let winner =
            scope.spawn(|| make_ctrl_with(&s, &pause_add, "tw_race", &s.main_dir, Some(&place)));
        ent_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert!(make_ctrl(&s, "tw_race", &s.main_dir, Some(&place)).is_err());
        assert!(s.wt_root.join("controller-tw_race").is_dir());
        rel_tx.send(()).unwrap();
        let checkout = winner.join().unwrap().unwrap();
        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
        assert_eq!(
            check_controller_checkout(&ctx, &s.repo("app"), &checkout.path).unwrap(),
            ControllerCheckoutState::Complete
        );
    });

    let (f1_tx, f1_rx) = mpsc::channel();
    let (f2_tx, f2_rx) = mpsc::channel();
    let (go_tx, go_rx) = mpsc::channel();
    let (f1_tx, f2_tx, go_rx) = (
        Mutex::new(Some(f1_tx)),
        Mutex::new(Some(f2_tx)),
        Mutex::new(Some(go_rx)),
    );
    let (active, max_active, fetches) = (
        AtomicUsize::new(0),
        AtomicUsize::new(0),
        AtomicUsize::new(0),
    );
    let blocking_fetch = Intercept::new(|p, a, opts| {
        if p != "git" || !a.contains(&"fetch") {
            return None;
        }
        let idx = fetches.fetch_add(1, Ordering::SeqCst);
        let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
        max_active.fetch_max(cur, Ordering::SeqCst);
        if idx == 0 {
            if let Some(tx) = f1_tx.lock().unwrap().take() {
                let _ = tx.send(());
            }
            if let Some(rx) = go_rx.lock().unwrap().take() {
                let _ = rx.recv();
            }
        } else if let Some(tx) = f2_tx.lock().unwrap().take() {
            let _ = tx.send(());
        }
        let out = SandboxRunner.run(
            p,
            a,
            crate::run::RunOptions {
                cwd: opts.cwd,
                env: opts.env,
                env_remove: opts.env_remove,
                timeout: opts.timeout,
                stdin_file: opts.stdin_file,
            },
        );
        active.fetch_sub(1, Ordering::SeqCst);
        Some(out)
    });
    thread::scope(|scope| {
        let t1 = scope.spawn(|| {
            make_ctrl_with(&s, &blocking_fetch, "tw_lock", &s.main_dir, Some(&place)).unwrap()
        });
        f1_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        let t2 = scope.spawn(|| {
            let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
            make_copy(
                &s.ctx(&blocking_fetch, &env, &clock, &RandomUuid),
                &s.repo("app"),
                "heron-1",
                ServerCopyOptions {
                    tower_dir: &s.main_dir,
                    place: None,
                },
            )
            .unwrap()
        });
        assert!(
            f2_rx.recv_timeout(Duration::from_millis(80)).is_err(),
            "second fetch must wait while first fetch holds the repo fetch lock"
        );
        go_tx.send(()).unwrap();
        f2_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        t1.join().unwrap();
        t2.join().unwrap();
    });
    assert_eq!(fetches.load(Ordering::SeqCst), 2);
    assert_eq!(max_active.load(Ordering::SeqCst), 1);
}
