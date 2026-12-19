use super::*;
use crate::run::SystemRunner;
use crate::test_env::env_of;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Barrier, Mutex};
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
impl SeqUuid {
    fn new(ids: &[&str]) -> Self {
        Self(Mutex::new(ids.iter().map(|s| (*s).into()).collect()))
    }
}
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
        let opts = RunOptions {
            cwd: options.cwd,
            env: &env,
            timeout: options.timeout,
        };
        SystemRunner.run(program, args, opts)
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
        let env = options
            .env
            .iter()
            .map(|(k, v)| ((*k).into(), v.clone()))
            .collect();
        self.calls.lock().unwrap().push((
            program.into(),
            args.iter().map(|s| (*s).into()).collect(),
            env,
            options.timeout,
        ));
        (self.hook)(program, args, &options)
            .unwrap_or_else(|| SandboxRunner.run(program, args, options))
    }
}

fn out(code: i32, stdout: &str, stderr: &str) -> CommandOutput {
    CommandOutput {
        code,
        stdout: stdout.into(),
        stderr: stderr.into(),
    }
}

fn fixed_time() -> SystemTime {
    #[cfg(unix)]
    {
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        (tm.tm_year, tm.tm_mon, tm.tm_mday) = (2026 - 1900, 11, 8);
        (tm.tm_hour, tm.tm_min, tm.tm_sec, tm.tm_isdst) = (14, 42, 23, -1);
        let secs = unsafe { libc::mktime(&mut tm) };
        if secs >= 0 {
            return UNIX_EPOCH + Duration::from_secs(secs as u64);
        }
    }
    UNIX_EPOCH + Duration::from_secs(1_796_740_943)
}

