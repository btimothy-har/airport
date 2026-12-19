use super::{
    CopyContext, PlaceSettings, RandomUuid, Repo, ServerCopyOptions, UuidGen, WorkingCopy,
    make_copy, make_full_copy,
};
use crate::run::{CommandOutput, CommandRunner, RunOptions, SystemRunner};
use crate::test_env::env_of;
use crate::{AirportError, Clock, Env};
use std::collections::VecDeque;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub(super) struct FixedClock(pub(super) SystemTime);
impl Clock for FixedClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, _: Duration) {}
    fn epoch_ms(&self) -> i64 {
        self.0
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as i64
    }
}

pub(super) struct SeqUuid(Mutex<VecDeque<String>>);
impl SeqUuid {
    pub(super) fn new(ids: &[&str]) -> Self {
        Self(Mutex::new(ids.iter().map(|s| (*s).into()).collect()))
    }
}
impl UuidGen for SeqUuid {
    fn next_uuid_v4(&self) -> String {
        self.0.lock().unwrap().pop_front().expect("uuid")
    }
}

pub(super) struct SandboxRunner;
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

pub(super) type Recorded = (String, Vec<String>, Vec<(String, String)>, Option<Duration>);

pub(super) struct Intercept<F> {
    pub(super) calls: Mutex<Vec<Recorded>>,
    hook: F,
}
impl<F: Fn(&str, &[&str], &RunOptions<'_>) -> Option<CommandOutput> + Send + Sync> Intercept<F> {
    pub(super) fn new(hook: F) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            hook,
        }
    }
    pub(super) fn git_calls(&self) -> Vec<Vec<String>> {
        let g = self.calls.lock().unwrap();
        g.iter()
            .filter(|(p, ..)| p == "git")
            .map(|(_, a, ..)| a.clone())
            .collect()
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

pub(super) fn cmd_out(code: i32, stdout: &str, stderr: &str) -> CommandOutput {
    CommandOutput {
        code,
        stdout: stdout.into(),
        stderr: stderr.into(),
    }
}

pub(super) fn fixed_time() -> SystemTime {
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

pub(super) fn is_uuid_v4(s: &str) -> bool {
    regex::Regex::new(r"^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
        .unwrap()
        .is_match(s)
}

pub(super) fn run_git(cwd: &Path, args: &[&str]) -> String {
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

pub(super) fn git_exit(cwd: &Path, args: &[&str]) -> i32 {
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

pub(super) fn commit_file(dir: &Path, rel: &str, text: &str) -> String {
    let full = dir.join(rel);
    if let Some(p) = full.parent() {
        fs::create_dir_all(p).unwrap();
    }
    fs::write(&full, text).unwrap();
    run_git(dir, &["add", rel]);
    run_git(dir, &["commit", "-q", "-m", &format!("change {rel}")]);
    run_git(dir, &["rev-parse", "HEAD"])
}

pub(super) struct Scratch {
    pub(super) root: PathBuf,
    pub(super) home: PathBuf,
    pub(super) origin: PathBuf,
    pub(super) peer: PathBuf,
    pub(super) main_dir: PathBuf,
    pub(super) wt_root: PathBuf,
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

impl Scratch {
    pub(super) fn new(tag: &str) -> Self {
        Self::build(tag, false)
    }

    pub(super) fn new_sparse(tag: &str) -> Self {
        Self::build(tag, true)
    }

    fn build(tag: &str, sparse: bool) -> Self {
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
        let (home, origin, peer, main_dir, wt_root) = (
            root.join("home"),
            root.join("origin.git"),
            root.join("peer"),
            root.join("alpha"),
            root.join("wt-root"),
        );
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&wt_root).unwrap();
        let (o, p, m) = (
            origin.to_str().unwrap(),
            peer.to_str().unwrap(),
            main_dir.to_str().unwrap(),
        );
        run_git(&root, &["init", "-q", "--bare", "-b", "main", o]);
        run_git(&root, &["clone", "-q", o, p]);
        for rel in ["areas/team-a", "areas/team-b", "tools/meta"] {
            fs::create_dir_all(peer.join(rel)).unwrap();
        }
        fs::write(peer.join("a.txt"), "one").unwrap();
        fs::write(peer.join(".gitignore"), "*.log\n").unwrap();
        fs::write(peer.join("areas/team-a/a.txt"), "a\n").unwrap();
        fs::write(peer.join("areas/team-b/b.txt"), "b\n").unwrap();
        fs::write(peer.join("tools/meta/cfg.yml"), "ok: true\n").unwrap();
        run_git(&peer, &["add", "-A"]);
        run_git(&peer, &["commit", "-q", "-m", "initial"]);
        run_git(&peer, &["push", "-q", "origin", "main"]);
        if sparse {
            run_git(&root, &["clone", "-q", "--no-checkout", o, m]);
            run_git(&main_dir, &["sparse-checkout", "init", "--cone"]);
            run_git(
                &main_dir,
                &[
                    "sparse-checkout",
                    "set",
                    "areas/team-a",
                    "areas/team-b",
                    "tools/meta",
                ],
            );
            run_git(&main_dir, &["checkout", "-q", "main"]);
        } else {
            run_git(&root, &["clone", "-q", o, m]);
        }
        Self {
            root,
            home,
            origin,
            peer,
            main_dir,
            wt_root,
        }
    }

    pub(super) fn repo(&self, label: &str) -> Repo {
        Repo {
            main: self.main_dir.clone(),
            label: label.into(),
        }
    }

    pub(super) fn ctx<'a>(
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

    pub(super) fn make_full(
        &self,
        runner: &dyn CommandRunner,
        tower: &Path,
    ) -> Result<WorkingCopy, AirportError> {
        let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
        make_full_copy(
            &self.ctx(runner, &env, &clock, &RandomUuid),
            &self.repo("alpha"),
            tower,
        )
    }
}

pub(super) fn place_of(
    s: &Scratch,
    wt: Option<&Path>,
    extra: &[&str],
    setup: Option<&str>,
) -> PlaceSettings {
    PlaceSettings {
        folder: s.main_dir.to_string_lossy().into(),
        worktree_folder: wt.map(|p| p.to_string_lossy().into()),
        extra_paths: extra.iter().map(|p| (*p).into()).collect(),
        setup_command: setup.map(String::from),
        updated_at: 1,
    }
}

pub(super) fn make_with(
    s: &Scratch,
    runner: &dyn CommandRunner,
    flight: &str,
    tower: &Path,
    place: Option<&PlaceSettings>,
) -> Result<WorkingCopy, AirportError> {
    let (env, clock) = (env_of(&[]), FixedClock(fixed_time()));
    make_copy(
        &s.ctx(runner, &env, &clock, &RandomUuid),
        &s.repo("alpha"),
        flight,
        ServerCopyOptions {
            tower_dir: tower,
            place,
        },
    )
}
