use super::*;
use crate::run::SystemRunner;
use std::collections::BTreeMap;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::sync::Mutex;

struct SandboxRunner;

impl SandboxRunner {
    fn isolated_env<'a>(extra: &'a [(&'a str, String)]) -> Vec<(&'a str, String)> {
        let mut env = extra.to_vec();
        env.push(("GIT_CONFIG_NOSYSTEM", "1".into()));
        env.push(("GIT_CONFIG_GLOBAL", "/dev/null".into()));
        env
    }
}

impl CommandRunner for SandboxRunner {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        let env = Self::isolated_env(options.env);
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

    fn run_with_stdin(
        &self,
        program: &str,
        args: &[&str],
        options: RunOptions<'_>,
        stdin: &[u8],
    ) -> CommandOutput {
        let env = Self::isolated_env(options.env);
        SystemRunner.run_with_stdin(
            program,
            args,
            RunOptions {
                cwd: options.cwd,
                env: &env,
                timeout: options.timeout,
            },
            stdin,
        )
    }
}

struct ScratchRepo {
    root: TempDir,
    main: PathBuf,
    base: String,
}

impl ScratchRepo {
    fn new() -> Self {
        let root = TempDir::new().expect("temp dir");
        let main = root.path().join("main");
        fs::create_dir(&main).unwrap();
        git_ok(&main, &["init", "-b", "main"]);
        git_ok(&main, &["config", "user.name", "tester"]);
        git_ok(&main, &["config", "user.email", "tester@example.com"]);
        fs::write(main.join(".gitignore"), "*.log\nbuild/\n").unwrap();
        fs::write(main.join("app.txt"), "line1\nline2\nline3\nline4\n").unwrap();
        fs::write(main.join("delete-me.txt"), "gone\n").unwrap();
        fs::write(
            main.join("rename-me.txt"),
            "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\n",
        )
        .unwrap();
        fs::write(main.join("run.sh"), "#!/bin/sh\necho hi\n").unwrap();
        git_ok(&main, &["add", "-A"]);
        git_ok(&main, &["commit", "-m", "base"]);
        let base = git_ok(&main, &["rev-parse", "HEAD"]);
        Self { root, main, base }
    }

