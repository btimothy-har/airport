use super::tests::{
    SandboxRunner, ScratchRepo, assert_hex_40, git_ok, snapshot_tree, snapshot_worktree,
};
use super::*;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::sync::Mutex;

type RecordedCall = (Vec<String>, Vec<(String, String)>, Option<Duration>);

struct RecordingRunner {
    fail_subcommand: Option<(&'static str, i32)>,
    calls: Mutex<Vec<RecordedCall>>,
    seen_temp_modes: Mutex<Vec<u32>>,
}

impl RecordingRunner {
    fn new(fail_subcommand: Option<(&'static str, i32)>) -> Self {
        Self {
            fail_subcommand,
            calls: Mutex::new(Vec::new()),
            seen_temp_modes: Mutex::new(Vec::new()),
        }
    }

    fn record(&self, args: &[&str], options: &RunOptions<'_>) {
        let a: Vec<String> = args.iter().map(|s| (*s).into()).collect();
        let e: Vec<(String, String)> = options
            .env
            .iter()
            .map(|(k, v)| ((*k).into(), v.clone()))
            .collect();
        #[cfg(unix)]
        for (k, v) in &e {
            if k == "GIT_INDEX_FILE"
                && let Some(parent) = Path::new(v).parent()
                && let Ok(meta) = fs::metadata(parent)
            {
                self.seen_temp_modes
                    .lock()
                    .unwrap()
                    .push(meta.permissions().mode() & 0o777);
            }
        }
        self.calls.lock().unwrap().push((a, e, options.timeout));
    }

    fn temp_dirs(&self) -> Vec<PathBuf> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .flat_map(|(_, env, _)| env.iter())
            .filter(|(k, _)| k == "GIT_INDEX_FILE")
            .filter_map(|(_, v)| Path::new(v).parent().map(Path::to_path_buf))
            .collect()
    }
}

impl CommandRunner for RecordingRunner {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        self.record(args, &options);
        if program == "git"
            && let Some((sub, code)) = self.fail_subcommand
            && args.contains(&sub)
        {
            return CommandOutput {
                code,
                stdout: String::new(),
                stderr: format!(
                    "fatal: \x1b[31msimulated failure {}\nsecond line",
                    "x".repeat(250)
                ),
            };
        }
        SandboxRunner.run(program, args, options)
    }

    fn run_with_stdin(
        &self,
        program: &str,
        args: &[&str],
        options: RunOptions<'_>,
        stdin: &[u8],
    ) -> CommandOutput {
        self.record(args, &options);
        if program == "git"
            && let Some((sub, code)) = self.fail_subcommand
            && args.contains(&sub)
        {
            return CommandOutput {
                code,
                stdout: String::new(),
                stderr: "fatal: simulated patch-id failure".into(),
            };
        }
        SandboxRunner.run_with_stdin(program, args, options, stdin)
    }
}

#[test]
fn direct_patch_id_skips_git_on_empty_and_returns_none_when_git_emits_nothing() {
    struct PanicRunner;
    impl CommandRunner for PanicRunner {
        fn run(&self, program: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
            panic!("unexpected command on empty patch: {program} {args:?}");
        }
        fn run_with_stdin(
            &self,
            program: &str,
            args: &[&str],
            _: RunOptions<'_>,
            _: &[u8],
        ) -> CommandOutput {
            panic!("unexpected command on empty patch: {program} {args:?}");
        }
    }
    assert_eq!(patch_id(b"", &PanicRunner).unwrap(), None);
    assert_eq!(patch_id(b"not a patch\n", &SandboxRunner).unwrap(), None);
}

