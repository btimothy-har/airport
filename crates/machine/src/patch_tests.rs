use super::*;
use crate::copies::test_support::{SandboxRunner, commit_file, run_git as git_ok};
use crate::run::{CommandOutput, RunOptions};
use std::collections::BTreeMap;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

struct Repo {
    root: TempDir,
    main: PathBuf,
    base: String,
}

impl Repo {
    fn new() -> Self {
        let root = TempDir::new().unwrap();
        let main = root.0.join("main");
        fs::create_dir(&main).unwrap();
        git_ok(&main, &["init", "-b", "main"]);
        fs::write(main.join(".gitignore"), "*.log\nbuild/\n").unwrap();
        let app: String = (1..=10).map(|i| format!("line{i}\n")).collect();
        fs::write(main.join("app.txt"), app).unwrap();
        fs::write(main.join("delete-me.txt"), "gone\n").unwrap();
        fs::write(
            main.join("rename-me.txt"),
            "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\n",
        )
        .unwrap();
        fs::write(main.join("run.sh"), "#!/bin/sh\necho hi\n").unwrap();
        fs::write(main.join("latin1.txt"), b"hello\n").unwrap();
        git_ok(&main, &["add", "-A"]);
        git_ok(&main, &["commit", "-q", "-m", "base"]);
        let base = git_ok(&main, &["rev-parse", "HEAD"]);
        Self { root, main, base }
    }

