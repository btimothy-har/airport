use super::test_support::*;
use super::*;
use crate::test_env::env_of;
use std::fs::{self, File, FileTimes};
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn set_mtime(path: &Path, time: SystemTime) {
    File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_times(FileTimes::new().set_modified(time))
        .unwrap();
}

#[test]
fn remove_copy_saves_binary_patches_counts_ignored_handles_detached_head_and_expires_patches() {
    let s = Scratch::new("rm-all");
    let now = UNIX_EPOCH + Duration::from_secs(1_796_740_943);
    let (env, clock, tracer) = (env_of(&[]), FixedClock(now), Intercept::new(|_, _, _| None));
    let ctx = s.ctx(&tracer, &env, &clock, &RandomUuid);

    // Clean copy with committed work and an ignored file: no patch saved, default status timeout, fsmonitor stopped.
    let clean = make_full_copy(&ctx, &s.repo("alpha"), &s.main_dir).unwrap();
    let head = commit_file(&clean.path, "c.txt", "committed");
    fs::write(clean.path.join("x.log"), "noise").unwrap();
    let res = remove_copy(&ctx, &s.repo("alpha"), &clean);
    assert!(!res.kept);
    assert_eq!(
        res.line,
        format!(
            "Its working copy {} was removed; its branch {} stays in the repository; 1 ignored file(s) or folder(s) went with it",
            clean.path.display(),
            clean.branch
        )
    );
    assert_eq!(run_git(&s.main_dir, &["rev-parse", &clean.branch]), head);
    assert!(!clean.path.with_extension("patch").exists());
    let calls = tracer.calls.lock().unwrap();
    assert!(calls.iter().any(|(p, a, _, t)| p == "git"
        && a.contains(&"status".into())
        && a.contains(&"--ignored".into())
        && t.is_none()));
    assert!(calls.iter().any(|(p, a, ..)| p == "git"
        && a.contains(&"fsmonitor--daemon".into())
        && a.contains(&"stop".into())));
    drop(calls);

    // Dirty copy: Latin-1 & binary bytes, detached HEAD fallback branch, 29d/30d/31d expiry boundary.
    let dirty = make_full_copy(&ctx, &s.repo("alpha"), &s.main_dir).unwrap();
    run_git(&dirty.path, &["checkout", "-q", "--detach"]);
    let loose_head = commit_file(&dirty.path, "loose.txt", "loose");
    let (latin, bin) = (b"caf\xe9\n", b"\x00\xff\xfe\x80\x00\x01");
    fs::write(dirty.path.join("latin.txt"), latin).unwrap();
    fs::write(dirty.path.join("blob.bin"), bin).unwrap();
    let pdir = dirty.path.parent().unwrap();
    let old_time = now - Duration::from_secs(31 * 86_400);
    for (name, mtime) in [
        ("old.patch", old_time),
        ("old.txt", old_time),
        ("boundary.patch", now - Duration::from_secs(30 * 86_400)),
        ("young.patch", now - Duration::from_secs(29 * 86_400)),
    ] {
        let p = pdir.join(name);
        fs::write(&p, "x").unwrap();
        set_mtime(&p, mtime);
    }
    let res = remove_copy(&ctx, &s.repo("alpha"), &dirty);
    let fallback = format!("{}-head-1796740943000", dirty.branch);
    assert!(!res.kept && run_git(&s.main_dir, &["rev-parse", &fallback]) == loose_head);
    assert!(
        res.line.contains(&fallback)
            && res.line.contains("; what was not committed is in ")
            && res.line.contains(", kept for 30 days")
            && res
                .line
                .ends_with("; 1 patch file(s) older than 30 days were deleted")
    );
    assert!(
        !pdir.join("old.patch").exists()
            && pdir.join("old.txt").exists()
            && pdir.join("boundary.patch").exists()
            && pdir.join("young.patch").exists()
    );

    let patch = pdir.join(format!(
        "{}.patch",
        dirty.path.file_name().unwrap().to_string_lossy()
    ));
    let fresh = s.root.join("fresh");
    run_git(
        &s.root,
        &[
            "clone",
            "-q",
            s.origin.to_str().unwrap(),
            fresh.to_str().unwrap(),
        ],
    );
    run_git(&fresh, &["apply", patch.to_str().unwrap()]);
    assert_eq!(
        (
            fs::read(fresh.join("latin.txt")).unwrap(),
            fs::read(fresh.join("blob.bin")).unwrap()
        ),
        (latin.to_vec(), bin.to_vec())
    );

    // Missing folder still expires old patches; first close into fresh patch folder creates 0700 dir.
    let stale = pdir.join("stale.patch");
    fs::write(&stale, "x").unwrap();
    set_mtime(&stale, old_time);
    let gone = remove_copy(&ctx, &s.repo("alpha"), &dirty);
    assert!(
        !gone.kept
            && !stale.exists()
            && gone.line.contains("was gone already")
            && gone
                .line
                .ends_with("; 1 patch file(s) older than 30 days were deleted")
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let fresh_copy = make_full_copy(&ctx, &s.repo("alpha"), &s.main_dir).unwrap();
        fs::write(fresh_copy.path.join("u.txt"), "u").unwrap();
        assert!(!remove_copy(&ctx, &s.repo("fresh-patch-dir"), &fresh_copy).kept);
        let mode = fs::metadata(s.home.join(".airport/wt/fresh-patch-dir"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700);
    }
}

#[test]
fn remove_copy_ignores_user_diff_settings_refuses_existing_patch_and_guards_non_linked_paths() {
    let s = Scratch::new("rm-guards");
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);

    // Patch save ignores diff.external, textconv, forced colour, and diff.noprefix.
    let copy = make_full_copy(&ctx, &s.repo("alpha"), &s.main_dir).unwrap();
    let ext_diff = s.root.join("ext-diff.sh");
    let textconv = s.root.join("textconv.sh");
    fs::write(&ext_diff, "#!/bin/sh\necho 'EXTERNAL-DIFF'\n").unwrap();
    fs::write(&textconv, "#!/bin/sh\necho 'TEXTCONV'\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&ext_diff, fs::Permissions::from_mode(0o755)).unwrap();
        fs::set_permissions(&textconv, fs::Permissions::from_mode(0o755)).unwrap();
    }
    run_git(
        &s.main_dir,
        &["config", "diff.external", ext_diff.to_str().unwrap()],
    );
    run_git(&s.main_dir, &["config", "color.diff", "always"]);
    run_git(&s.main_dir, &["config", "color.ui", "always"]);
    run_git(&s.main_dir, &["config", "diff.noprefix", "true"]);
    run_git(
        &s.main_dir,
        &["config", "diff.fake.textconv", textconv.to_str().unwrap()],
    );
    fs::write(copy.path.join(".gitattributes"), "*.bin diff=fake\n").unwrap();
    let bin = b"\x00\xff\xfe\x80\x00\x01";
    fs::write(copy.path.join("untracked.txt"), "kept text\n").unwrap();
    fs::write(copy.path.join("data.bin"), bin).unwrap();
    assert!(!remove_copy(&ctx, &s.repo("alpha"), &copy).kept);

    let patch = s.home.join(".airport/wt/alpha").join(format!(
        "{}.patch",
        copy.path.file_name().unwrap().to_string_lossy()
    ));
    let fresh = s.root.join("fresh");
    run_git(
        &s.root,
        &[
            "clone",
            "-q",
            s.origin.to_str().unwrap(),
            fresh.to_str().unwrap(),
        ],
    );
    run_git(&fresh, &["apply", patch.to_str().unwrap()]);
    assert_eq!(
        fs::read_to_string(fresh.join("untracked.txt")).unwrap(),
        "kept text\n"
    );
    assert_eq!(fs::read(fresh.join("data.bin")).unwrap(), bin);

    // Existing folder, regular file, or symlink at patch path keeps copy without overwriting.
    for kind in ["folder", "file", "symlink"] {
        let stuck = make_full_copy(&ctx, &s.repo("alpha"), &s.main_dir).unwrap();
        fs::write(stuck.path.join("new.txt"), "fresh").unwrap();
        let p = stuck.path.parent().unwrap().join(format!(
            "{}.patch",
            stuck.path.file_name().unwrap().to_string_lossy()
        ));
        let target = s.root.join(format!("target-{kind}.txt"));
        match kind {
            "folder" => fs::create_dir(&p).unwrap(),
            "file" => fs::write(&p, "existing").unwrap(),
            _ => {
                fs::write(&target, "keep").unwrap();
                #[cfg(unix)]
                std::os::unix::fs::symlink(&target, &p).unwrap();
            }
        }
        let kept = remove_copy(&ctx, &s.repo("alpha"), &stuck);
        assert!(
            kept.kept
                && stuck.path.join("new.txt").exists()
                && kept.line.contains("already exists"),
            "{kind}: {}",
            kept.line
        );
        if kind == "symlink" {
            assert_eq!(fs::read_to_string(&target).unwrap(), "keep");
        }
        if kind == "folder" {
            assert_eq!(
                drop_fresh(
                    &ctx,
                    &s.repo("alpha"),
                    &stuck,
                    AirportError::new("launch failed"),
                    true
                )
                .message,
                "launch failed"
            );
            assert!(
                drop_fresh(
                    &ctx,
                    &s.repo("alpha"),
                    &stuck,
                    AirportError::new("launch failed"),
                    false
                )
                .message
                .starts_with("launch failed; Its working copy stays at")
            );
            fs::remove_dir(&p).unwrap();
            assert_eq!(
                drop_fresh(
                    &ctx,
                    &s.repo("alpha"),
                    &stuck,
                    AirportError::new("launch failed"),
                    false
                )
                .message,
                "launch failed"
            );
            assert!(!stuck.path.exists());
        }
    }

    // Main checkout and plain folder are refused before any git staging or branch creation.
    fs::write(s.main_dir.join("main-untracked.txt"), "do not stage").unwrap();
    let main_copy = WorkingCopy {
        kind: WorkingCopyKind::Full,
        path: s.main_dir.clone(),
        branch: "wt/m".into(),
        base: "refs/heads/main".into(),
        subfolder: None,
    };
    let res = remove_copy(&ctx, &s.repo("alpha"), &main_copy);
    assert!(res.kept && res.line.contains("not a linked working copy"));
    assert!(run_git(&s.main_dir, &["diff", "--cached", "--name-only"]).is_empty());

    // Registered linked worktree whose .git file was deleted must be refused before staging the enclosing main checkout.
    let nested_wt = s.main_dir.join("nested-wt");
    run_git(
        &s.main_dir,
        &[
            "worktree",
            "add",
            "--no-track",
            "-b",
            "wt/nested",
            nested_wt.to_str().unwrap(),
            "HEAD",
        ],
    );
    fs::remove_file(nested_wt.join(".git")).unwrap();
    let lost_git = remove_copy(
        &ctx,
        &s.repo("alpha"),
        &WorkingCopy {
            kind: WorkingCopyKind::Full,
            path: nested_wt,
            branch: "wt/nested".into(),
            base: "refs/heads/main".into(),
            subfolder: None,
        },
    );
    assert!(lost_git.kept && lost_git.line.contains("not a linked working copy"));
    assert!(run_git(&s.main_dir, &["diff", "--cached", "--name-only"]).is_empty());

    let plain = s.root.join("no-git-dir");
    fs::create_dir_all(&plain).unwrap();
    let non_wt = remove_copy(
        &ctx,
        &s.repo("alpha"),
        &WorkingCopy {
            kind: WorkingCopyKind::Full,
            path: plain,
            branch: "wt/x".into(),
            base: "refs/heads/main".into(),
            subfolder: None,
        },
    );
    assert!(non_wt.kept && non_wt.line.contains("not a linked working copy"));
}