#[cfg(unix)]
#[test]
fn mode_only_change_captures_non_empty_patch_with_zero_lines_and_stable_patch_id() {
    let repo = ScratchRepo::new();
    fs::set_permissions(repo.main.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    let cap = capture_patch(&repo.main, &repo.base, &SandboxRunner).unwrap();
    assert!(!cap.patch.is_empty());
    assert_hex_40(cap.patch_id.as_deref().expect("mode-only patch has id"));
    assert_eq!(cap.size, PatchSize::default());
}

#[test]
fn hostile_diff_and_textconv_config_do_not_corrupt_captured_binary_patch() {
    let repo = ScratchRepo::new();
    fs::write(repo.main.join(".gitattributes"), "*.bin diff=fake\n").unwrap();
    git_ok(&repo.main, &["add", ".gitattributes"]);
    git_ok(&repo.main, &["commit", "-m", "attrs"]);
    let base = git_ok(&repo.main, &["rev-parse", "HEAD"]);

    git_ok(&repo.main, &["config", "diff.noprefix", "true"]);
    git_ok(&repo.main, &["config", "diff.mnemonicPrefix", "true"]);
    git_ok(&repo.main, &["config", "color.ui", "always"]);
    git_ok(&repo.main, &["config", "diff.renames", "false"]);
    git_ok(
        &repo.main,
        &["config", "diff.fake.textconv", "echo FAKE-TEXTCONV"],
    );

    fs::write(repo.main.join("raw.bin"), b"\x00\x01\x02\xffraw\x00").unwrap();
    let cap = capture_patch(&repo.main, &base, &SandboxRunner).unwrap();
    assert!(!String::from_utf8_lossy(&cap.patch).contains("FAKE-TEXTCONV"));

    let replay = TempDir::new().unwrap();
    git_ok(
        &repo.main,
        &[
            "worktree",
            "add",
            "--detach",
            replay.path.to_str().unwrap(),
            &base,
        ],
    );
    let patch_file = TempDir::new().unwrap();
    let p = patch_file.path.join("cap.patch");
    fs::write(&p, &cap.patch).unwrap();
    git_ok(&replay.path, &["apply", p.to_str().unwrap()]);
    assert_eq!(
        snapshot_tree(&replay.path, &[]),
        snapshot_tree(&repo.main, &[])
    );
    git_ok(
        &repo.main,
        &[
            "worktree",
            "remove",
            "--force",
            replay.path.to_str().unwrap(),
        ],
    );
}

#[test]
fn temp_dirs_use_0700_are_removed_on_ok_and_err_and_git_calls_pin_env_and_timeouts() {
    let repo = ScratchRepo::new();
    let ok_rec = RecordingRunner::new(None);
    capture_patch(&repo.main, &repo.base, &ok_rec).unwrap();

    let ok_dirs = ok_rec.temp_dirs();
    assert!(!ok_dirs.is_empty());
    for dir in &ok_dirs {
        assert!(!dir.exists(), "temp dir leaked after Ok: {}", dir.display());
    }
    #[cfg(unix)]
    {
        let modes = ok_rec.seen_temp_modes.lock().unwrap();
        assert!(!modes.is_empty());
        assert!(
            modes.iter().all(|m| *m == 0o700),
            "expected 0700, got {modes:?}"
        );
    }
    for (args, env, timeout) in ok_rec.calls.lock().unwrap().iter() {
        assert!(env.iter().any(|(k, v)| k == "LC_ALL" && v == "C"));
        if args.iter().any(|a| a == "add" || a == "diff") {
            assert_eq!(*timeout, Some(TREE_TIMEOUT));
        }
    }

    let fail_diff = RecordingRunner::new(Some(("diff", 128)));
    let err = capture_patch(&repo.main, &repo.base, &fail_diff).unwrap_err();
    assert!(matches!(
        err,
        PatchError::GitFailed { command: "diff", code: 128, ref detail }
            if detail.contains("simulated failure")
                && !detail.contains('\n')
                && !detail.contains('\x1b')
                && detail.chars().count() == 200
    ));
    for dir in &fail_diff.temp_dirs() {
        assert!(
            !dir.exists(),
            "temp dir leaked after Err: {}",
            dir.display()
        );
    }
    let calls = fail_diff.calls.lock().unwrap();
    let diff_call = calls
        .iter()
        .find(|(a, _, _)| a.iter().any(|s| s == "diff"))
        .unwrap();
    for flag in [
        "core.quotepath=true",
        "--binary",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--no-relative",
        "-M",
    ] {
        assert!(diff_call.0.iter().any(|s| s == flag), "missing {flag}");
    }
}

#[test]
fn typed_errors_cover_all_variants_and_leave_working_copy_untouched() {
    let missing = TempDir::new().unwrap();
    assert!(matches!(
        capture_patch(&missing.path.join("nope"), "HEAD", &SandboxRunner),
        Err(PatchError::NotAGitWorktree { .. })
    ));
    assert!(matches!(
        merge_base(&missing.path, "main", &SandboxRunner),
        Err(PatchError::NotAGitWorktree { .. })
    ));

    let repo = ScratchRepo::new();
    let orphan_wt = repo.root.path.join("orphan");
    git_ok(
        &repo.main,
        &["worktree", "add", "--detach", orphan_wt.to_str().unwrap()],
    );
    git_ok(&orphan_wt, &["switch", "--orphan", "orphan"]);
    fs::write(orphan_wt.join("orphan.txt"), "alone\n").unwrap();
    git_ok(&orphan_wt, &["add", "orphan.txt"]);
    git_ok(&orphan_wt, &["commit", "-m", "orphan"]);

    let before = snapshot_worktree(&repo.main);

    for bad_base in ["", "   ", "-flag", "refs/heads/does-not-exist"] {
        assert!(
            matches!(
                capture_patch(&repo.main, bad_base, &SandboxRunner),
                Err(PatchError::BaseNotFound { .. })
            ),
            "expected BaseNotFound for {bad_base:?}"
        );
    }
    assert!(matches!(
        merge_base(&orphan_wt, "main", &SandboxRunner),
        Err(PatchError::BaseNotFound { .. })
    ));

    let good = capture_patch(&repo.main, &repo.base, &SandboxRunner).unwrap();
    let bad = CapturedPatch {
        base: repo.base.clone(),
        patch: b"diff --git a/app.txt b/app.txt\n--- a/app.txt\n+++ b/app.txt\n@@ -1,2 +1,2 @@\n-nonexistent\n+boom\n".to_vec(),
        patch_id: None,
        size: PatchSize::default(),
    };
    assert!(matches!(
        diff_captures(&repo.main, &bad, &good, &SandboxRunner),
        Err(PatchError::ApplyFailed { .. })
    ));

    // Runner timeout (124) on rev-parse maps to GitFailed, not NotAGitWorktree.
    let timeout_rev = RecordingRunner::new(Some(("rev-parse", 124)));
    assert!(matches!(
        capture_patch(&repo.main, &repo.base, &timeout_rev),
        Err(PatchError::GitFailed {
            command: "rev-parse",
            code: 124,
            ..
        })
    ));

    let fail_pid = RecordingRunner::new(Some(("patch-id", 128)));
    assert!(matches!(
        patch_id(b"diff --git a/x b/x\n", &fail_pid),
        Err(PatchError::GitFailed {
            command: "patch-id",
            code: 128,
            ..
        })
    ));

    struct SkipDiffOutput;
    impl CommandRunner for SkipDiffOutput {
        fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
            if program == "git" && args.iter().any(|a| a.starts_with("--output=")) {
                return CommandOutput {
                    code: 0,
                    stdout: String::new(),
                    stderr: String::new(),
                };
            }
            SandboxRunner.run(program, args, options)
        }
    }
    assert!(matches!(
        capture_patch(&repo.main, &repo.base, &SkipDiffOutput),
        Err(PatchError::Io {
            action: "read patch",
            ..
        })
    ));

    assert_eq!(snapshot_worktree(&repo.main), before);
}
