use super::*;
use crate::run::{CommandOutput, CommandRunner, RunOptions, SystemRunner};
use crate::test_env::env_of;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct FixedClock(SystemTime);
impl Clock for FixedClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, _: Duration) {}
    fn now_system(&self) -> SystemTime {
        self.0
    }
}

struct Sandbox;
impl CommandRunner for Sandbox {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        let mut env = options.env.to_vec();
        env.push(("GIT_CONFIG_NOSYSTEM", "1".into()));
        env.push(("GIT_CONFIG_GLOBAL", "/dev/null".into()));
        let opts = RunOptions {
            cwd: options.cwd,
            env: &env,
            timeout: options.timeout,
        };
        SystemRunner.run(program, args, opts)
    }
}

struct Intercept<F> {
    calls: Mutex<Vec<(String, Vec<String>)>>,
    hook: F,
}
impl<F: Fn(&str, &[&str], &RunOptions<'_>) -> Option<CommandOutput> + Send + Sync> Intercept<F> {
    fn new(hook: F) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            hook,
        }
    }
    fn git_calls(&self) -> Vec<Vec<String>> {
        let g = self.calls.lock().unwrap();
        g.iter()
            .filter(|(p, _)| p == "git")
            .map(|(_, a)| a.clone())
            .collect()
    }
}
impl<F: Fn(&str, &[&str], &RunOptions<'_>) -> Option<CommandOutput> + Send + Sync> CommandRunner
    for Intercept<F>
{
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        self.calls
            .lock()
            .unwrap()
            .push((program.into(), args.iter().map(|s| (*s).into()).collect()));
        (self.hook)(program, args, &options).unwrap_or_else(|| Sandbox.run(program, args, options))
    }
}

fn fail_out(code: i32, stderr: &str) -> Option<CommandOutput> {
    Some(CommandOutput {
        code,
        stdout: String::new(),
        stderr: stderr.into(),
    })
}

fn run_git(cwd: &Path, args: &[&str]) -> String {
    let mut full = vec![
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "-c",
        "commit.gpgsign=false",
    ];
    full.extend_from_slice(args);
    let opts = RunOptions {
        cwd: Some(cwd),
        ..Default::default()
    };
    let out = Sandbox.run("git", &full, opts);
    assert_eq!(out.code, 0, "git {args:?}: {}", out.stderr);
    out.stdout.trim().to_string()
}

fn git_exit(cwd: &Path, args: &[&str]) -> i32 {
    Sandbox
        .run(
            "git",
            args,
            RunOptions {
                cwd: Some(cwd),
                ..Default::default()
            },
        )
        .code
}

struct SparseScratch {
    root: PathBuf,
    home: PathBuf,
    main_dir: PathBuf,
    wt_root: PathBuf,
    tip: String,
}
impl Drop for SparseScratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}
impl SparseScratch {
    fn new(tag: &str, sparse: bool) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let raw = std::env::temp_dir().join(format!(
            "airport-partial-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&raw).unwrap();
        let root = fs::canonicalize(&raw).unwrap();
        let (home, origin, seed, main_dir, wt_root) = (
            root.join("home"),
            root.join("origin.git"),
            root.join("seed"),
            root.join("repo"),
            root.join("wt-root"),
        );
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&wt_root).unwrap();
        let (o, sd, m) = (
            origin.to_str().unwrap(),
            seed.to_str().unwrap(),
            main_dir.to_str().unwrap(),
        );
        run_git(&root, &["init", "-q", "--bare", "-b", "main", o]);
        run_git(&root, &["clone", "-q", o, sd]);
        for rel in ["areas/team-a", "areas/team-b", "tools/meta"] {
            fs::create_dir_all(seed.join(rel)).unwrap();
        }
        fs::write(seed.join("README.md"), "root\n").unwrap();
        fs::write(seed.join("areas/team-a/a.txt"), "a\n").unwrap();
        fs::write(seed.join("areas/team-b/b.txt"), "b\n").unwrap();
        fs::write(seed.join("tools/meta/cfg.yml"), "ok: true\n").unwrap();
        run_git(&seed, &["add", "-A"]);
        run_git(&seed, &["commit", "-q", "-m", "initial"]);
        run_git(&seed, &["push", "-q", "origin", "main"]);
        let tip = run_git(&seed, &["rev-parse", "HEAD"]);
        if sparse {
            run_git(&root, &["clone", "-q", "--no-checkout", o, m]);
            run_git(&main_dir, &["sparse-checkout", "init", "--cone"]);
            run_git(
                &main_dir,
                &[
                    "sparse-checkout",
                    "set",
                    "areas/team-a",
                    "areas/team-b",
                    "tools/meta",
                ],
            );
            run_git(&main_dir, &["checkout", "-q", "main"]);
        } else {
            run_git(&root, &["clone", "-q", o, m]);
        }
        Self {
            root,
            home,
            main_dir,
            wt_root,
            tip,
        }
    }

    fn repo(&self) -> Repo {
        Repo {
            main: self.main_dir.clone(),
            label: "repo".into(),
        }
    }

