use super::*;
use crate::copies::test_support::{Intercept, SandboxRunner, Scratch, commit_file, run_git};
use crate::patch::capture_tree;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

fn git_index_path(wt: &Path) -> PathBuf {
    let rel = run_git(wt, &["rev-parse", "--git-path", "index"]);
    wt.join(rel)
}

fn common_git_dir(wt: &Path) -> PathBuf {
    PathBuf::from(run_git(
        wt,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
    ))
}

#[test]
fn reproduces_uncommitted_untracked_binary_non_utf8_and_executable_without_commit_or_index_touch() {
    let s = Scratch::new("nested-repro");
    let wt = &s.main_dir;
    let c0 = commit_file(wt, "a.txt", "v1\n");

    fs::write(wt.join("a.txt"), "v2\n").unwrap();
    let latin = [0x63u8, 0x61, 0x66, 0xe9, 0x0a];
    fs::write(wt.join("latin.txt"), latin).unwrap();
    let bin = [0u8, 1, 2, 255, 0];
    fs::write(wt.join("image.bin"), bin).unwrap();
    let script = wt.join("run.sh");
    fs::write(&script, "echo hi  \n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).unwrap();
    }

    let idx_path = git_index_path(wt);
    let idx_before = fs::read(&idx_path).unwrap();

    let tree = capture_tree(wt, &SandboxRunner).unwrap();
    let co = create_nested_checkout(wt, "check-1", &tree, &SandboxRunner).unwrap();

    assert_eq!(co, wt.join(CHECKER_DIR_NAME).join("check-1"));
    assert_eq!(fs::read_to_string(co.join("a.txt")).unwrap(), "v2\n");
    assert_eq!(fs::read(co.join("latin.txt")).unwrap(), latin);
    assert_eq!(fs::read(co.join("image.bin")).unwrap(), bin);
    assert_eq!(
        fs::read_to_string(co.join("run.sh")).unwrap(),
        "echo hi  \n"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(co.join("run.sh"))
            .unwrap()
            .permissions()
            .mode();
        assert_ne!(mode & 0o111, 0, "executable bit should be preserved");
    }

    assert_eq!(run_git(wt, &["rev-parse", "HEAD"]), c0);
    assert_eq!(fs::read(&idx_path).unwrap(), idx_before);
    let status = run_git(wt, &["--no-optional-locks", "status", "--porcelain"]);
    assert!(
        !status.contains(CHECKER_DIR_NAME),
        "status should hide checker dir: {status}"
    );

    remove_nested_checkout(wt, &co, &SandboxRunner).unwrap();
    assert!(!co.exists());
    assert!(!wt.join(CHECKER_DIR_NAME).exists());
    assert_eq!(run_git(wt, &["rev-parse", "HEAD"]), c0);
    assert_eq!(fs::read(&idx_path).unwrap(), idx_before);
}

#[test]
fn local_exclude_hides_checker_dir_without_touching_gitignore() {
    let s1 = Scratch::new("nested-excl-1");
    let wt1 = &s1.main_dir;
    if wt1.join(".gitignore").exists() {
        run_git(wt1, &["rm", "-q", ".gitignore"]);
        run_git(wt1, &["commit", "-q", "-m", "drop gitignore"]);
    }
    let info_dir = common_git_dir(wt1).join("info");
    if info_dir.exists() {
        fs::remove_dir_all(&info_dir).unwrap();
    }
    assert!(!wt1.join(".gitignore").exists());

    ensure_local_exclude(wt1, &SandboxRunner).unwrap();
    ensure_local_exclude(wt1, &SandboxRunner).unwrap();

    let excl_path = info_dir.join("exclude");
    let content = fs::read_to_string(&excl_path).unwrap();
    let count = content
        .lines()
        .filter(|l| l.trim_end_matches('\r') == CHECKER_EXCLUDE_LINE)
        .count();
    assert_eq!(count, 1, "exclude line should appear once: {content:?}");
    assert!(!wt1.join(".gitignore").exists());
    assert_eq!(run_git(wt1, &["status", "--porcelain"]), "");

    let s2 = Scratch::new("nested-excl-2");
    let wt2 = &s2.main_dir;
    let excl2 = common_git_dir(wt2).join("info").join("exclude");
    fs::create_dir_all(excl2.parent().unwrap()).unwrap();
    fs::write(&excl2, "*.tmp").unwrap();

    ensure_local_exclude(wt2, &SandboxRunner).unwrap();
    assert_eq!(
        fs::read_to_string(&excl2).unwrap(),
        format!("*.tmp\n{CHECKER_EXCLUDE_LINE}\n")
    );
}