    fn linked_worktree(&self, branch: &str) -> PathBuf {
        let wt = self.root.0.join(format!("wt-{branch}"));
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

fn snapshot_tree(dir: &Path, exclude: &[&str]) -> BTreeMap<String, (Vec<u8>, bool)> {
    let mut map = BTreeMap::new();
    fn walk(
        base: &Path,
        cur: &Path,
        exclude: &[&str],
        out: &mut BTreeMap<String, (Vec<u8>, bool)>,
    ) {
        for entry in fs::read_dir(cur).unwrap() {
            let path = entry.unwrap().path();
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

#[derive(PartialEq, Eq, Debug)]
struct WorktreeSnapshot {
    head: String,
    branch: String,
    status: String,
    stash: String,
    index: Vec<u8>,
    git_dir_entries: Vec<String>,
    files: BTreeMap<String, (Vec<u8>, bool)>,
}

fn snapshot_worktree(wt: &Path) -> WorktreeSnapshot {
    let git_dir = wt.join(git_ok(wt, &["rev-parse", "--git-dir"]));
    let idx = wt.join(git_ok(wt, &["rev-parse", "--git-path", "index"]));
    let mut entries: Vec<String> = fs::read_dir(&git_dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    entries.sort();
    WorktreeSnapshot {
        head: git_ok(wt, &["rev-parse", "HEAD"]),
        branch: git_ok(wt, &["symbolic-ref", "-q", "HEAD"]),
        status: git_ok(wt, &["--no-optional-locks", "status", "--porcelain"]),
        stash: git_ok(wt, &["stash", "list"]),
        index: fs::read(&idx).unwrap(),
        git_dir_entries: entries,
        files: snapshot_tree(wt, &[]),
    }
}

fn apply_all_change_kinds(wt: &Path) {
    let app = "changed1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nchanged10\n";
    fs::write(wt.join("app.txt"), app).unwrap();
    fs::remove_file(wt.join("delete-me.txt")).unwrap();
    fs::rename(wt.join("rename-me.txt"), wt.join("renamed.txt")).unwrap();
    fs::write(
        wt.join("renamed.txt"),
        "alpha\nbeta\ngamma\ndelta\nepsilon\nzeta-edited\n",
    )
    .unwrap();
    #[cfg(unix)]
    fs::set_permissions(wt.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
    fs::write(wt.join("new.txt"), "new-a\nnew-b\n").unwrap();
    fs::write(wt.join("empty.txt"), b"").unwrap();
    fs::write(wt.join("logo.bin"), b"\x00\x01\x02\xffbinary\x00").unwrap();
    fs::write(wt.join("latin1.txt"), b"caf\xe9\n").unwrap();
    fs::write(wt.join("debug.log"), "ignored\n").unwrap();
    fs::create_dir_all(wt.join("build")).unwrap();
    fs::write(wt.join("build/out.o"), b"\x7fELF").unwrap();
}

struct EnvRunner(&'static str, &'static str);
impl CommandRunner for EnvRunner {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        let mut env = vec![(self.0, self.1.to_string())];
        env.extend_from_slice(options.env);
        SandboxRunner.run(
            program,
            args,
            RunOptions {
                env: &env,
                ..options
            },
        )
    }
}

#[test]
fn round_trip_and_immutability_across_checkout_kinds_and_hostile_settings() {
    let mut baseline_patch = None;
    let mut baseline_id = None;

    for (linked, hostile) in [(false, false), (true, false), (false, true), (true, true)] {
        let repo = Repo::new();
        if hostile {
            fs::write(repo.main.join(".gitattributes"), "*.bin diff=fake\n").unwrap();
            git_ok(&repo.main, &["add", ".gitattributes"]);
            git_ok(&repo.main, &["commit", "-q", "-m", "attrs"]);
        }
        let base = git_ok(&repo.main, &["rev-parse", "HEAD"]);
        let wt = if linked {
            repo.linked_worktree("feat")
        } else {
            repo.main.clone()
        };

        fs::write(wt.join("app.txt"), "line1\nstashed\nline3\nline4\n").unwrap();
        git_ok(&wt, &["stash", "push", "-q", "-m", "saved"]);

        if hostile {
            for (k, v) in [
                ("diff.noprefix", "true"),
                ("diff.mnemonicPrefix", "true"),
                ("diff.context", "1"),
                ("diff.algorithm", "histogram"),
                ("diff.interHunkContext", "5"),
                ("color.ui", "always"),
                ("diff.renames", "false"),
                ("diff.fake.textconv", "echo FAKE-TEXTCONV"),
                ("core.splitIndex", "true"),
            ] {
                git_ok(&wt, &["config", k, v]);
            }
            git_ok(&wt, &["update-index", "--split-index"]);
        }

        apply_all_change_kinds(&wt);
        git_ok(&wt, &["add", "app.txt"]);

        #[cfg(unix)]
        if hostile {
            let common = wt.join(git_ok(&wt, &["rev-parse", "--git-common-dir"]));
            let hooks = common.join("hooks");
            fs::create_dir_all(&hooks).unwrap();
            let hook = hooks.join("post-index-change");
            fs::write(
                &hook,
                format!("#!/bin/sh\necho ran > {}/HOOK_RAN\n", wt.display()),
            )
            .unwrap();
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let before = snapshot_worktree(&wt);
        let runner: &dyn CommandRunner = if hostile {
            &EnvRunner("GIT_DIFF_OPTS", "-U1")
        } else {
            &SandboxRunner
        };
        let cap = capture_patch(&wt, "refs/heads/main", runner).expect("capture_patch");

        assert_eq!(
            snapshot_worktree(&wt),
            before,
            "linked={linked} hostile={hostile}"
        );
        assert!(!wt.join("HOOK_RAN").exists());
        assert_eq!(cap.base, base);
        assert_eq!((cap.added, cap.deleted), (6, 5));
        assert!(cap.patch_id.as_deref().is_some_and(|id| id.len() == 40));
        assert!(!String::from_utf8_lossy(&cap.patch).contains("FAKE-TEXTCONV"));
        assert!(String::from_utf8_lossy(&cap.patch).contains("rename from rename-me.txt"));

        // Hostile diff.context=1, diff.algorithm=histogram, GIT_DIFF_OPTS=-U1 must produce
        // identical patch bytes and patch_id as the default run.
        if !linked {
            match (&baseline_patch, &baseline_id) {
                (None, None) => {
                    baseline_patch = Some(cap.patch.clone());
                    baseline_id = cap.patch_id.clone();
                }
                (Some(bp), Some(bi)) => {
                    assert_eq!(&cap.patch, bp, "hostile settings altered patch bytes");
                    assert_eq!(
                        cap.patch_id.as_ref(),
                        Some(bi),
                        "hostile settings altered patch_id"
                    );
                }
                _ => unreachable!(),
            }
        }

        let replay = TempDir::new().unwrap();
        git_ok(
            &repo.main,
            &[
                "-c",
                "core.hooksPath=/dev/null",
                "worktree",
                "add",
                "--detach",
                replay.0.to_str().unwrap(),
                &base,
            ],
        );
        let pf = TempDir::new().unwrap();
        let p = pf.0.join("cap.patch");
        fs::write(&p, &cap.patch).unwrap();
        git_ok(&replay.0, &["apply", p.to_str().unwrap()]);
        assert_eq!(
            snapshot_tree(&replay.0, &[]),
            snapshot_tree(&wt, &["debug.log", "build"])
        );
        git_ok(
            &repo.main,
            &["worktree", "remove", "--force", replay.0.to_str().unwrap()],
        );
    }
}

#[test]
fn patch_id_stability_and_sensitivity_table() {
    let repo = Repo::new();
    let dir = &repo.main;
    let base_lines: String = (1..=20).map(|i| format!("line-{i}\n")).collect();
    commit_file(dir, "f.py", &base_lines);
    commit_file(dir, "other.txt", "other-1\n");
    let b1 = git_ok(dir, &["rev-parse", "HEAD"]);

    let pilot_edit = base_lines.replace("line-10\n", "        return 1\n");
    fs::write(dir.join("f.py"), &pilot_edit).unwrap();
    let ref_cap = capture_patch(dir, &b1, &SandboxRunner).unwrap();

    // (case, base_change_file, base_change_content, working_f_py, expect_same_id)
    let cases = [
        (
            "untouched file moves",
            Some(("other.txt", "other-2\n".into())),
            pilot_edit.clone(),
            true,
        ),
        (
            "far line in touched file moves",
            Some(("f.py", base_lines.replace("line-19\n", "line-19-base\n"))),
            base_lines
                .replace("line-19\n", "line-19-base\n")
                .replace("line-10\n", "        return 1\n"),
            true,
        ),
        (
            "adjacent line 2 away in touched file moves",
            Some(("f.py", base_lines.replace("line-12\n", "line-12-base\n"))),
            base_lines
                .replace("line-12\n", "line-12-base\n")
                .replace("line-10\n", "        return 1\n"),
            true,
        ),
        (
            "adjacent line 1 away in touched file moves",
            Some(("f.py", base_lines.replace("line-11\n", "line-11-base\n"))),
            base_lines
                .replace("line-11\n", "line-11-base\n")
                .replace("line-10\n", "        return 1\n"),
            true,
        ),
        (
            "same line moves in base",
            Some(("f.py", base_lines.replace("line-10\n", "line-10-base\n"))),
            base_lines.replace("line-10\n", "        return 1\n"),
            false,
        ),
        (
            "indentation-only change (8 spaces -> 4 spaces)",
            None,
            base_lines.replace("line-10\n", "    return 1\n"),
            false,
        ),
    ];

    for (name, base_move, working, expect_same) in &cases {
        git_ok(dir, &["reset", "--hard", &b1]);
        let base_oid = match base_move {
            Some((file, content)) => commit_file(dir, file, content),
            None => b1.clone(),
        };
        fs::write(dir.join("f.py"), working).unwrap();
        let cap = capture_patch(dir, &base_oid, &SandboxRunner).unwrap();
        assert_eq!(
            cap.patch_id == ref_cap.patch_id,
            *expect_same,
            "case: {name}"
        );
    }
}

#[test]
fn clean_capture_step_diff_and_merge_base_exclusion() {
    let repo = Repo::new();
    let wt = repo.linked_worktree("steps");

    // Clean working copy (with ignored file) -> empty patch, None id, 0/0.
    fs::write(wt.join("debug.log"), "ignored\n").unwrap();
    let clean = capture_patch(&wt, "refs/heads/main", &SandboxRunner).unwrap();
    assert!(clean.patch.is_empty());
    assert_eq!(clean.patch_id, None);
    assert_eq!((clean.added, clean.deleted), (0, 0));

    // Advance main after branching -> merge-base excludes main's commit from capture.
    commit_file(&repo.main, "main_only.txt", "from main\n");

    // Step 1 and Step 2 captures, then tree equality and diff_trees.
    fs::write(wt.join("step1.txt"), "s1\n").unwrap();
    let cap1 = capture_patch(&wt, "refs/heads/main", &SandboxRunner).unwrap();
    assert_eq!(cap1.base, repo.base);
    assert!(!String::from_utf8_lossy(&cap1.patch).contains("main_only.txt"));
    assert_eq!(
        capture_patch(&wt, "refs/heads/main", &SandboxRunner)
            .unwrap()
            .tree,
        cap1.tree
    );

    fs::write(wt.join("step2.txt"), "s2\n").unwrap();
    let cap2 = capture_patch(&wt, "refs/heads/main", &SandboxRunner).unwrap();
    assert_ne!(cap1.tree, cap2.tree);

    let step = diff_trees(&wt, &cap1.tree, &cap2.tree, &SandboxRunner).unwrap();
    assert_eq!((step.added, step.deleted), (1, 0));
    let text = String::from_utf8_lossy(&step.patch);
    assert!(text.contains("step2.txt") && !text.contains("step1.txt"));
}

#[test]
fn sparse_cone_and_git_add_failure_leave_working_copy_unchanged() {
    let repo = Repo::new();
    commit_file(&repo.main, "areas/a/in.txt", "in\n");
    commit_file(&repo.main, "areas/b/out.txt", "out\n");
    let wt = repo.linked_worktree("sparse");
    git_ok(&wt, &["sparse-checkout", "set", "--cone", "areas/a"]);
    fs::create_dir_all(wt.join("areas/b")).unwrap();
    fs::write(wt.join("areas/b/extra.txt"), "outside\n").unwrap();
    let cap = capture_patch(&wt, "refs/heads/main", &SandboxRunner).unwrap();
    let text = String::from_utf8_lossy(&cap.patch);
    assert!(text.contains("areas/b/extra.txt") && !text.contains("areas/b/out.txt"));

    struct FailAdd;
    impl CommandRunner for FailAdd {
        fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
            if program == "git" && args.contains(&"add") {
                return CommandOutput {
                    code: 128,
                    stdout: String::new(),
                    stderr: "fatal: add boom".into(),
                };
            }
            SandboxRunner.run(program, args, options)
        }
    }
    let before = snapshot_worktree(&wt);
    let err = capture_patch(&wt, "refs/heads/main", &FailAdd).unwrap_err();
    assert!(err.message.contains("add boom"));
    assert_eq!(snapshot_worktree(&wt), before);
}
