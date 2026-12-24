use super::*;
use crate::copies::test_support::{
    FixedClock, Intercept, SandboxRunner, Scratch, commit_file, fixed_time, run_git,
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

#[test]
fn origin_fetch_reports_behind_count_and_leaves_checkout_untouched() {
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
            target_ref: "refs/remotes/origin/main".into(),
            target_sha: tip.clone(),
        }
    );

    let calls = runner.calls.lock().unwrap();
    let fetch_call = calls
        .iter()
        .find(|(prog, args, ..)| prog == "git" && args.iter().any(|a| a == "fetch"))
        .expect("expected a git fetch invocation");
    assert!(
        fetch_call.1.windows(5).any(|w| w
            == [
                "-c",
                "gc.auto=0",
                "fetch",
                "origin",
                "+refs/heads/main:refs/remotes/origin/main"
            ]),
        "unexpected fetch args: {:?}",
        fetch_call.1
    );
    assert_eq!(fetch_call.3, Some(NET_TIMEOUT));
    assert!(
        fetch_call
            .2
            .iter()
            .any(|(k, v)| k == "GIT_TERMINAL_PROMPT" && v == "0")
    );
    assert!(
        fetch_call
            .2
            .iter()
            .any(|(k, v)| k == "GIT_SSH_COMMAND" && v.contains("-o BatchMode=yes"))
    );
    drop(calls);

    let status = inspect_checkout_status(&SandboxRunner, &checkout, &target)
        .expect("inspect checkout status");
    assert_eq!(
        status,
        CheckoutStatus {
            head: head_before.clone(),
            target: tip,
            branch: "main".into(),
            behind: 2,
        }
    );
    assert_eq!(
        read_checkout_head(&SandboxRunner, &checkout),
        Some(head_before.clone())
    );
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
fn origin_without_symbolic_head_uses_ls_remote_symref() {
    let s = Scratch::new("ctrl-fetch-symref");
    run_git(
        &s.main_dir,
        &["symbolic-ref", "-d", "refs/remotes/origin/HEAD"],
    );

    let tip = commit_file(&s.peer, "next.txt", "next\n");
    run_git(&s.peer, &["push", "-q", "origin", "main"]);

    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    let target = fetch_default_branch(&ctx, &s.repo("app")).expect("fetch via ls-remote");

    assert_eq!(
        target,
        DefaultBranchTarget {
            branch: "main".into(),
            target_ref: "refs/remotes/origin/main".into(),
            target_sha: tip,
        }
    );
}

#[test]
fn broken_origin_fails_closed() {
    let s = Scratch::new("ctrl-fetch-broken");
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
    let err = fetch_default_branch(&ctx, &s.repo("app")).expect_err("broken origin must fail");
    assert!(
        err.message.contains("git fetch origin"),
        "unexpected error: {}",
        err.message
    );
    assert_eq!(
        read_checkout_head(&SandboxRunner, &s.root.join("missing-checkout")),
        None
    );
}

#[test]
fn no_origin_resolves_local_main_and_master_without_fetch() {
    for branch_name in ["main", "master"] {
        let s = Scratch::new(&format!("ctrl-fetch-local-{branch_name}"));
        run_git(&s.main_dir, &["remote", "remove", "origin"]);
        if branch_name == "master" {
            run_git(&s.main_dir, &["branch", "-m", "main", "master"]);
        }

        let checkout = make_checkout(&s, &format!("tw_local_{branch_name}"));
        let head_before = run_git(&checkout, &["rev-parse", "HEAD"]);
        let tip = commit_file(&s.main_dir, "local.txt", "local\n");

        let runner = Intercept::new(|_, _, _| None);
        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        let ctx = s.ctx(&runner, &env, &clock, &RandomUuid);

        let target =
            fetch_default_branch(&ctx, &s.repo("app")).expect("resolve local default branch");
        assert_eq!(
            target,
            DefaultBranchTarget {
                branch: branch_name.into(),
                target_ref: format!("refs/heads/{branch_name}"),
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
                behind: 1,
            }
        );
    }

    let s = Scratch::new("ctrl-fetch-local-none");
    run_git(&s.main_dir, &["remote", "remove", "origin"]);
    run_git(&s.main_dir, &["branch", "-m", "main", "dev"]);
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    assert!(fetch_default_branch(&ctx, &s.repo("app")).is_err());
}

#[test]
fn fetch_default_branch_serializes_with_checkout_creation_on_same_repo() {
    use crate::run::RunOptions;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Mutex, mpsc};
    use std::thread;
    use std::time::Duration;

    let repo_a = Scratch::new("ctrl-fetch-lock-a");
    let repo_b = Scratch::new("ctrl-fetch-lock-b");
    #[cfg(unix)]
    let link_a = {
        let link = repo_a.home.join("repo-a-link");
        std::os::unix::fs::symlink(&repo_a.main_dir, &link).unwrap();
        link
    };
    #[cfg(not(unix))]
    let link_a = repo_a.main_dir.clone();

    let ((f1_tx, f1_rx), (f2_tx, f2_rx), (go_tx, go_rx)) =
        (mpsc::channel(), mpsc::channel(), mpsc::channel());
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
    let runner = Intercept::new(|p, a, opts| {
        if p != "git" || !a.contains(&"fetch") {
            return None;
        }
        let idx = fetches.fetch_add(1, Ordering::SeqCst);
        max_active.fetch_max(active.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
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
            RunOptions {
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

    let a = repo_a.repo("app");
    let a_link = Repo {
        main: link_a,
        label: "app".into(),
    };
    thread::scope(|s| {
        let t1 = s.spawn(|| {
            let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
            fetch_default_branch(&repo_a.ctx(&runner, &env, &clock, &RandomUuid), &a).unwrap()
        });
        f1_rx.recv_timeout(Duration::from_secs(5)).unwrap();

        let (env_b, clock_b) = (env_of(&[]), FixedClock(fixed_time()));
        let b = repo_b.repo("web");
        assert_eq!(
            fetch_default_branch(
                &repo_b.ctx(&SandboxRunner, &env_b, &clock_b, &RandomUuid),
                &b
            )
            .unwrap()
            .branch,
            "main"
        );

        let t2 = s.spawn(|| {
            let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
            let ctx = repo_a.ctx(&runner, &env, &clock, &RandomUuid);
            let opts = ServerCopyOptions {
                tower_dir: &repo_a.main_dir,
                place: None,
            };
            make_controller_checkout(&ctx, &a_link, "tw_lock_test", opts).unwrap()
        });
        assert!(
            f2_rx.recv_timeout(Duration::from_millis(80)).is_err(),
            "checkout creation on the same repo must wait for active fetch_default_branch"
        );
        go_tx.send(()).unwrap();
        f2_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(t1.join().unwrap().branch, "main");
        assert!(t2.join().unwrap().path.join(".git").is_file());
    });
    assert_eq!(
        (
            fetches.load(Ordering::SeqCst),
            max_active.load(Ordering::SeqCst)
        ),
        (2, 1)
    );
}