    fn add_linked_worktree(&self, branch: &str) -> PathBuf {
        let wt = self.root.path().join(format!("wt-{branch}"));
        git_ok(
            &self.main,
            &[
                "worktree",
                "add",
                "-b",
                branch,
                wt.to_str().unwrap(),
                "HEAD",
            ],
        );
        wt
    }
}

fn git_ok(dir: &Path, args: &[&str]) -> String {
    let dir_s = dir.to_string_lossy();
    let mut full = vec!["-C", dir_s.as_ref()];
    full.extend_from_slice(args);
    let out = SandboxRunner.run("git", &full, RunOptions::default());
    assert_eq!(
        out.code, 0,
        "git {args:?} failed: stdout={} stderr={}",
        out.stdout, out.stderr
    );
    out.stdout.trim().to_string()
}

fn apply_all_change_kinds(worktree: &Path) {
    fs::write(worktree.join("app.txt"), "line1\nchanged\nline3\nline4\n").unwrap();
    fs::remove_file(worktree.join("delete-me.txt")).unwrap();
    fs::rename(worktree.join("rename-me.txt"), worktree.join("renamed.txt")).unwrap();
    fs::write(
        worktree.join("renamed.txt"),
        "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta-edited\n",
    )
    .unwrap();
    #[cfg(unix)]
    fs::set_permissions(worktree.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(worktree.join("new.txt"), "new-a\nnew-b\n").unwrap();
    fs::write(worktree.join("empty.txt"), b"").unwrap();
    fs::write(worktree.join("logo.bin"), b"\x00\x01\x02\xffbinary\x00").unwrap();
    fs::write(worktree.join("debug.log"), "ignored log\n").unwrap();
    fs::create_dir_all(worktree.join("build")).unwrap();
    fs::write(worktree.join("build/out.o"), b"\x7fELF").unwrap();
}

fn snapshot_tree(dir: &Path, exclude: &[&str]) -> BTreeMap<String, (Vec<u8>, bool)> {
    let mut map = BTreeMap::new();
    fn walk(
        base: &Path,
        cur: &Path,
        exclude: &[&str],
        out: &mut BTreeMap<String, (Vec<u8>, bool)>,
    ) {
        for entry in fs::read_dir(cur).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            let rel = path
                .strip_prefix(base)
                .unwrap()
                .to_string_lossy()
                .into_owned();
            if rel == ".git"
                || exclude
                    .iter()
                    .any(|e| rel == *e || rel.starts_with(&format!("{e}/")))
            {
                continue;
            }
            let meta = fs::symlink_metadata(&path).unwrap();
            if meta.is_dir() {
                walk(base, &path, exclude, out);
            } else {
                #[cfg(unix)]
                let exec = meta.permissions().mode() & 0o111 != 0;
                #[cfg(not(unix))]
                let exec = false;
                out.insert(rel, (fs::read(&path).unwrap(), exec));
            }
        }
    }
    walk(dir, dir, exclude, &mut map);
    map
}

fn assert_hex_40(s: &str) {
    assert_eq!(s.len(), 40, "expected 40-char hex, got {s:?}");
    assert!(
        s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
        "expected lowercase hex, got {s:?}"
    );
}

fn assert_capture_roundtrip_and_immutability(repo: &ScratchRepo, worktree: &Path) {
    // Stage one edit and create a stash so immutability checks cover non-trivial index + stash.
    fs::write(worktree.join("app.txt"), "line1\nstashed\nline3\nline4\n").unwrap();
    git_ok(worktree, &["stash", "push", "-m", "saved-stash"]);
    apply_all_change_kinds(worktree);
    git_ok(worktree, &["add", "app.txt"]);

    let index_path = worktree.join(git_ok(worktree, &["rev-parse", "--git-path", "index"]));
    let head_before = git_ok(worktree, &["rev-parse", "HEAD"]);
    let index_before = fs::read(&index_path).unwrap();
    let status_before = git_ok(worktree, &["status", "--porcelain"]);
    let stash_before = git_ok(worktree, &["stash", "list"]);
    let files_before = snapshot_tree(worktree, &[]);

    let cap = capture_patch(worktree, &repo.base, &SandboxRunner).expect("capture_patch");

    // Working copy must be byte-for-byte untouched.
    assert_eq!(git_ok(worktree, &["rev-parse", "HEAD"]), head_before);
    assert_eq!(fs::read(&index_path).unwrap(), index_before);
    assert_eq!(git_ok(worktree, &["status", "--porcelain"]), status_before);
    assert_eq!(git_ok(worktree, &["stash", "list"]), stash_before);
    assert_eq!(snapshot_tree(worktree, &[]), files_before);

    // Check metadata: app.txt (+1/-1), delete-me.txt (-1), renamed.txt (+1/-1), new.txt (+2).
    assert_eq!(cap.base, repo.base);
    assert_eq!(
        cap.size,
        PatchSize {
            added: 4,
            deleted: 3
        }
    );
    let id = cap.patch_id.as_deref().expect("non-empty patch has id");
    assert!(String::from_utf8_lossy(&cap.patch).contains("rename from rename-me.txt"));
    assert_hex_40(id);

    // Re-apply onto a clean checkout of base and compare entire tree (minus ignored files).
    let replay = TempDir::new().unwrap();
    git_ok(
        &repo.main,
        &[
            "worktree",
            "add",
            "--detach",
            replay.path().to_str().unwrap(),
            &repo.base,
        ],
    );
    let patch_file = TempDir::new().unwrap();
    let p = patch_file.path().join("cap.patch");
    fs::write(&p, &cap.patch).unwrap();
    git_ok(replay.path(), &["apply", p.to_str().unwrap()]);

    let expected = snapshot_tree(worktree, &["debug.log", "build"]);
    let actual = snapshot_tree(replay.path(), &[]);
    assert_eq!(actual, expected);
    assert!(!replay.path().join("debug.log").exists());
    assert!(!replay.path().join("build").exists());
    git_ok(
        &repo.main,
        &[
            "worktree",
            "remove",
            "--force",
            replay.path().to_str().unwrap(),
        ],
    );
}

#[test]
fn captures_all_file_kinds_reapplies_identically_and_leaves_main_worktree_untouched() {
    let repo = ScratchRepo::new();
    assert_capture_roundtrip_and_immutability(&repo, &repo.main);
}

#[test]
fn captures_all_file_kinds_reapplies_identically_and_leaves_linked_worktree_untouched() {
    let repo = ScratchRepo::new();
    let wt = repo.add_linked_worktree("feature");
    assert_capture_roundtrip_and_immutability(&repo, &wt);
}

#[test]
fn clean_working_tree_and_ignored_files_produce_empty_capture() {
    let repo = ScratchRepo::new();
    fs::write(repo.main.join("debug.log"), "ignored\n").unwrap();
    let cap = capture_patch(&repo.main, &repo.base, &SandboxRunner).expect("empty capture");
    assert_eq!(
        cap,
        CapturedPatch {
            base: repo.base.clone(),
            patch: Vec::new(),
            patch_id: None,
            size: PatchSize {
                added: 0,
                deleted: 0
            },
        }
    );
}

#[test]
fn patch_id_is_stable_across_unrelated_and_far_base_moves_and_changes_on_same_line_edit() {
    let root = TempDir::new().unwrap();
    let dir = root.path().join("repo");
    fs::create_dir(&dir).unwrap();
    git_ok(&dir, &["init", "-b", "main"]);
    git_ok(&dir, &["config", "user.name", "tester"]);
    git_ok(&dir, &["config", "user.email", "tester@example.com"]);
    let base_lines: String = (1..=30).map(|i| format!("line-{i}\n")).collect();
    fs::write(dir.join("app.txt"), &base_lines).unwrap();
    fs::write(dir.join("other.txt"), "other-1\n").unwrap();
    git_ok(&dir, &["add", "-A"]);
    git_ok(&dir, &["commit", "-m", "b1"]);
    let b1 = git_ok(&dir, &["rev-parse", "HEAD"]);

    // Capture edit on line 2 against B1.
    let edited_on_b1 = base_lines.replace("line-2\n", "line-2-pilot\n");
    fs::write(dir.join("app.txt"), &edited_on_b1).unwrap();
    let cap_b1 = capture_patch(&dir, &b1, &SandboxRunner).unwrap();

    // Advance base in an untouched file (other.txt) -> B2.
    git_ok(&dir, &["checkout", "--", "app.txt"]);
    fs::write(dir.join("other.txt"), "other-2\n").unwrap();
    git_ok(&dir, &["add", "other.txt"]);
    git_ok(&dir, &["commit", "-m", "b2-untouched"]);
    let b2 = git_ok(&dir, &["rev-parse", "HEAD"]);
    fs::write(dir.join("app.txt"), &edited_on_b1).unwrap();
    let cap_b2 = capture_patch(&dir, &b2, &SandboxRunner).unwrap();
    assert_eq!(cap_b1.patch_id, cap_b2.patch_id);
    assert!(cap_b1.patch_id.is_some());

    // Advance base far from line 2 (line 28) in the same file -> B3.
    git_ok(&dir, &["checkout", "--", "app.txt"]);
    let b3_base = base_lines.replace("line-28\n", "line-28-base\n");
    fs::write(dir.join("app.txt"), &b3_base).unwrap();
    git_ok(&dir, &["add", "app.txt"]);
    git_ok(&dir, &["commit", "-m", "b3-far"]);
    let b3 = git_ok(&dir, &["rev-parse", "HEAD"]);
    fs::write(
        dir.join("app.txt"),
        b3_base.replace("line-2\n", "line-2-pilot\n"),
    )
    .unwrap();
    let cap_b3 = capture_patch(&dir, &b3, &SandboxRunner).unwrap();
    assert_eq!(cap_b1.patch_id, cap_b3.patch_id);

    // Advance base on the SAME line (line 2) -> B4; pilot writes the same final line.
    git_ok(&dir, &["checkout", "--", "app.txt"]);
    let b4_base = b3_base.replace("line-2\n", "line-2-from-base\n");
    fs::write(dir.join("app.txt"), &b4_base).unwrap();
    git_ok(&dir, &["add", "app.txt"]);
    git_ok(&dir, &["commit", "-m", "b4-same-line"]);
    let b4 = git_ok(&dir, &["rev-parse", "HEAD"]);
    fs::write(
        dir.join("app.txt"),
        b4_base.replace("line-2-from-base\n", "line-2-pilot\n"),
    )
    .unwrap();
    let cap_b4 = capture_patch(&dir, &b4, &SandboxRunner).unwrap();
    assert!(cap_b4.patch_id.is_some());
    assert_ne!(cap_b1.patch_id, cap_b4.patch_id);
}

#[test]
fn diff_captures_isolates_step_two_changes_and_handles_equal_and_moved_bases() {
    let repo = ScratchRepo::new();
    let wt = repo.add_linked_worktree("steps");

    // Step 1 edits.
    fs::write(wt.join("app.txt"), "line1\nstep1\nline3\nline4\n").unwrap();
    fs::write(wt.join("step1.txt"), "from step 1\n").unwrap();
    let cap1 = capture_patch(&wt, &repo.base, &SandboxRunner).unwrap();

    // Identical captures yield empty diff.
    let same = diff_captures(&wt, &cap1, &cap1, &SandboxRunner).unwrap();
    assert_eq!(
        same,
        PatchDiff {
            patch: Vec::new(),
            patch_id: None,
            size: PatchSize {
                added: 0,
                deleted: 0
            },
        }
    );

    // Step 2 edits on top of Step 1.
    fs::write(wt.join("app.txt"), "line1\nstep1\nline3\nstep2\n").unwrap();
    fs::write(wt.join("step2.txt"), "from step 2\n").unwrap();
    let cap2 = capture_patch(&wt, &repo.base, &SandboxRunner).unwrap();

    let step2_diff = diff_captures(&wt, &cap1, &cap2, &SandboxRunner).unwrap();
    assert_eq!(
        step2_diff.size,
        PatchSize {
            added: 2,
            deleted: 1
        }
    );
    assert_hex_40(step2_diff.patch_id.as_deref().unwrap());
    let text = String::from_utf8_lossy(&step2_diff.patch);
    assert!(text.contains("a/app.txt"));
    assert!(text.contains("b/step2.txt"));
    assert!(!text.contains("step1.txt"));

    // Cross-base diff_captures reflects full tree delta including base advance.
    fs::write(repo.main.join("base_only.txt"), "from main\n").unwrap();
    git_ok(&repo.main, &["add", "base_only.txt"]);
    git_ok(&repo.main, &["commit", "-m", "main-advances"]);
    let b2 = git_ok(&repo.main, &["rev-parse", "HEAD"]);
    fs::write(repo.main.join("step2_after_move.txt"), "after move\n").unwrap();
    let cap_after_move = capture_patch(&repo.main, &b2, &SandboxRunner).unwrap();
    let cross = diff_captures(&wt, &cap1, &cap_after_move, &SandboxRunner).unwrap();
    let cross_text = String::from_utf8_lossy(&cross.patch);
    assert!(cross_text.contains("base_only.txt"));
    assert!(cross_text.contains("step2_after_move.txt"));
}

#[test]
fn merge_base_excludes_base_branch_advances_in_main_and_linked_worktree() {
    let repo = ScratchRepo::new();
    let wt = repo.add_linked_worktree("feat");
    fs::write(wt.join("feature.txt"), "my feature\n").unwrap();

    // Advance main independently after feat branched off.
    fs::write(repo.main.join("main_only.txt"), "from main\n").unwrap();
    git_ok(&repo.main, &["add", "main_only.txt"]);
    git_ok(&repo.main, &["commit", "-m", "advance main"]);

    let mb = merge_base(&wt, "main", &SandboxRunner).unwrap();
    assert_eq!(mb, repo.base);
    assert_eq!(
        merge_base(&repo.main, "feat", &SandboxRunner).unwrap(),
        repo.base
    );
    let cap = capture_patch(&wt, &mb, &SandboxRunner).unwrap();
    let text = String::from_utf8_lossy(&cap.patch);
    assert!(text.contains("feature.txt"));
    assert!(!text.contains("main_only.txt"));
}

#[test]
fn direct_patch_id_handles_empty_without_running_git_and_hashes_non_empty_patches() {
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

    let repo = ScratchRepo::new();
    fs::write(repo.main.join("new.txt"), "hello\n").unwrap();
    let cap = capture_patch(&repo.main, &repo.base, &SandboxRunner).unwrap();
    let id = patch_id(&cap.patch, &SandboxRunner)
        .unwrap()
        .expect("patch id");
    assert_hex_40(&id);
    assert_eq!(Some(id), cap.patch_id);
}

#[test]
fn returns_typed_errors_for_invalid_worktree_base_corrupt_patch_and_git_failure() {
    // NotAGitWorktree: missing path and non-git directory.
    let missing = TempDir::new().unwrap();
    let nonexistent = missing.path().join("does-not-exist");
    assert!(matches!(
        capture_patch(&nonexistent, "HEAD", &SandboxRunner),
        Err(PatchError::NotAGitWorktree { .. })
    ));
    assert!(matches!(
        merge_base(missing.path(), "main", &SandboxRunner),
        Err(PatchError::NotAGitWorktree { .. })
    ));

    let repo = ScratchRepo::new();
    let index_path = repo
        .main
        .join(git_ok(&repo.main, &["rev-parse", "--git-path", "index"]));
    let head_before = git_ok(&repo.main, &["rev-parse", "HEAD"]);
    let index_before = fs::read(&index_path).unwrap();
    let status_before = git_ok(&repo.main, &["status", "--porcelain"]);
    let stash_before = git_ok(&repo.main, &["stash", "list"]);
    let files_before = snapshot_tree(&repo.main, &[]);

    // BaseNotFound: empty, whitespace, flag-like, unknown ref, and orphan branch.
    for bad_base in ["", "   ", "-flag", "refs/heads/does-not-exist"] {
        assert!(
            matches!(
                capture_patch(&repo.main, bad_base, &SandboxRunner),
                Err(PatchError::BaseNotFound { .. })
            ),
            "expected BaseNotFound for {bad_base:?}"
        );
    }
    let orphan_wt = repo.root.path().join("orphan");
    git_ok(
        &repo.main,
        &[
            "worktree",
            "add",
            "--orphan",
            "-b",
            "orphan",
            orphan_wt.to_str().unwrap(),
        ],
    );
    fs::write(orphan_wt.join("orphan.txt"), "alone\n").unwrap();
    git_ok(&orphan_wt, &["add", "orphan.txt"]);
    git_ok(&orphan_wt, &["commit", "-m", "orphan"]);
    assert!(matches!(
        merge_base(&orphan_wt, "main", &SandboxRunner),
        Err(PatchError::BaseNotFound { .. })
    ));

    // ApplyFailed: corrupt patch passed to diff_captures.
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

    // Recording runner checks temp dir cleanup on Ok and Err, LC_ALL=C and canonical diff flags,
    // and scrubbed single-line error detail truncated to <= 200 chars.
    type RecordedCall = (Vec<String>, Vec<(String, String)>);
    struct RecordingRunner {
        fail_subcommand: Option<&'static str>,
        calls: Mutex<Vec<RecordedCall>>,
    }
    impl RecordingRunner {
        fn new(fail_subcommand: Option<&'static str>) -> Self {
            Self {
                fail_subcommand,
                calls: Mutex::new(Vec::new()),
            }
        }
        fn temp_dirs(&self) -> Vec<PathBuf> {
            self.calls
                .lock()
                .unwrap()
                .iter()
                .flat_map(|(_, env)| env.iter())
                .filter(|(k, _)| k == "GIT_INDEX_FILE")
                .filter_map(|(_, v)| Path::new(v).parent().map(Path::to_path_buf))
                .collect()
        }
    }
    impl CommandRunner for RecordingRunner {
        fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
            let a: Vec<String> = args.iter().map(|s| (*s).into()).collect();
            let e: Vec<(String, String)> = options
                .env
                .iter()
                .map(|(k, v)| ((*k).into(), v.clone()))
                .collect();
            self.calls.lock().unwrap().push((a, e));
            if program == "git" && self.fail_subcommand.is_some_and(|s| args.contains(&s)) {
                return CommandOutput {
                    code: 128,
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
            let a: Vec<String> = args.iter().map(|s| (*s).into()).collect();
            let e: Vec<(String, String)> = options
                .env
                .iter()
                .map(|(k, v)| ((*k).into(), v.clone()))
                .collect();
            self.calls.lock().unwrap().push((a, e));
            if program == "git" && self.fail_subcommand.is_some_and(|s| args.contains(&s)) {
                return CommandOutput {
                    code: 128,
                    stdout: String::new(),
                    stderr: "fatal: simulated patch-id failure".into(),
                };
            }
            SandboxRunner.run_with_stdin(program, args, options, stdin)
        }
    }

    // Ok path: temp dir is created under temp_dir and removed before return; every git call sets LC_ALL=C.
    let ok_rec = RecordingRunner::new(None);
    capture_patch(&repo.main, &repo.base, &ok_rec).unwrap();
    let ok_dirs = ok_rec.temp_dirs();
    assert!(!ok_dirs.is_empty());
    for dir in &ok_dirs {
        assert!(!dir.exists(), "temp dir leaked after Ok: {}", dir.display());
    }
    for (_, env) in ok_rec.calls.lock().unwrap().iter() {
        assert!(
            env.iter().any(|(k, v)| k == "LC_ALL" && v == "C"),
            "missing LC_ALL=C in {env:?}"
        );
    }

    // Err path: GitFailed on `diff`, scrubbed & truncated to 200 chars, canonical flags passed, temp dir removed.
    let fail_diff = RecordingRunner::new(Some("diff"));
    let err = capture_patch(&repo.main, &repo.base, &fail_diff).unwrap_err();
    assert!(matches!(
        err,
        PatchError::GitFailed { command: "diff", code: 128, ref detail }
            if detail.contains("simulated failure")
                && !detail.contains('\n')
                && !detail.contains('\x1b')
                && detail.chars().count() == 200
    ));
    let err_dirs = fail_diff.temp_dirs();
    assert!(!err_dirs.is_empty());
    for dir in &err_dirs {
        assert!(
            !dir.exists(),
            "temp dir leaked after Err: {}",
            dir.display()
        );
    }
    let calls = fail_diff.calls.lock().unwrap();
    let diff_call = calls
        .iter()
        .find(|(a, _)| a.iter().any(|s| s == "diff"))
        .unwrap();
    for flag in [
        "diff.noprefix=false",
        "diff.mnemonicPrefix=false",
        "core.quotepath=true",
        "--binary",
        "--no-ext-diff",
        "--no-color",
        "-M",
    ] {
        assert!(diff_call.0.iter().any(|s| s == flag), "missing {flag}");
    }

    let fail_pid = RecordingRunner::new(Some("patch-id"));
    let err_pid = patch_id(b"diff --git a/x b/x\n", &fail_pid).unwrap_err();
    assert!(matches!(
        err_pid,
        PatchError::GitFailed { command: "patch-id", code: 128, ref detail }
            if detail.contains("simulated patch-id failure")
    ));
    for (_, env) in fail_pid.calls.lock().unwrap().iter() {
        assert!(env.iter().any(|(k, v)| k == "LC_ALL" && v == "C"));
    }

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

    // Working copy HEAD, index, status, stash, and files remain unchanged after all Err calls.
    assert_eq!(git_ok(&repo.main, &["rev-parse", "HEAD"]), head_before);
    assert_eq!(fs::read(&index_path).unwrap(), index_before);
    assert_eq!(
        git_ok(&repo.main, &["status", "--porcelain"]),
        status_before
    );
    assert_eq!(git_ok(&repo.main, &["stash", "list"]), stash_before);
    assert_eq!(snapshot_tree(&repo.main, &[]), files_before);
}

#[cfg(unix)]
#[test]
fn mode_only_change_captures_non_empty_patch_with_zero_lines_and_stable_patch_id() {
    let repo = ScratchRepo::new();
    fs::set_permissions(repo.main.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    let cap = capture_patch(&repo.main, &repo.base, &SandboxRunner).unwrap();
    assert!(!cap.patch.is_empty());
    assert_hex_40(cap.patch_id.as_deref().expect("mode-only patch has id"));
    assert_eq!(
        cap.size,
        PatchSize {
            added: 0,
            deleted: 0
        }
    );
}
