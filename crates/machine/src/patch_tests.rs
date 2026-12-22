use super::*;
use crate::run::SystemRunner;
use std::collections::BTreeMap;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

pub(super) struct SandboxRunner;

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

pub(super) struct ScratchRepo {
    pub(super) root: TempDir,
    pub(super) main: PathBuf,
    pub(super) base: String,
}

impl ScratchRepo {
    pub(super) fn new() -> Self {
        let root = TempDir::new().expect("temp dir");
        let main = root.path.join("main");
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
        fs::write(main.join("latin1.txt"), b"hello\n").unwrap();
        git_ok(&main, &["add", "-A"]);
        git_ok(&main, &["commit", "-m", "base"]);
        let base = git_ok(&main, &["rev-parse", "HEAD"]);
        Self { root, main, base }
    }

    pub(super) fn add_linked_worktree(&self, branch: &str) -> PathBuf {
        let wt = self.root.path.join(format!("wt-{branch}"));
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

pub(super) fn git_ok(dir: &Path, args: &[&str]) -> String {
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

pub(super) fn apply_all_change_kinds(worktree: &Path) {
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
    fs::write(worktree.join("latin1.txt"), b"caf\xe9\n").unwrap();
    fs::write(worktree.join("debug.log"), "ignored log\n").unwrap();
    fs::create_dir_all(worktree.join("build")).unwrap();
    fs::write(worktree.join("build/out.o"), b"\x7fELF").unwrap();
}

pub(super) fn snapshot_tree(dir: &Path, exclude: &[&str]) -> BTreeMap<String, (Vec<u8>, bool)> {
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

pub(super) fn assert_hex_40(s: &str) {
    assert_eq!(s.len(), 40, "expected 40-char hex, got {s:?}");
    assert!(
        s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')),
        "expected lowercase hex, got {s:?}"
    );
}

#[derive(PartialEq, Eq, Debug)]
pub(super) struct WorktreeSnapshot {
    head: String,
    branch: String,
    refs: String,
    status: String,
    stash: String,
    index: Vec<u8>,
    files: BTreeMap<String, (Vec<u8>, bool)>,
}

pub(super) fn snapshot_worktree(worktree: &Path) -> WorktreeSnapshot {
    let index_path = worktree.join(git_ok(worktree, &["rev-parse", "--git-path", "index"]));
    let head = git_ok(worktree, &["rev-parse", "HEAD"]);
    let branch = git_ok(worktree, &["symbolic-ref", "-q", "HEAD"]);
    let refs = git_ok(
        worktree,
        &["for-each-ref", "--format=%(refname) %(objectname)"],
    );
    let status = git_ok(worktree, &["--no-optional-locks", "status", "--porcelain"]);
    let stash = git_ok(worktree, &["stash", "list"]);
    let index = fs::read(&index_path).unwrap();
    let files = snapshot_tree(worktree, &[]);
    WorktreeSnapshot {
        head,
        branch,
        refs,
        status,
        stash,
        index,
        files,
    }
}

fn assert_capture_roundtrip_and_immutability(repo: &ScratchRepo, worktree: &Path) {
    fs::write(worktree.join("app.txt"), "line1\nstashed\nline3\nline4\n").unwrap();
    git_ok(worktree, &["stash", "push", "-m", "saved-stash"]);
    apply_all_change_kinds(worktree);
    git_ok(worktree, &["add", "app.txt"]);

    let before = snapshot_worktree(worktree);
    let cap = capture_patch(worktree, "main", &SandboxRunner).expect("capture_patch");
    assert_eq!(snapshot_worktree(worktree), before);

    // app.txt (+1/-1), delete-me.txt (-1), renamed.txt (+1/-1), new.txt (+2), latin1.txt (+1/-1).
    assert_eq!(cap.base, repo.base);
    assert_eq!(
        cap.size,
        PatchSize {
            added: 5,
            deleted: 4
        }
    );
    let id = cap.patch_id.as_deref().expect("non-empty patch has id");
    assert!(String::from_utf8_lossy(&cap.patch).contains("rename from rename-me.txt"));
    assert_hex_40(id);

    let replay = TempDir::new().unwrap();
    git_ok(
        &repo.main,
        &[
            "worktree",
            "add",
            "--detach",
            replay.path.to_str().unwrap(),
            &repo.base,
        ],
    );
    let patch_file = TempDir::new().unwrap();
    let p = patch_file.path.join("cap.patch");
    fs::write(&p, &cap.patch).unwrap();
    git_ok(&replay.path, &["apply", p.to_str().unwrap()]);

    assert_eq!(
        snapshot_tree(&replay.path, &[]),
        snapshot_tree(worktree, &["debug.log", "build"])
    );
    assert!(!replay.path.join("debug.log").exists());
    assert!(!replay.path.join("build").exists());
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
            size: PatchSize::default(),
        }
    );
}

#[test]
fn patch_id_is_stable_across_base_moves_and_file_order_and_changes_on_same_line_edit() {
    let repo = ScratchRepo::new();
    let dir = &repo.main;
    let base_lines: String = (1..=30).map(|i| format!("line-{i}\n")).collect();
    fs::write(dir.join("app.txt"), &base_lines).unwrap();
    fs::write(dir.join("other.txt"), "other-1\n").unwrap();
    git_ok(dir, &["add", "-A"]);
    git_ok(dir, &["commit", "-m", "b1"]);
    let b1 = git_ok(dir, &["rev-parse", "HEAD"]);

    let edited_on_b1 = base_lines.replace("line-2\n", "line-2-pilot\n");
    fs::write(dir.join("app.txt"), &edited_on_b1).unwrap();
    let cap_b1 = capture_patch(dir, &b1, &SandboxRunner).unwrap();

    // Base moves in untouched file -> same patch_id.
    git_ok(dir, &["checkout", "--", "app.txt"]);
    fs::write(dir.join("other.txt"), "other-2\n").unwrap();
    git_ok(dir, &["add", "other.txt"]);
    git_ok(dir, &["commit", "-m", "b2-untouched"]);
    let b2 = git_ok(dir, &["rev-parse", "HEAD"]);
    fs::write(dir.join("app.txt"), &edited_on_b1).unwrap();
    let cap_b2 = capture_patch(dir, &b2, &SandboxRunner).unwrap();
    assert_eq!(cap_b1.patch_id, cap_b2.patch_id);
    assert!(cap_b1.patch_id.is_some());

    // Base moves far from change in touched file -> same patch_id.
    git_ok(dir, &["checkout", "--", "app.txt"]);
    let b3_base = base_lines.replace("line-28\n", "line-28-base\n");
    fs::write(dir.join("app.txt"), &b3_base).unwrap();
    git_ok(dir, &["add", "app.txt"]);
    git_ok(dir, &["commit", "-m", "b3-far"]);
    let b3 = git_ok(dir, &["rev-parse", "HEAD"]);
    fs::write(
        dir.join("app.txt"),
        b3_base.replace("line-2\n", "line-2-pilot\n"),
    )
    .unwrap();
    let cap_b3 = capture_patch(dir, &b3, &SandboxRunner).unwrap();
    assert_eq!(cap_b1.patch_id, cap_b3.patch_id);

    // Base changes the same line -> different patch_id.
    git_ok(dir, &["checkout", "--", "app.txt"]);
    let b4_base = b3_base.replace("line-2\n", "line-2-from-base\n");
    fs::write(dir.join("app.txt"), &b4_base).unwrap();
    git_ok(dir, &["add", "app.txt"]);
    git_ok(dir, &["commit", "-m", "b4-same-line"]);
    let b4 = git_ok(dir, &["rev-parse", "HEAD"]);
    fs::write(
        dir.join("app.txt"),
        b4_base.replace("line-2-from-base\n", "line-2-pilot\n"),
    )
    .unwrap();
    let cap_b4 = capture_patch(dir, &b4, &SandboxRunner).unwrap();
    assert!(cap_b4.patch_id.is_some());
    assert_ne!(cap_b1.patch_id, cap_b4.patch_id);

    // Two-file diff with reversed diff.orderFile still yields the same --stable patch_id.
    fs::write(dir.join("other.txt"), "other-pilot\n").unwrap();
    let cap_ord1 = capture_patch(dir, &b4, &SandboxRunner).unwrap();
    let order_file = repo.root.path.join("order");
    fs::write(&order_file, "other.txt\napp.txt\n").unwrap();
    git_ok(
        dir,
        &["config", "diff.orderFile", order_file.to_str().unwrap()],
    );
    let cap_ord2 = capture_patch(dir, &b4, &SandboxRunner).unwrap();
    assert_eq!(cap_ord1.patch_id, cap_ord2.patch_id);
}

#[test]
fn diff_captures_isolates_step_two_changes_including_trailing_whitespace_and_moved_bases() {
    let repo = ScratchRepo::new();
    let wt = repo.add_linked_worktree("steps");
    git_ok(&wt, &["config", "apply.whitespace", "error"]);

    apply_all_change_kinds(&wt);
    fs::write(wt.join("step1.txt"), "from step 1   \n").unwrap();
    let cap1 = capture_patch(&wt, &repo.base, &SandboxRunner).unwrap();

    let same = diff_captures(&wt, &cap1, &cap1, &SandboxRunner).unwrap();
    assert_eq!(
        same,
        PatchDiff {
            patch: Vec::new(),
            patch_id: None,
            size: PatchSize::default(),
        }
    );

    fs::write(wt.join("app.txt"), "line1\nchanged\nline3\nstep2   \n").unwrap();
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

    // Cross-base diff reflects full tree delta including base advance.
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
fn merge_base_prefers_origin_ref_over_stale_local_branch_and_rejects_tags_and_expressions() {
    let repo = ScratchRepo::new();
    // Simulate a stale local `main` at base while `refs/remotes/origin/main` is one commit ahead.
    fs::write(repo.main.join("from_origin.txt"), "origin commit\n").unwrap();
    git_ok(&repo.main, &["add", "from_origin.txt"]);
    git_ok(&repo.main, &["commit", "-m", "origin-advance"]);
    let origin_tip = git_ok(&repo.main, &["rev-parse", "HEAD"]);
    git_ok(
        &repo.main,
        &["update-ref", "refs/remotes/origin/main", &origin_tip],
    );
    let wt = repo.add_linked_worktree("feat");
    // Reset local `main` back to the older commit so local `main` is stale.
    git_ok(&repo.main, &["reset", "--hard", &repo.base]);

    fs::write(wt.join("feature.txt"), "my feature\n").unwrap();
    let mb = merge_base(&wt, "main", &SandboxRunner).unwrap();
    assert_eq!(mb, origin_tip);
    let cap = capture_patch(&wt, &mb, &SandboxRunner).unwrap();
    let text = String::from_utf8_lossy(&cap.patch);
    assert!(text.contains("feature.txt"));
    assert!(!text.contains("from_origin.txt"));

    // Expressions and tags that are not branches are rejected with BaseNotFound.
    git_ok(&repo.main, &["tag", "v1", &repo.base]);
    assert!(matches!(
        merge_base(&wt, "main~1", &SandboxRunner),
        Err(PatchError::BaseNotFound { .. })
    ));
    assert!(matches!(
        merge_base(&wt, "v1", &SandboxRunner),
        Err(PatchError::BaseNotFound { .. })
    ));
}

#[test]
fn sparse_cone_and_tracked_ignored_files_preserve_index_entries_and_stage_outside_cone() {
    let repo = ScratchRepo::new();
    fs::create_dir_all(repo.main.join("areas/a")).unwrap();
    fs::create_dir_all(repo.main.join("areas/b")).unwrap();
    fs::write(repo.main.join("areas/a/in.txt"), "in\n").unwrap();
    fs::write(repo.main.join("areas/b/out.txt"), "out\n").unwrap();
    fs::write(repo.main.join("keep.log"), "tracked-ignored\n").unwrap();
    git_ok(
        &repo.main,
        &["add", "-f", "keep.log", "areas/a/in.txt", "areas/b/out.txt"],
    );
    git_ok(&repo.main, &["commit", "-m", "sparse-base"]);
    let base = git_ok(&repo.main, &["rev-parse", "HEAD"]);

    let wt = repo.add_linked_worktree("sparse");
    git_ok(&wt, &["sparse-checkout", "set", "--cone", "areas/a"]);
    fs::write(wt.join("keep.log"), "tracked-ignored-edited\n").unwrap();
    fs::create_dir_all(wt.join("areas/b")).unwrap();
    fs::write(wt.join("areas/b/extra.txt"), "outside-cone\n").unwrap();

    let cap = capture_patch(&wt, &base, &SandboxRunner).unwrap();
    let text = String::from_utf8_lossy(&cap.patch);
    assert!(text.contains("keep.log"));
    assert!(text.contains("areas/b/extra.txt"));
    assert!(!text.contains("areas/b/out.txt"));
    assert_eq!(
        cap.size,
        PatchSize {
            added: 2,
            deleted: 1
        }
    );
}

#[test]
fn parse_numstat_z_skips_numeric_rename_paths_and_counts_trailing_and_binary_entries() {
    let raw = "1\t2\t\x002025\x002026\x003\t4\tapp.txt\0-\t-\tlogo.bin\0";
    assert_eq!(
        parse_numstat_z(raw),
        PatchSize {
            added: 4,
            deleted: 6
        }
    );
}
