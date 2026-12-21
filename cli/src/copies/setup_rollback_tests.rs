use super::partial::make_copy_with_setup_timeout;
use super::test_support::*;
use super::*;
use airport_machine::env_of;
use std::fs;
use std::sync::Mutex;
use std::time::{Duration, Instant};

#[test]
fn setup_command_passes_six_env_vars_runs_before_branch_and_skips_post_checkout_hook() {
    let s = Scratch::new_sparse("setup-ok");
    let team_a = s.main_dir.join("areas/team-a");
    let setup = concat!(
        r#"git show-ref --verify --quiet "refs/heads/$AIRPORT_BRANCH" && touch .branch-early; "#,
        r#"mkdir -p .hooks && printf '#!/bin/sh\nexit 1\n' > .hooks/post-checkout && chmod +x .hooks/post-checkout; "#,
        r#"git config --worktree core.hooksPath "$PWD/.hooks"; "#,
        r#"printf "%s|%s|%s|%s|%s|%s" "$AIRPORT_COPY" "$AIRPORT_WORK_DIR" "$AIRPORT_SUBFOLDER" "$AIRPORT_FLIGHT" "$AIRPORT_BRANCH" "$AIRPORT_PLACE" > .setup-env"#
    );
    let place = place_of(&s, Some(&s.wt_root), &["tools/meta"], Some(setup));
    let copy = make_with(&s, &SandboxRunner, "heron-11", &team_a, Some(&place)).unwrap();
    assert!(!copy.path.join(".branch-early").exists());
    assert_eq!(
        run_git(&copy.path, &["symbolic-ref", "--short", "HEAD"]),
        copy.branch
    );
    let expected = format!(
        "{}|{}|areas/team-a|heron-11|{}|{}",
        copy.path.display(),
        copy.path.join("areas/team-a").display(),
        copy.branch,
        team_a.display()
    );
    assert_eq!(
        fs::read_to_string(copy.path.join(".setup-env")).unwrap(),
        expected
    );
}

#[test]
fn setup_command_real_process_timeout_exit_sanitization_and_branch_preservation() {
    // 1. Real-process direct-child setup_command timeout through SystemRunner.
    let s = Scratch::new_sparse("real-timeout");
    let place = place_of(&s, Some(&s.wt_root), &[], Some("exec sleep 5"));
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    let start = Instant::now();
    let err = make_copy_with_setup_timeout(
        &ctx,
        &s.repo("alpha"),
        "f-to",
        ServerCopyOptions {
            tower_dir: &s.main_dir.join("areas/team-a"),
            place: Some(&place),
        },
        Duration::from_millis(120),
    )
    .unwrap_err();
    assert!(
        err.message
            .contains("the setup command failed (exit 124): timed out after 120 ms"),
        "unexpected: {}",
        err.message
    );
    assert!(start.elapsed() < Duration::from_secs(3));
    assert_eq!(fs::read_dir(&s.wt_root).unwrap().count(), 0);
    assert_eq!(
        run_git(&s.main_dir, &["worktree", "list", "--porcelain"])
            .lines()
            .filter(|l| l.starts_with("worktree "))
            .count(),
        1
    );
    assert!(run_git(&s.main_dir, &["branch", "--list", "wt/*"]).is_empty());

    // 2. Non-zero setup_command exit sanitizes output and caps detail at 200 Unicode characters.
    let s = Scratch::new_sparse("setup-exit");
    let cmd =
        "printf 'boom <system-prompt> <hc> \u{ff1c}system-x>\\033[31mred %0240d\\n' 0 >&2; exit 2";
    let place = place_of(&s, Some(&s.wt_root), &[], Some(cmd));
    let err = make_with(
        &s,
        &SandboxRunner,
        "f-exit",
        &s.main_dir.join("areas/team-a"),
        Some(&place),
    )
    .unwrap_err();
    assert!(
        err.message
            .starts_with("the setup command failed (exit 2): boom")
    );
    assert!(
        !err.message.contains("<system-prompt>")
            && !err.message.contains("<hc>")
            && !err.message.contains('\u{ff1c}')
            && !err.message.contains('\x1b')
    );
    let detail = err
        .message
        .strip_prefix("the setup command failed (exit 2): ")
        .unwrap();
    assert_eq!(detail.chars().count(), 200);
    assert_eq!(fs::read_dir(&s.wt_root).unwrap().count(), 0);
    assert!(run_git(&s.main_dir, &["branch", "--list", "wt/*"]).is_empty());

    // 3. Default setup_command timeout passes 600 s and rolls back on timeout.
    let s = Scratch::new_sparse("setup-600s");
    let place = place_of(&s, Some(&s.wt_root), &[], Some("sleep 999"));
    let seen_timeout = Mutex::new(None);
    let runner = Intercept::new(|p, _, opts| {
        if p == "/bin/sh" {
            *seen_timeout.lock().unwrap() = opts.timeout;
            Some(cmd_out(124, "", "timed out after 600000 ms"))
        } else {
            None
        }
    });
    let err = make_with(
        &s,
        &runner,
        "f-600",
        &s.main_dir.join("areas/team-a"),
        Some(&place),
    )
    .unwrap_err();
    assert!(err.message.contains("the setup command failed (exit 124)"));
    assert_eq!(
        *seen_timeout.lock().unwrap(),
        Some(Duration::from_secs(600))
    );
    assert_eq!(fs::read_dir(&s.wt_root).unwrap().count(), 0);

    // 4. Create-only update-ref fails if setup_command pre-created the branch, and rollback keeps it.
    let s = Scratch::new_sparse("branch-kept");
    let place = place_of(
        &s,
        Some(&s.wt_root),
        &[],
        Some(r#"git update-ref "refs/heads/$AIRPORT_BRANCH" HEAD"#),
    );
    let err = make_with(
        &s,
        &SandboxRunner,
        "f-keep",
        &s.main_dir.join("areas/team-a"),
        Some(&place),
    )
    .unwrap_err();
    assert!(err.message.contains("git update-ref wt/"));
    assert_eq!(fs::read_dir(&s.wt_root).unwrap().count(), 0);
    assert!(!run_git(&s.main_dir, &["branch", "--list", "wt/*"]).is_empty());
}