    fn place(&self, wt: Option<&Path>, extra: &[&str], setup: Option<&str>) -> PlaceSettings {
        PlaceSettings {
            folder: self.main_dir.to_string_lossy().into(),
            worktree_folder: wt.map(|p| p.to_string_lossy().into()),
            extra_paths: extra.iter().map(|s| (*s).into()).collect(),
            setup_command: setup.map(String::from),
            updated_at: 1,
        }
    }

    fn make(
        &self,
        runner: &dyn CommandRunner,
        flight: &str,
        tower: &Path,
        place: Option<&PlaceSettings>,
    ) -> Result<WorkingCopy, AirportError> {
        let (env, clock) = (
            env_of(&[]),
            FixedClock(UNIX_EPOCH + Duration::from_secs(1_796_740_943)),
        );
        let ctx = CopyContext {
            runner,
            env: &env,
            clock: &clock,
            uuid: &RandomUuid,
            user_home: self.home.clone(),
            shell: "/bin/sh".into(),
        };
        make_copy(
            &ctx,
            &self.repo(),
            flight,
            ServerCopyOptions {
                tower_dir: tower,
                place,
            },
        )
    }
}

#[test]
fn plain_full_copy_uses_fast_worktree_add_path() {
    let s = SparseScratch::new("fast", false);
    let runner = Intercept::new(|_, _, _| None);
    let copy = s.make(&runner, "heron-9", &s.main_dir, None).unwrap();
    assert_eq!(copy.kind, WorkingCopyKind::Full);
    assert!(
        runner
            .git_calls()
            .iter()
            .any(|a| a.contains(&"-b".into()) && !a.contains(&"--detach".into()))
    );
}

#[test]
fn configured_full_copy_resolves_symlink_and_creates_branch_last_without_hooks() {
    let s = SparseScratch::new("cfgfull", false);
    let link = s.root.join("wt-link");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&s.wt_root, &link).unwrap();
    let setup = concat!(
        r#"git show-ref --verify --quiet "refs/heads/$AIRPORT_BRANCH" && touch .branch-early; "#,
        r#"mkdir -p .hooks && printf '#!/bin/sh\nexit 1\n' > .hooks/post-checkout && chmod +x .hooks/post-checkout; "#,
        r#"git config --worktree core.hooksPath "$PWD/.hooks" || git config core.hooksPath "$PWD/.hooks"; "#,
        r#"echo "$AIRPORT_FLIGHT:$AIRPORT_COPY" > .setup-ran"#
    );
    let place = s.place(Some(&link), &[], Some(setup));
    let copy = s
        .make(&Sandbox, "heron-10", &s.main_dir, Some(&place))
        .unwrap();
    assert_eq!(
        (copy.kind, copy.subfolder.as_deref()),
        (WorkingCopyKind::Full, None)
    );
    assert_eq!(copy.path.parent().unwrap(), s.wt_root.as_path());
    assert!(!copy.path.join(".branch-early").exists());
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
    assert_eq!(
        fs::read_to_string(copy.path.join(".setup-ran"))
            .unwrap()
            .trim(),
        format!("heron-10:{}", copy.path.display())
    );
}

