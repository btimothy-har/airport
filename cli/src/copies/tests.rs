use super::*;
use crate::run::SystemRunner;
use crate::test_env::env_of;
use std::collections::VecDeque;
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
    #[cfg(unix)]
    {
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        tm.tm_year = 2026 - 1900;
        tm.tm_mon = 11;
        tm.tm_mday = 8;
        tm.tm_hour = 14;
        tm.tm_min = 42;
        tm.tm_sec = 23;
        tm.tm_isdst = -1;
        let secs = unsafe { libc::mktime(&mut tm) };
        if secs >= 0 {
            return UNIX_EPOCH + Duration::from_secs(secs as u64);
        }
    }
    UNIX_EPOCH + Duration::from_secs(1_796_740_943)
}

fn is_uuid_v4(s: &str) -> bool {
    let re =
        regex::Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
            .unwrap();
    re.is_match(s)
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
fn full_copy_fetches_origin_tip_preserves_ssh_command_and_handles_nested_subfolder() {
    let s = Scratch::new("plain");
    let pushed = commit_file(&s.peer, "b.txt", "two");
    run_git(&s.peer, &["push", "-q", "origin", "main"]);
    run_git(
        &s.main_dir,
        &["config", "core.sshCommand", "ssh -i /custom/key"],
    );
    let runner = Intercept::new(|_, _, _| None);
    let copy = s.make(&runner, &s.main_dir.join("areas/team-a")).unwrap();
    assert_eq!(copy.kind, WorkingCopyKind::Full);
    assert_eq!(copy.base, "refs/remotes/origin/main");
    assert_eq!(copy.subfolder.as_deref(), Some("areas/team-a"));
    let name = copy.path.file_name().unwrap().to_string_lossy();
    let uuid_part = name
        .strip_prefix("20261208-144223-")
        .expect("local timestamp prefix");
    assert!(is_uuid_v4(uuid_part), "not UUIDv4: {uuid_part}");
    assert_eq!(run_git(&copy.path, &["rev-parse", "HEAD"]), pushed);
    assert_ne!(
        git_exit(
            &copy.path,
            &["config", "--get", &format!("branch.{}.remote", copy.branch)]
        ),
        0
    );
    let calls = runner.calls.lock().unwrap();
    assert!(calls.iter().any(|(p, a, e, t)| {
        p == "git"
            && a.contains(&"fetch".into())
            && *t == Some(NET_TIMEOUT)
            && e.iter()
                .any(|(k, v)| k == "GIT_SSH_COMMAND" && v == "ssh -i /custom/key -o BatchMode=yes")
            && e.iter().any(|(k, v)| k == "LC_ALL" && v == "C")
    }));

    // Tower in a local subfolder absent from base falls back to subfolder: None.
    let untracked_sub = s.main_dir.join("areas/only-local");
    fs::create_dir_all(&untracked_sub).unwrap();
    let c2 = s.make(&SandboxRunner, &untracked_sub).unwrap();
    assert_eq!(c2.subfolder, None);
}

#[test]
fn start_point_handles_ls_remote_errors_hook_cleanup_and_local_fallbacks() {
    let s = Scratch::new("startpt");
    run_git(&s.main_dir, &["remote", "set-head", "origin", "-d"]);
    assert_eq!(
        s.make(&SandboxRunner, &s.main_dir).unwrap().base,
        "refs/remotes/origin/main"
    );

    let fail_ls = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"ls-remote")).then(|| CommandOutput {
            code: 128,
            stdout: String::new(),
            stderr: "warning: noise\nfatal: auth refused\n".into(),
        })
    });
    assert!(
        s.make(&fail_ls, &s.main_dir)
            .unwrap_err()
            .message
            .ends_with("git ls-remote --symref origin HEAD failed: fatal: auth refused")
    );

    let empty_ls = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"ls-remote")).then(|| CommandOutput {
            code: 0,
            stdout: "deadbeef\tHEAD\n".into(),
            stderr: String::new(),
        })
    });
    assert_eq!(
        s.make(&empty_ls, &s.main_dir).unwrap_err().message,
        "origin has no default branch to start from"
    );

    let fail_fetch = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"fetch")).then(|| CommandOutput {
            code: 128,
            stdout: String::new(),
            stderr: "warning: retrying\nfatal: remote down\n".into(),
        })
    });
    assert!(
        s.make(&fail_fetch, &s.main_dir)
            .unwrap_err()
            .message
            .contains("git fetch origin +refs/heads/main:refs/remotes/origin/main failed: fatal: remote down")
    );

    // Real failing post-checkout hook leaves no folder and no worktree registration.
    let hooks = s.root.join("fail-hooks");
    fs::create_dir_all(&hooks).unwrap();
    let hook = hooks.join("post-checkout");
    fs::write(&hook, "#!/bin/sh\necho 'fatal: hook boom' >&2\nexit 1\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).unwrap();
    }
    run_git(
        &s.main_dir,
        &["config", "core.hooksPath", hooks.to_str().unwrap()],
    );
    let wt_before = fs::read_dir(s.home.join(".airport/wt/alpha"))
        .unwrap()
        .count();
    let err = s.make(&SandboxRunner, &s.main_dir).unwrap_err();
    assert!(err.message.contains("git worktree add") && err.message.contains("fatal: hook boom"));
    assert_eq!(
        fs::read_dir(s.home.join(".airport/wt/alpha"))
            .unwrap()
            .count(),
        wt_before
    );
    assert_eq!(
        run_git(&s.main_dir, &["worktree", "list", "--porcelain"])
            .lines()
            .filter(|l| l.starts_with("worktree "))
            .count(),
        wt_before + 1
    );
    run_git(&s.main_dir, &["config", "--unset", "core.hooksPath"]);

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
fn atomic_claim_resampling_and_non_eexist_failure_match_rules() {
    let s = Scratch::new("conc");
    let ts = "20261208-144223";
    let dir = s.home.join(".airport/wt/alpha");
    fs::create_dir_all(&dir).unwrap();

    // Deterministic atomic-claim collision: two threads race on the same first UUID behind a barrier.
    let shared = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let barrier = std::sync::Barrier::new(2);
    struct RaceUuid<'a> {
        barrier: &'a std::sync::Barrier,
        seq: Mutex<VecDeque<String>>,
        first: std::sync::atomic::AtomicBool,
    }
    impl UuidGen for RaceUuid<'_> {
        fn next_uuid_v4(&self) -> String {
            if self.first.swap(false, std::sync::atomic::Ordering::SeqCst) {
                self.barrier.wait();
            }
            self.seq.lock().unwrap().pop_front().expect("uuid")
        }
    }
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    let (env_r, clock_r, s_r, b_r) = (&env, &clock, &s, &barrier);
    let pair: Vec<WorkingCopy> = thread::scope(|scope| {
        [
            "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        ]
        .into_iter()
        .map(|fallback| {
            scope.spawn(move || {
                let uuids = RaceUuid {
                    barrier: b_r,
                    seq: Mutex::new(VecDeque::from([shared.into(), fallback.into()])),
                    first: std::sync::atomic::AtomicBool::new(true),
                };
                let ctx = CopyContext {
                    runner: &SandboxRunner,
                    env: env_r,
                    clock: clock_r,
                    uuid: &uuids,
                    user_home: s_r.home.clone(),
                    shell: "/bin/sh".into(),
                };
                make_full_copy(&ctx, &s_r.repo(), &s_r.main_dir).unwrap()
            })
        })
        .collect::<Vec<_>>()
        .into_iter()
        .map(|h| h.join().unwrap())
        .collect()
    });
    assert_ne!(pair[0].path, pair[1].path);
    assert!(
        pair.iter()
            .any(|c| c.path == dir.join(format!("{ts}-{shared}")))
    );

    // Resampling skips occupied folder, sibling .patch, and existing branch (removing its temp dir).
    let ids = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
        "33333333-3333-4333-8333-333333333333",
        "44444444-4444-4444-8444-444444444444",
    ];
    fs::create_dir(dir.join(format!("{ts}-{}", ids[0]))).unwrap();
    fs::write(dir.join(format!("{ts}-{}.patch", ids[1])), "x").unwrap();
    run_git(&s.main_dir, &["branch", &format!("wt/{ts}-{}", ids[2])]);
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
    assert!(!dir.join(format!("{ts}-{}", ids[2])).exists());

    // Non-AlreadyExists claim error returns immediately without retrying.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let ro_label = "readonly-place";
        let ro_dir = s.home.join(".airport/wt").join(ro_label);
        fs::create_dir_all(&ro_dir).unwrap();
        fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o500)).unwrap();
        let one_uuid = SeqUuid(Mutex::new(VecDeque::from([
            "55555555-5555-4555-8555-555555555555".into(),
        ])));
        let ro_ctx = CopyContext {
            runner: &SandboxRunner,
            env: &env,
            clock: &clock,
            uuid: &one_uuid,
            user_home: s.home.clone(),
            shell: "/bin/sh".into(),
        };
        let ro_repo = Repo {
            main: s.main_dir.clone(),
            label: ro_label.into(),
        };
        let err = make_full_copy(&ro_ctx, &ro_repo, &s.main_dir).unwrap_err();
        fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(err.message.contains("cannot create working copy folder"));
    }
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
    assert!(!clean.path.with_extension("patch").exists());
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
    let boundary_time = now - Duration::from_secs(30 * 86_400);
    let young_time = now - Duration::from_secs(29 * 86_400);
    for (name, mtime) in [
        ("old.patch", old_time),
        ("old.txt", old_time),
        ("boundary.patch", boundary_time),
        ("young.patch", young_time),
    ] {
        let p = pdir.join(name);
        fs::write(&p, "x").unwrap();
        File::options()
            .write(true)
            .open(&p)
            .unwrap()
            .set_times(FileTimes::new().set_modified(mtime))
            .unwrap();
    }
    let res = remove_copy(&ctx, &s.repo(), &dirty);
    let expected_ms = now.duration_since(UNIX_EPOCH).unwrap().as_millis();
    let fallback = format!("{}-head-{expected_ms}", dirty.branch);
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

    // Folder that lost its .git entry stays without touching any enclosing repo.
    let plain_dir = s.root.join("no-git-dir");
    fs::create_dir_all(&plain_dir).unwrap();
    let non_wt = remove_copy(
        &ctx,
        &s.repo(),
        &WorkingCopy {
            kind: WorkingCopyKind::Full,
            path: plain_dir.clone(),
            branch: "wt/x".into(),
            base: "refs/heads/main".into(),
            subfolder: None,
        },
    );
    assert!(non_wt.kept && non_wt.line.contains("it is not a git working copy"));
}
