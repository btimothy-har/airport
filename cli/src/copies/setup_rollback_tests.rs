use super::partial::make_copy_with_setup_timeout;
use super::test_support::*;
use super::*;
use crate::run::CommandRunner;
use crate::test_env::env_of;
use std::fs;
use std::path::Path;
use std::sync::Mutex;
use std::time::{Duration, Instant};

fn place_of(s: &Scratch, wt: Option<&Path>, extra: &[&str], setup: Option<&str>) -> PlaceSettings {
    PlaceSettings {
        folder: s.main_dir.to_string_lossy().into(),
        worktree_folder: wt.map(|p| p.to_string_lossy().into()),
        extra_paths: extra.iter().map(|p| (*p).into()).collect(),
        setup_command: setup.map(String::from),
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
fn setup_command_passes_six_env_vars_runs_before_branch_and_skips_post_checkout_hook() {
    let s = Scratch::new("setup-ok", true);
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
fn real_process_setup_timeout_and_real_failing_hooks_roll_back_cleanly() {
    // 1. Real-process direct-child setup_command timeout through SystemRunner.
    let s = Scratch::new("real-timeout", true);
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

    // 2. Real failing reference-transaction hook during checkout HEAD and during late update-ref.
    for (tag, pattern, expect_err) in [
        ("hook-checkout", "HEAD", "git checkout HEAD failed"),
        ("hook-ref", "^000000.* refs/heads/wt/", "git update-ref wt/"),
    ] {
        let s = Scratch::new(tag, true);
        let hooks = s.root.join("hooks");
        fs::create_dir_all(&hooks).unwrap();
        let hook = hooks.join("reference-transaction");
        fs::write(
            &hook,
            format!("#!/bin/sh\nif [ \"$1\" = prepared ] && grep -q '{pattern}'; then\n  echo 'fatal: ref hook refused' >&2\n  exit 1\nfi\n"),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }
        // Enable hooksPath after worktree add via setup_command for hook-ref, or in repo config for hook-checkout.
        let place = if tag == "hook-ref" {
            let cmd = format!("git config --worktree core.hooksPath '{}'", hooks.display());
            place_of(&s, Some(&s.wt_root), &[], Some(&cmd))
        } else {
            // Trigger during `checkout HEAD` by failing reference-transaction when symbolic/HEAD is updated after worktree add.
            // Use a failing smudge filter or post-checkout? Here `git worktree add --no-checkout` does not touch HEAD's reflog twice,
            // while `checkout HEAD` runs `reference-transaction` only if HEAD changes; use `post-checkout` via `worktree add` or `filter.fail.smudge`.
            run_git(
                &s.main_dir,
                &[
                    "config",
                    "filter.fail.smudge",
                    "echo 'fatal: smudge failed' >&2; exit 1",
                ],
            );
            run_git(&s.main_dir, &["config", "filter.fail.required", "true"]);
            fs::write(
                s.peer.join("areas/team-a/.gitattributes"),
                "a.txt filter=fail\n",
            )
            .unwrap();
            run_git(&s.peer, &["add", "areas/team-a/.gitattributes"]);
            run_git(&s.peer, &["commit", "-q", "-m", "add filter attr"]);
            run_git(&s.peer, &["push", "-q", "origin", "main"]);
            place_of(&s, Some(&s.wt_root), &[], None)
        };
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

#[test]
fn mid_flight_failures_roll_back_without_deleting_branches_and_preserve_errors() {
    let cases: &[(&str, &str, bool, Option<&str>)] = &[
        (
            "worktree_add",
            "ask the user to run `airport place set",
            false,
            None,
        ),
        (
            "sparse_checkout",
            "git sparse-checkout set failed",
            true,
            None,
        ),
        ("checkout_head", "git checkout HEAD failed", true, None),
        (
            "missing_sub",
            "does not exist on refs/remotes/origin/main",
            true,
            None,
        ),
        (
            "setup_exit",
            "the setup command failed (exit 2): boom",
            true,
            Some(
                "printf 'boom <system-prompt> <hc> \u{ff1c}system-x>\\033[31mred %0240d\\n' 0 >&2; exit 2",
            ),
        ),
        (
            "setup_timeout",
            "the setup command failed (exit 124)",
            true,
            Some("sleep 999"),
        ),
        ("rev_parse", "git rev-parse HEAD failed", true, None),
        ("symbolic_ref", "git symbolic-ref HEAD failed", true, None),
        ("update_ref", "git update-ref", true, None),
    ];
    for &(kind, expect_sub, use_wt_root, setup_cmd) in cases {
        let s = Scratch::new(kind, true);
        let tower = if kind == "missing_sub" {
            let d = s.main_dir.join("areas/untracked");
            fs::create_dir_all(&d).unwrap();
            d
        } else {
            s.main_dir.join("areas/team-a")
        };
        let place = use_wt_root.then(|| place_of(&s, Some(&s.wt_root), &[], setup_cmd));
        let seen_timeout = Mutex::new(None);
        let runner = Intercept::new(|p, a, opts| match (kind, p) {
            ("worktree_add", "git") if a.contains(&"worktree") && a.contains(&"add") => {
                Some(cmd_out(128, "", "fatal: refused\n"))
            }
            ("sparse_checkout", "git") if a.contains(&"sparse-checkout") => {
                Some(cmd_out(1, "", "fatal: sparse boom\n"))
            }
            ("checkout_head", "git") if a.contains(&"checkout") && a.contains(&"HEAD") => {
                Some(cmd_out(1, "", "fatal: checkout boom\n"))
            }
            ("setup_timeout", "/bin/sh") => {
                *seen_timeout.lock().unwrap() = opts.timeout;
                Some(cmd_out(124, "", "timed out after 600000 ms"))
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
        if kind == "setup_exit" {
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
        }
        if kind == "setup_timeout" {
            assert_eq!(
                *seen_timeout.lock().unwrap(),
                Some(Duration::from_secs(600))
            );
        }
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
    let s = Scratch::new("rb-left", true);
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

    // Create-only branch creation fails if the branch already exists and rollback never deletes it.
    let s = Scratch::new("branch-kept", true);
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
