use super::*;
use crate::run::SystemRunner;
use crate::test_env::env_of;
use std::collections::{HashSet, VecDeque};
use std::fs::{File, FileTimes};
use std::sync::Mutex;
use std::thread;
use std::time::Instant;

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

struct SeqUuid(Mutex<VecDeque<String>>);
impl UuidGen for SeqUuid {
    fn next_uuid_v4(&self) -> String {
        self.0.lock().unwrap().pop_front().expect("uuid")
    }
}

struct SandboxRunner;
impl CommandRunner for SandboxRunner {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        let mut env = options.env.to_vec();
        env.push(("GIT_CONFIG_NOSYSTEM", "1".into()));
        env.push(("GIT_CONFIG_GLOBAL", "/dev/null".into()));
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
}

type Recorded = (String, Vec<String>, Vec<(String, String)>, Option<Duration>);

struct Intercept<F> {
    calls: Mutex<Vec<Recorded>>,
    hook: F,
}

impl<F: Fn(&str, &[&str], &RunOptions<'_>) -> Option<CommandOutput> + Send + Sync> Intercept<F> {
    fn new(hook: F) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            hook,
        }
    }
}

impl<F: Fn(&str, &[&str], &RunOptions<'_>) -> Option<CommandOutput> + Send + Sync> CommandRunner
    for Intercept<F>
{
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        self.calls.lock().unwrap().push((
            program.into(),
            args.iter().map(|s| (*s).into()).collect(),
            options
                .env
                .iter()
                .map(|(k, v)| ((*k).into(), v.clone()))
                .collect(),
            options.timeout,
        ));
        (self.hook)(program, args, &options)
            .unwrap_or_else(|| SandboxRunner.run(program, args, options))
    }
}

fn fixed_time() -> SystemTime {
    UNIX_EPOCH + Duration::from_secs(1_796_740_943)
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
    let out = SandboxRunner.run(
        "git",
        &full,
        RunOptions {
            cwd: Some(cwd),
            ..Default::default()
        },
    );
    assert_eq!(out.code, 0, "git {args:?}: {}", out.stderr);
    out.stdout.trim().to_string()
}