#[test]
fn writes_and_build_output_inside_nested_checkout_leave_pilot_tree_unchanged() {
    let s = Scratch::new("nested-isolate");
    let wt = &s.main_dir;
    commit_file(wt, "src.txt", "base\n");
    fs::write(wt.join("src.txt"), "pilot\n").unwrap();

    ensure_local_exclude(wt, &SandboxRunner).unwrap();
    let t0 = capture_tree(wt, &SandboxRunner).unwrap();
    let co = create_nested_checkout(wt, "check-iso", &t0, &SandboxRunner).unwrap();

    fs::write(co.join("src.txt"), "checker\n").unwrap();
    fs::write(co.join("new.txt"), "extra\n").unwrap();
    fs::create_dir_all(co.join("build-out")).unwrap();
    fs::write(co.join("build-out/artifact.bin"), [1u8, 2, 3]).unwrap();

    assert_eq!(capture_tree(wt, &SandboxRunner).unwrap(), t0);
    assert_eq!(fs::read_to_string(wt.join("src.txt")).unwrap(), "pilot\n");
    assert!(!wt.join("new.txt").exists());
    assert!(!wt.join("build-out").exists());

    remove_nested_checkout(wt, &co, &SandboxRunner).unwrap();
    assert_eq!(capture_tree(wt, &SandboxRunner).unwrap(), t0);
}

#[test]
fn cleanup_removes_stale_checkouts_and_records_keeps_listed_and_sibling_worktree() {
    let s = Scratch::new("nested-cleanup");
    let wt = &s.main_dir;
    commit_file(wt, "f.txt", "ok\n");
    let tree = capture_tree(wt, &SandboxRunner).unwrap();

    // Create an unrelated sibling linked worktree of the same repository.
    let sibling = s.root.join("sibling-wt");
    run_git(
        wt,
        &[
            "worktree",
            "add",
            "--detach",
            sibling.to_str().unwrap(),
            "HEAD",
        ],
    );

    let stale1 = create_nested_checkout(wt, "check-stale1", &tree, &SandboxRunner).unwrap();
    let kept = create_nested_checkout(wt, "check-keep", &tree, &SandboxRunner).unwrap();
    let stale2 = create_nested_checkout(wt, "check-stale2", &tree, &SandboxRunner).unwrap();
    // Simulate a crash where stale2's directory vanished while its git admin record remained.
    fs::remove_dir_all(&stale2).unwrap();
    assert!(!stale2.exists());

    let keep = HashSet::from(["check-keep".to_string()]);
    cleanup_nested_checkouts(wt, &keep, &SandboxRunner).unwrap();

    assert!(!stale1.exists());
    assert!(kept.exists());
    assert!(sibling.exists());

    let wt_list = run_git(wt, &["worktree", "list", "--porcelain"]);
    assert!(
        !wt_list.contains("check-stale1"),
        "stale1 still listed: {wt_list}"
    );
    assert!(
        !wt_list.contains("check-stale2"),
        "stale2 still listed: {wt_list}"
    );
    assert!(wt_list.contains("check-keep"), "kept missing: {wt_list}");
    assert!(
        wt_list.contains(sibling.to_str().unwrap()),
        "sibling worktree pruned: {wt_list}"
    );

    // Clean up everything remaining under .airport-check.
    cleanup_nested_checkouts(wt, &HashSet::new(), &SandboxRunner).unwrap();
    assert!(!wt.join(CHECKER_DIR_NAME).exists());
    let wt_list_after = run_git(wt, &["worktree", "list", "--porcelain"]);
    assert!(!wt_list_after.contains(CHECKER_DIR_NAME));
    assert!(wt_list_after.contains(sibling.to_str().unwrap()));

    // Regular file at .airport-check must return Err(CopyError).
    fs::write(wt.join(CHECKER_DIR_NAME), "not a dir").unwrap();
    let err = cleanup_nested_checkouts(wt, &HashSet::new(), &SandboxRunner).unwrap_err();
    assert!(!err.message.is_empty());
}