#[test]
fn partial_copy_limits_cone_passes_six_env_vars_and_saves_outside_cone_files_on_close() {
    let s = SparseScratch::new("partial", true);
    let team_a = s.main_dir.join("areas/team-a");
    let cmd = r#"printf "%s|%s|%s|%s|%s|%s" "$AIRPORT_COPY" "$AIRPORT_WORK_DIR" "$AIRPORT_SUBFOLDER" "$AIRPORT_FLIGHT" "$AIRPORT_BRANCH" "$AIRPORT_PLACE" > .setup-env"#;
    let place = s.place(Some(&s.wt_root), &["tools/meta"], Some(cmd));
    let runner = Intercept::new(|_, _, _| None);
    let copy = s.make(&runner, "heron-11", &team_a, Some(&place)).unwrap();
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
    let expected_env = format!(
        "{}|{}|areas/team-a|heron-11|{}|{}",
        copy.path.display(),
        copy.path.join("areas/team-a").display(),
        copy.branch,
        team_a.display()
    );
    assert_eq!(
        fs::read_to_string(copy.path.join(".setup-env")).unwrap(),
        expected_env
    );

    fs::create_dir_all(copy.path.join("areas/team-b")).unwrap();
    fs::write(copy.path.join("areas/team-b/outside.txt"), "outside-cone\n").unwrap();
    let (env, clock) = (
        env_of(&[]),
        FixedClock(UNIX_EPOCH + Duration::from_secs(1_796_740_943)),
    );
    let ctx = CopyContext {
        runner: &runner,
        env: &env,
        clock: &clock,
        uuid: &RandomUuid,
        user_home: s.home.clone(),
        shell: "/bin/sh".into(),
    };
    assert!(!remove_copy(&ctx, &s.repo(), &copy).kept);
    let patch = s.home.join(".airport/wt/repo").join(format!(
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
    let sp = SparseScratch::new("refuse-root", true);
    assert!(
        sp.make(&Sandbox, "f1", &sp.main_dir, None)
            .unwrap_err()
            .message
            .contains("open the tower in a subfolder, or set --extra-path")
    );

    let s = SparseScratch::new("refuse-cfg", false);
    run_git(&s.main_dir, &["config", "core.sparseCheckout", "true"]);
    let before = fs::read_to_string(s.main_dir.join(".git/config")).unwrap();
    let err = s
        .make(&Sandbox, "f2", &s.main_dir.join("areas/team-a"), None)
        .unwrap_err();
    assert!(err.message.contains(&format!(
        "git -C \"{}\" config extensions.worktreeConfig true",
        s.main_dir.display()
    )));
    assert_eq!(
        fs::read_to_string(s.main_dir.join(".git/config")).unwrap(),
        before
    );

    // A global extensions.worktreeConfig=true must not bypass the --local gate.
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
        s.make(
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
            .then(|| fail_out(128, "fatal: bad wt cfg\n"))
            .flatten()
    });
    assert!(
        sp.make(&broken_wt, "f2b", &sp.main_dir.join("areas/team-a"), None)
            .unwrap_err()
            .message
            .contains("git cannot read extensions.worktreeConfig")
    );

    let broken = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"core.sparseCheckout"))
            .then(|| fail_out(128, "fatal: bad config\n"))
            .flatten()
    });
    assert!(
        sp.make(&broken, "f3", &sp.main_dir.join("areas/team-a"), None)
            .unwrap_err()
            .message
            .contains("git cannot read core.sparseCheckout")
    );
    let bad_file = s.root.join("not-a-dir");
    fs::write(&bad_file, "x").unwrap();
    let bad_place = s.place(Some(&bad_file), &[], None);
    run_git(&s.main_dir, &["config", "core.sparseCheckout", "false"]);
    assert!(
        s.make(&Sandbox, "f4", &s.main_dir, Some(&bad_place))
            .unwrap_err()
            .message
            .contains("cannot use worktree_folder")
    );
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
        let s = SparseScratch::new(kind, true);
        let tower = if kind == "missing_sub" {
            let d = s.main_dir.join("areas/untracked");
            fs::create_dir_all(&d).unwrap();
            d
        } else {
            s.main_dir.join("areas/team-a")
        };
        let place = use_wt_root.then(|| s.place(Some(&s.wt_root), &[], setup_cmd));
        let seen_timeout = Mutex::new(None);
        let runner = Intercept::new(|p, a, opts| match (kind, p) {
            ("worktree_add", "git") if a.contains(&"worktree") && a.contains(&"add") => {
                fail_out(128, "fatal: refused\n")
            }
            ("sparse_checkout", "git") if a.contains(&"sparse-checkout") => {
                fail_out(1, "fatal: sparse boom\n")
            }
            ("checkout_head", "git") if a.contains(&"checkout") && a.contains(&"HEAD") => {
                fail_out(1, "fatal: checkout boom\n")
            }
            ("setup_timeout", "/bin/sh") => {
                *seen_timeout.lock().unwrap() = opts.timeout;
                fail_out(124, "timed out after 600000 ms")
            }
            ("rev_parse", "git") if a.contains(&"rev-parse") => fail_out(1, "fatal: no head\n"),
            ("symbolic_ref", "git")
                if a.contains(&"symbolic-ref")
                    && a.contains(&"HEAD")
                    && !a.contains(&"--short") =>
            {
                fail_out(1, "fatal: bad symref\n")
            }
            ("update_ref", "git") if a.contains(&"update-ref") => {
                fail_out(1, "fatal: cannot lock ref\n")
            }
            _ => None,
        });
        let err = s.make(&runner, "f1", &tower, place.as_ref()).unwrap_err();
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
            s.home.join(".airport/wt/repo")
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

    let s = SparseScratch::new("rb-left", true);
    let place = s.place(Some(&s.wt_root), &[], None);
    let runner = Intercept::new(|p, a, _| {
        if p == "git" && a.contains(&"sparse-checkout") {
            return fail_out(1, "fatal: sparse boom\n");
        }
        if p == "git" && a.contains(&"worktree") && a.contains(&"remove") {
            return fail_out(1, "fatal: locked\n");
        }
        None
    });
    assert_eq!(
        s.make(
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
    let s = SparseScratch::new("branch-kept", true);
    let place = s.place(
        Some(&s.wt_root),
        &[],
        Some(r#"git update-ref "refs/heads/$AIRPORT_BRANCH" HEAD"#),
    );
    let err = s
        .make(
            &Sandbox,
            "f-keep",
            &s.main_dir.join("areas/team-a"),
            Some(&place),
        )
        .unwrap_err();
    assert!(err.message.contains("git update-ref wt/"));
    assert_eq!(fs::read_dir(&s.wt_root).unwrap().count(), 0);
    assert!(!run_git(&s.main_dir, &["branch", "--list", "wt/*"]).is_empty());
}
