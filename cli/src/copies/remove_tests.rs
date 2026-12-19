use super::*;
use crate::run::{CommandOutput, CommandRunner, RunOptions, SystemRunner};
use crate::test_env::env_of;
use std::fs::{self, File, FileTimes};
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

struct SandboxRunner;
impl CommandRunner for SandboxRunner {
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

struct TraceRunner(Mutex<Vec<Vec<String>>>);
impl CommandRunner for TraceRunner {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        if program == "git" {
            self.0
                .lock()
                .unwrap()
                .push(args.iter().map(|s| (*s).into()).collect());
        }
        SandboxRunner.run(program, args, options)
    }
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
    let res = SandboxRunner.run("git", &full, opts);
    assert_eq!(res.code, 0, "git {args:?}: {}", res.stderr);
    res.stdout.trim().to_string()
}

fn commit_file(dir: &Path, rel: &str, text: &str) -> String {
    fs::write(dir.join(rel), text).unwrap();
    run_git(dir, &["add", rel]);
    run_git(dir, &["commit", "-q", "-m", &format!("change {rel}")]);
    run_git(dir, &["rev-parse", "HEAD"])
}

struct RemoveScratch {
    root: PathBuf,
    home: PathBuf,
    origin: PathBuf,
    main_dir: PathBuf,
}
impl Drop for RemoveScratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}
impl RemoveScratch {
    fn new(tag: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let raw =
            std::env::temp_dir().join(format!("airport-rm-{tag}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&raw).unwrap();
        let root = fs::canonicalize(&raw).unwrap();
        let (home, origin, peer, main_dir) = (
            root.join("home"),
            root.join("origin.git"),
            root.join("peer"),
            root.join("alpha"),
        );
        fs::create_dir_all(&home).unwrap();
        let (o, p, m) = (
            origin.to_str().unwrap(),
            peer.to_str().unwrap(),
            main_dir.to_str().unwrap(),
        );
        run_git(&root, &["init", "-q", "--bare", "-b", "main", o]);
        run_git(&root, &["clone", "-q", o, p]);
        fs::write(peer.join("a.txt"), "one").unwrap();
        fs::write(peer.join(".gitignore"), "*.log\n").unwrap();
        run_git(&peer, &["add", "-A"]);
        run_git(&peer, &["commit", "-q", "-m", "initial"]);
        run_git(&peer, &["push", "-q", "origin", "main"]);
        run_git(&root, &["clone", "-q", o, m]);
        Self {
            root,
            home,
            origin,
            main_dir,
        }
    }
    fn repo(&self) -> Repo {
        Repo {
            main: self.main_dir.clone(),
            label: "alpha".into(),
        }
    }
}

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
    let s = RemoveScratch::new("all");
    let now = UNIX_EPOCH + Duration::from_secs(1_796_740_943);
    let (env, clock, tracer) = (
        env_of(&[]),
        FixedClock(now),
        TraceRunner(Mutex::new(Vec::new())),
    );
    let ctx = CopyContext {
        runner: &tracer,
        env: &env,
        clock: &clock,
        uuid: &RandomUuid,
        user_home: s.home.clone(),
        shell: "/bin/sh".into(),
    };

    // Clean copy with committed work and an ignored file: no patch saved, fsmonitor stopped.
    let clean = make_full_copy(&ctx, &s.repo(), &s.main_dir).unwrap();
    let head = commit_file(&clean.path, "c.txt", "committed");
    fs::write(clean.path.join("x.log"), "noise").unwrap();
    let res = remove_copy(&ctx, &s.repo(), &clean);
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
    assert!(
        tracer
            .0
            .lock()
            .unwrap()
            .iter()
            .any(|a| a.contains(&"fsmonitor--daemon".into()) && a.contains(&"stop".into()))
    );

    // Dirty copy: Latin-1 & binary bytes, detached HEAD fallback branch, 29d/30d/31d expiry boundary.
    let dirty = make_full_copy(&ctx, &s.repo(), &s.main_dir).unwrap();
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
    let res = remove_copy(&ctx, &s.repo(), &dirty);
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

    // Unwritable patch keeps copy; drop_fresh respects still_running and kept state.
    let stuck = make_full_copy(&ctx, &s.repo(), &s.main_dir).unwrap();
    fs::write(stuck.path.join("new.txt"), "fresh").unwrap();
    let bad_patch = pdir.join(format!(
        "{}.patch",
        stuck.path.file_name().unwrap().to_string_lossy()
    ));
    fs::create_dir(&bad_patch).unwrap();
    let kept = remove_copy(&ctx, &s.repo(), &stuck);
    assert!(
        kept.kept && stuck.path.join("new.txt").exists() && kept.line.contains("git diff failed")
    );
    assert_eq!(
        drop_fresh(
            &ctx,
            &s.repo(),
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
            &s.repo(),
            &stuck,
            AirportError::new("launch failed"),
            false
        )
        .message
        .starts_with("launch failed; Its working copy stays at")
    );
    fs::remove_dir(&bad_patch).unwrap();
    assert_eq!(
        drop_fresh(
            &ctx,
            &s.repo(),
            &stuck,
            AirportError::new("launch failed"),
            false
        )
        .message,
        "launch failed"
    );
    assert!(!stuck.path.exists());

    // Missing folder still expires old patches; non-worktree directory stays untouched.
    let stale = pdir.join("stale.patch");
    fs::write(&stale, "x").unwrap();
    set_mtime(&stale, old_time);
    let gone = remove_copy(&ctx, &s.repo(), &stuck);
    assert!(
        !gone.kept
            && !stale.exists()
            && gone.line.contains("was gone already")
            && gone
                .line
                .ends_with("; 1 patch file(s) older than 30 days were deleted")
    );

    let plain_dir = s.root.join("no-git-dir");
    fs::create_dir_all(&plain_dir).unwrap();
    let non_wt = remove_copy(
        &ctx,
        &s.repo(),
        &WorkingCopy {
            kind: WorkingCopyKind::Full,
            path: plain_dir,
            branch: "wt/x".into(),
            base: "refs/heads/main".into(),
            subfolder: None,
        },
    );
    assert!(non_wt.kept && non_wt.line.contains("it is not a git working copy"));

    // First close into a fresh patch folder creates it with mode 0700.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let fresh_copy = make_full_copy(&ctx, &s.repo(), &s.main_dir).unwrap();
        fs::write(fresh_copy.path.join("u.txt"), "u").unwrap();
        let alt_repo = Repo {
            main: s.main_dir.clone(),
            label: "fresh-patch-dir".into(),
        };
        assert!(!remove_copy(&ctx, &alt_repo, &fresh_copy).kept);
        let mode = fs::metadata(s.home.join(".airport/wt/fresh-patch-dir"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700);
    }
}