#[test]
fn create_rejects_invalid_names_existing_target_and_invalid_tree_oid() {
    let s = Scratch::new("nested-errors");
    let wt = &s.main_dir;
    commit_file(wt, "f.txt", "ok\n");
    let tree = capture_tree(wt, &SandboxRunner).unwrap();

    for bad in ["", ".", "..", "a/b", "bad name"] {
        assert!(
            create_nested_checkout(wt, bad, &tree, &SandboxRunner).is_err(),
            "expected error for name {bad:?}"
        );
    }
    assert!(!wt.join(CHECKER_DIR_NAME).exists());

    // Existing target conflict must fail without overwriting.
    let dup = wt.join(CHECKER_DIR_NAME).join("check-dup");
    fs::create_dir_all(&dup).unwrap();
    fs::write(dup.join("sentinel.txt"), "keep\n").unwrap();
    assert!(create_nested_checkout(wt, "check-dup", &tree, &SandboxRunner).is_err());
    assert_eq!(
        fs::read_to_string(dup.join("sentinel.txt")).unwrap(),
        "keep\n"
    );

    // Invalid tree OID must fail and roll back both directory and worktree admin record.
    let bad_tree = "0000000000000000000000000000000000000000";
    assert!(create_nested_checkout(wt, "check-badtree", bad_tree, &SandboxRunner).is_err());
    assert!(!wt.join(CHECKER_DIR_NAME).join("check-badtree").exists());
    let wt_list = run_git(wt, &["worktree", "list", "--porcelain"]);
    assert!(
        !wt_list.contains("check-badtree"),
        "rollback left worktree record behind: {wt_list}"
    );
}

#[test]
fn remove_refuses_paths_outside_checker_dir() {
    let s = Scratch::new("nested-outside");
    let wt = &s.main_dir;
    let src = wt.join("src");
    fs::create_dir_all(&src).unwrap();
    fs::write(src.join("keep.rs"), "fn main() {}\n").unwrap();

    assert!(remove_nested_checkout(wt, wt, &SandboxRunner).is_err());
    assert!(remove_nested_checkout(wt, &src, &SandboxRunner).is_err());
    assert!(
        remove_nested_checkout(
            wt,
            &wt.join(CHECKER_DIR_NAME).join("..").join("src"),
            &SandboxRunner
        )
        .is_err()
    );
    assert!(remove_nested_checkout(wt, &wt.join(CHECKER_DIR_NAME), &SandboxRunner).is_err());

    #[cfg(unix)]
    {
        fs::create_dir_all(wt.join(CHECKER_DIR_NAME)).unwrap();
        let link = wt.join(CHECKER_DIR_NAME).join("escape");
        std::os::unix::fs::symlink(&src, &link).unwrap();
        assert!(remove_nested_checkout(wt, &link, &SandboxRunner).is_err());
    }

    assert!(src.join("keep.rs").exists());
}

#[test]
fn repository_hooks_do_not_run_and_fsmonitor_is_disabled() {
    let s = Scratch::new("nested-hooks");
    let wt = &s.main_dir;
    commit_file(wt, "f.txt", "ok\n");

    let hooks_dir = common_git_dir(wt).join("hooks");
    fs::create_dir_all(&hooks_dir).unwrap();
    let marker = s.root.join("hook-ran");
    let hook = hooks_dir.join("post-checkout");
    fs::write(
        &hook,
        format!("#!/bin/sh\necho ran > \"{}\"\nexit 1\n", marker.display()),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    }

    let runner = Intercept::new(|_, _, _| None);
    let tree = capture_tree(wt, &runner).unwrap();
    let co = create_nested_checkout(wt, "check-hook", &tree, &runner).unwrap();
    remove_nested_checkout(wt, &co, &runner).unwrap();

    assert!(!marker.exists(), "post-checkout hook must not execute");
    let calls = runner.git_calls();
    assert!(!calls.is_empty());
    for args in &calls {
        if args
            .iter()
            .any(|a| matches!(a.as_str(), "worktree" | "read-tree" | "add" | "write-tree"))
        {
            assert!(
                args.windows(2)
                    .any(|w| w[0] == "-c" && w[1] == "core.fsmonitor=false"),
                "expected core.fsmonitor=false in git args: {args:?}"
            );
            assert!(
                args.windows(2)
                    .any(|w| w[0] == "-c" && w[1] == "core.hooksPath=/dev/null"),
                "expected core.hooksPath=/dev/null in git args: {args:?}"
            );
        }
    }
}