fn is_uuid_v4(s: &str) -> bool {
    regex::Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
        .unwrap()
        .is_match(s)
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

fn git_exit(cwd: &Path, args: &[&str]) -> i32 {
    let opts = RunOptions {
        cwd: Some(cwd),
        ..Default::default()
    };
    SandboxRunner.run("git", args, opts).code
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
        let (o, p, m) = (
            origin.to_str().unwrap(),
            peer.to_str().unwrap(),
            main_dir.to_str().unwrap(),
        );
        run_git(&root, &["init", "-q", "--bare", "-b", "main", o]);
        run_git(&root, &["clone", "-q", o, p]);
        fs::create_dir_all(peer.join("areas/team-a")).unwrap();
        fs::write(peer.join("a.txt"), "one").unwrap();
        fs::write(peer.join("areas/team-a/a.txt"), "a\n").unwrap();
        run_git(&peer, &["add", "-A"]);
        run_git(&peer, &["commit", "-q", "-m", "initial"]);
        run_git(&peer, &["push", "-q", "origin", "main"]);
        run_git(&root, &["clone", "-q", o, m]);
        Self {
            root,
            home,
            peer,
            main_dir,
        }
    }

    fn repo(&self, label: &str) -> Repo {
        Repo {
            main: self.main_dir.clone(),
            label: label.into(),
        }
    }

    fn ctx<'a>(
        &self,
        runner: &'a dyn CommandRunner,
        env: &'a dyn Env,
        clock: &'a dyn Clock,
        uuid: &'a dyn UuidGen,
    ) -> CopyContext<'a> {
        CopyContext {
            runner,
            env,
            clock,
            uuid,
            user_home: self.home.clone(),
            shell: "/bin/sh".into(),
        }
    }

    fn make(&self, runner: &dyn CommandRunner, tower: &Path) -> Result<WorkingCopy, AirportError> {
        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        make_full_copy(
            &self.ctx(runner, &env, &clock, &RandomUuid),
            &self.repo("alpha"),
            tower,
        )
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
    let ctx = s.ctx(&SandboxRunner, &env, &clock, &RandomUuid);
    for (label, expected) in [("..My Repo/Name!!", "My-Repo-Name-"), ("...", "place")] {
        let copy = make_full_copy(&ctx, &s.repo(label), &s.main_dir).unwrap();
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

    let untracked_sub = s.main_dir.join("areas/only-local");
    fs::create_dir_all(&untracked_sub).unwrap();
    assert_eq!(
        s.make(&SandboxRunner, &untracked_sub).unwrap().subfolder,
        None
    );
}

#[test]
fn start_point_handles_ls_remote_errors_hook_cleanup_and_local_fallbacks() {
    let s = Scratch::new("startpt");
    run_git(&s.main_dir, &["remote", "set-head", "origin", "-d"]);
    let ls_trace = Intercept::new(|_, _, _| None);
    assert_eq!(
        s.make(&ls_trace, &s.main_dir).unwrap().base,
        "refs/remotes/origin/main"
    );
    assert!(ls_trace.calls.lock().unwrap().iter().any(|(p, a, e, t)| {
        p == "git"
            && a.contains(&"ls-remote".into())
            && *t == Some(NET_TIMEOUT)
            && e.iter()
                .any(|(k, v)| k == "GIT_SSH_COMMAND" && v.contains("-o BatchMode=yes"))
    }));

    let fail_ls = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"ls-remote"))
            .then(|| out(128, "", "warning: noise\nfatal: auth refused\n"))
    });
    assert!(
        s.make(&fail_ls, &s.main_dir)
            .unwrap_err()
            .message
            .ends_with("git ls-remote --symref origin HEAD failed: fatal: auth refused")
    );

    let empty_ls = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"ls-remote")).then(|| out(0, "deadbeef\tHEAD\n", ""))
    });
    assert_eq!(
        s.make(&empty_ls, &s.main_dir).unwrap_err().message,
        "origin has no default branch to start from"
    );

    let fail_fetch = Intercept::new(|p, a, _| {
        (p == "git" && a.contains(&"fetch"))
            .then(|| out(128, "", "warning: retrying\nfatal: remote down\n"))
    });
    assert!(s.make(&fail_fetch, &s.main_dir).unwrap_err().message.contains("git fetch origin +refs/heads/main:refs/remotes/origin/main failed: fatal: remote down"));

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
    let wt_count = run_git(&s.main_dir, &["worktree", "list", "--porcelain"])
        .lines()
        .filter(|l| l.starts_with("worktree "))
        .count();
    assert_eq!(wt_count, wt_before + 1);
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
    struct RaceUuid<'a>(&'a Barrier, SeqUuid, AtomicBool);
    impl UuidGen for RaceUuid<'_> {
        fn next_uuid_v4(&self) -> String {
            if self.2.swap(false, Ordering::SeqCst) {
                self.0.wait();
            }
            self.1.next_uuid_v4()
        }
    }
    let shared = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    let (env, clock, barrier) = (env_of(&[]), FixedClock(fixed_time()), Barrier::new(2));
    let (env_r, clock_r, s_r, b_r) = (&env, &clock, &s, &barrier);
    let pair: Vec<WorkingCopy> = thread::scope(|scope| {
        let handles: Vec<_> = [
            "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
        ]
        .into_iter()
        .map(|fb| {
            scope.spawn(move || {
                let u = RaceUuid(b_r, SeqUuid::new(&[shared, fb]), AtomicBool::new(true));
                make_full_copy(
                    &s_r.ctx(&SandboxRunner, env_r, clock_r, &u),
                    &s_r.repo("alpha"),
                    &s_r.main_dir,
                )
                .unwrap()
            })
        })
        .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    assert_ne!(pair[0].path, pair[1].path);
    assert!(
        pair.iter()
            .any(|c| c.path == dir.join(format!("{ts}-{shared}")))
    );
    for c in &pair {
        assert_eq!(
            run_git(&c.path, &["symbolic-ref", "--short", "HEAD"]),
            c.branch
        );
    }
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
    let uuids = SeqUuid::new(&ids);
    let copy = make_full_copy(
        &s.ctx(&SandboxRunner, &env, &clock, &uuids),
        &s.repo("alpha"),
        &s.main_dir,
    )
    .unwrap();
    assert_eq!(copy.path, dir.join(format!("{ts}-{}", ids[3])));
    assert!(dir.join(format!("{ts}-{}", ids[0])).is_dir());
    assert_eq!(
        fs::read_to_string(dir.join(format!("{ts}-{}.patch", ids[1]))).unwrap(),
        "x"
    );
    assert_eq!(
        git_exit(
            &s.main_dir,
            &[
                "show-ref",
                "--verify",
                "--quiet",
                &format!("refs/heads/wt/{ts}-{}", ids[2])
            ]
        ),
        0
    );
    assert!(!dir.join(format!("{ts}-{}", ids[2])).exists());
    // Non-AlreadyExists claim error returns immediately without retrying.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let ro_dir = s.home.join(".airport/wt/readonly-place");
        fs::create_dir_all(&ro_dir).unwrap();
        fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o500)).unwrap();
        let u = SeqUuid::new(&["55555555-5555-4555-8555-555555555555"]);
        let err = make_full_copy(
            &s.ctx(&SandboxRunner, &env, &clock, &u),
            &s.repo("readonly-place"),
            &s.main_dir,
        )
        .unwrap_err();
        fs::set_permissions(&ro_dir, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(err.message.contains("cannot create working copy folder"));
    }
}