fn git_exit(cwd: &Path, args: &[&str]) -> i32 {
    SandboxRunner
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

fn commit_file(dir: &Path, rel: &str, text: &str) -> String {
    let full = dir.join(rel);
    if let Some(p) = full.parent() {
        fs::create_dir_all(p).unwrap();
    }
    fs::write(&full, text).unwrap();
    run_git(dir, &["add", rel]);
    run_git(dir, &["commit", "-q", "-m", &format!("change {rel}")]);
    run_git(dir, &["rev-parse", "HEAD"])
}

struct Scratch {
    root: PathBuf,
    home: PathBuf,
    origin: PathBuf,
    peer: PathBuf,
    main_dir: PathBuf,
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

impl Scratch {
    fn new(tag: &str) -> Self {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let raw = std::env::temp_dir().join(format!(
            "airport-copies-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&raw).unwrap();
        let root = fs::canonicalize(&raw).unwrap();
        let (home, origin, peer, main_dir) = (
            root.join("home"),
            root.join("origin.git"),
            root.join("peer"),
            root.join("alpha"),
        );
        fs::create_dir_all(&home).unwrap();
        run_git(
            &root,
            &[
                "init",
                "-q",
                "--bare",
                "-b",
                "main",
                origin.to_str().unwrap(),
            ],
        );
        run_git(
            &root,
            &[
                "clone",
                "-q",
                origin.to_str().unwrap(),
                peer.to_str().unwrap(),
            ],
        );
        fs::create_dir_all(peer.join("areas/team-a")).unwrap();
        fs::write(peer.join("a.txt"), "one").unwrap();
        fs::write(peer.join("areas/team-a/a.txt"), "a\n").unwrap();
        run_git(&peer, &["add", "-A"]);
        run_git(&peer, &["commit", "-q", "-m", "initial"]);
        run_git(&peer, &["push", "-q", "origin", "main"]);
        run_git(
            &root,
            &[
                "clone",
                "-q",
                origin.to_str().unwrap(),
                main_dir.to_str().unwrap(),
            ],
        );
        Self {
            root,
            home,
            origin,
            peer,
            main_dir,
        }
    }

    fn repo(&self) -> Repo {
        Repo {
            main: self.main_dir.clone(),
            label: "alpha".into(),
        }
    }

    fn make(&self, runner: &dyn CommandRunner, tower: &Path) -> Result<WorkingCopy, AirportError> {
        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        let ctx = CopyContext {
            runner,
            env: &env,
            clock: &clock,
            uuid: &RandomUuid,
            user_home: self.home.clone(),
            shell: "/bin/sh".into(),
        };
        make_full_copy(&ctx, &self.repo(), tower)
    }
}

#[test]
fn subfolder_of_could_not_make_and_folder_name_match_rules() {
    let s = Scratch::new("sub");
    assert_eq!(
        subfolder_of(&s.main_dir, &s.main_dir.join("areas/team-a")),
        Some("areas/team-a".into())
    );
    assert_eq!(subfolder_of(&s.main_dir, &s.main_dir), None);
    assert_eq!(subfolder_of(&s.main_dir, &s.root.join("other")), None);
    assert_eq!(
        could_not_make("heron-1", AirportError::new("boom")).message,
        "flight heron-1: could not make its working copy: boom"
    );
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let ctx = CopyContext {
        runner: &SandboxRunner,
        env: &env,
        clock: &clock,
        uuid: &RandomUuid,
        user_home: s.home.clone(),
        shell: "/bin/sh".into(),
    };
    for (label, expected) in [("..My Repo/Name!!", "My-Repo-Name-"), ("...", "place")] {
        let repo = Repo {
            main: s.main_dir.clone(),
            label: label.into(),
        };
        let copy = make_full_copy(&ctx, &repo, &s.main_dir).unwrap();
        assert_eq!(
            copy.path.parent().unwrap(),
            s.home.join(".airport/wt").join(expected)
        );
    }
}

#[test]
fn full_copy_fetches_origin_tip_uses_no_track_and_detects_nested_subfolder() {
    let s = Scratch::new("plain");
    let pushed = commit_file(&s.peer, "b.txt", "two");
    run_git(&s.peer, &["push", "-q", "origin", "main"]);
    let runner = Intercept::new(|_, _, _| None);
    let copy = s.make(&runner, &s.main_dir.join("areas/team-a")).unwrap();
    assert_eq!(copy.kind, WorkingCopyKind::Full);
    assert_eq!(copy.base, "refs/remotes/origin/main");
    assert_eq!(copy.subfolder.as_deref(), Some("areas/team-a"));
    assert_eq!(run_git(&copy.path, &["rev-parse", "HEAD"]), pushed);
    assert_ne!(
        git_exit(
            &copy.path,
            &["config", "--get", &format!("branch.{}.remote", copy.branch)]
        ),
        0
    );
    let calls = runner.calls.lock().unwrap();
    assert!(calls.iter().any(|(p, a, ..)| p == "git"
        && a.contains(&"-b".into())
        && a.contains(&"--no-track".into())
        && !a.contains(&"--detach".into())));
    assert!(calls.iter().any(|(p, a, e, t)| {
        p == "git"
            && a.contains(&"fetch".into())
            && *t == Some(NET_TIMEOUT)
            && e.iter()
                .any(|(k, v)| k == "GIT_SSH_COMMAND" && v.contains("-o BatchMode=yes"))
            && e.iter().any(|(k, v)| k == "LC_ALL" && v == "C")
    }));
}

#[test]
fn start_point_handles_ls_remote_fetch_failure_and_local_fallbacks() {
    let s = Scratch::new("startpt");
    run_git(&s.main_dir, &["remote", "set-head", "origin", "-d"]);
    assert_eq!(
        s.make(&SandboxRunner, &s.main_dir).unwrap().base,
        "refs/remotes/origin/main"
    );

    let fail_fetch = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"fetch")).then(|| CommandOutput {
            code: 128,
            stdout: String::new(),
            stderr: "fatal: remote down\n".into(),
        })
    });
    let err = s.make(&fail_fetch, &s.main_dir).unwrap_err();
    assert!(err.message.contains(
        "git fetch origin +refs/heads/main:refs/remotes/origin/main failed: fatal: remote down"
    ));

    let fail_add = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"worktree") && a.contains(&"add")).then(|| CommandOutput {
            code: 1,
            stdout: String::new(),
            stderr: "fatal: hook failed\n".into(),
        })
    });
    let err = s.make(&fail_add, &s.main_dir).unwrap_err();
    assert!(err.message.contains("git worktree add") && err.message.contains("fatal: hook failed"));

    run_git(&s.main_dir, &["remote", "remove", "origin"]);
    assert_eq!(
        s.make(&SandboxRunner, &s.main_dir).unwrap().base,
        "refs/heads/main"
    );
    run_git(&s.main_dir, &["branch", "-m", "main", "master"]);
    assert_eq!(
        s.make(&SandboxRunner, &s.main_dir).unwrap().base,
        "refs/heads/master"
    );
    run_git(&s.main_dir, &["branch", "-m", "master", "trunk"]);
    assert!(
        s.make(&SandboxRunner, &s.main_dir)
            .unwrap_err()
            .message
            .contains("has no origin and no local main or master branch")
    );
}

#[test]
fn concurrent_claims_and_occupied_name_resampling_succeed() {
    let s = Scratch::new("conc");
    let s_ref = &s;
    let copies: Vec<WorkingCopy> = thread::scope(|scope| {
        (0..7)
            .map(|i| {
                scope.spawn(move || {
                    // Slight stagger avoids git's own internal .git/worktrees/*/commondir race
                    // while keeping all 7 claims overlapping at the same clock timestamp.
                    thread::sleep(Duration::from_millis(i * 30));
                    s_ref.make(&SandboxRunner, &s_ref.main_dir).unwrap()
                })
            })
            .collect::<Vec<_>>()
            .into_iter()
            .map(|h| h.join().unwrap())
            .collect()
    });
    assert_eq!(
        copies.iter().map(|c| &c.path).collect::<HashSet<_>>().len(),
        7
    );
    assert_eq!(
        copies
            .iter()
            .map(|c| &c.branch)
            .collect::<HashSet<_>>()
            .len(),
        7
    );

    let ts = stamp_of(fixed_time());
    let dir = s.home.join(".airport/wt/alpha");
    let ids = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
        "33333333-3333-4333-8333-333333333333",
        "44444444-4444-4444-8444-444444444444",
    ];
    fs::create_dir(dir.join(format!("{ts}-{}", ids[0]))).unwrap();
    fs::write(dir.join(format!("{ts}-{}.patch", ids[1])), "x").unwrap();
    run_git(&s.main_dir, &["branch", &format!("wt/{ts}-{}", ids[2])]);
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let uuids = SeqUuid(Mutex::new(VecDeque::from(ids.map(String::from))));
    let ctx = CopyContext {
        runner: &SandboxRunner,
        env: &env,
        clock: &clock,
        uuid: &uuids,
        user_home: s.home.clone(),
        shell: "/bin/sh".into(),
    };
    let copy = make_full_copy(&ctx, &s.repo(), &s.main_dir).unwrap();
    assert_eq!(copy.path, dir.join(format!("{ts}-{}", ids[3])));
}

#[test]
fn remove_copy_saves_binary_patches_counts_ignored_handles_detached_head_and_expires_patches() {
    let s = Scratch::new("remove");
    fs::write(s.peer.join(".gitignore"), "*.log\n").unwrap();
    run_git(&s.peer, &["add", ".gitignore"]);
    run_git(&s.peer, &["commit", "-q", "-m", "ignore"]);
    run_git(&s.peer, &["push", "-q", "origin", "main"]);
    let (env, now) = (env_of(&[]), fixed_time());
    let clock = FixedClock(now);
    let runner = Intercept::new(|_, _, _| None);
    let ctx = CopyContext {
        runner: &runner,
        env: &env,
        clock: &clock,
        uuid: &RandomUuid,
        user_home: s.home.clone(),
        shell: "/bin/sh".into(),
    };

    // Clean copy with committed change and an ignored file.
    let clean = s.make(&SandboxRunner, &s.main_dir).unwrap();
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
    assert!(
        runner
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|(p, a, ..)| p == "git"
                && a.contains(&"fsmonitor--daemon".into())
                && a.contains(&"stop".into()))
    );

    // Dirty copy with non-UTF-8 & binary bytes, detached HEAD, and 30-day patch expiry.
    let dirty = s.make(&SandboxRunner, &s.main_dir).unwrap();
    run_git(&dirty.path, &["checkout", "-q", "--detach"]);
    let loose_head = commit_file(&dirty.path, "loose.txt", "loose");
    let (latin, bin) = (b"caf\xe9\n", b"\x00\xff\xfe\x80\x00\x01");
    fs::write(dirty.path.join("latin.txt"), latin).unwrap();
    fs::write(dirty.path.join("blob.bin"), bin).unwrap();
    let pdir = dirty.path.parent().unwrap();
    let old_time = now - Duration::from_secs(31 * 86_400);
    for name in ["old.patch", "old.txt", "young.patch"] {
        let p = pdir.join(name);
        fs::write(&p, "x").unwrap();
        if name.starts_with("old") {
            File::options()
                .write(true)
                .open(&p)
                .unwrap()
                .set_times(FileTimes::new().set_modified(old_time))
                .unwrap();
        }
    }
    let res = remove_copy(&ctx, &s.repo(), &dirty);
    let fallback = format!("{}-head-{}", dirty.branch, unix_ms(now));
    assert!(!res.kept && run_git(&s.main_dir, &["rev-parse", &fallback]) == loose_head);
    assert!(
        res.line.contains(&fallback)
            && res
                .line
                .ends_with("; 1 patch file(s) older than 30 days were deleted")
    );
    assert!(
        !pdir.join("old.patch").exists()
            && pdir.join("old.txt").exists()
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
    assert_eq!(fs::read(fresh.join("latin.txt")).unwrap(), latin);
    assert_eq!(fs::read(fresh.join("blob.bin")).unwrap(), bin);

    // Unwritable patch keeps copy; drop_fresh respects still_running and kept state.
    let stuck = s.make(&SandboxRunner, &s.main_dir).unwrap();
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

    // Missing folder still expires old patches.
    let stale = pdir.join("stale.patch");
    fs::write(&stale, "x").unwrap();
    File::options()
        .write(true)
        .open(&stale)
        .unwrap()
        .set_times(FileTimes::new().set_modified(old_time))
        .unwrap();
    let gone = remove_copy(&ctx, &s.repo(), &stuck);
    assert!(
        !gone.kept
            && !stale.exists()
            && gone.line.contains("was gone already")
            && gone
                .line
                .ends_with("; 1 patch file(s) older than 30 days were deleted")
    );
}
