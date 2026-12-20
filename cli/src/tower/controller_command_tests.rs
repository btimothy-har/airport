use super::controller_command::{
    CONTROLLER_TEMPLATE, SpacePaths, controller_argv, controller_folder, controller_role,
    shell_line, write_role,
};
use super::tower_lock::{
    TOWER_LOCK_STALE_MS, TOWER_LOCK_WAIT_MS, take_tower_lock, with_tower_lock,
};
use super::types::{AppSpace, AppTab, AppTerminal};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::{Clock, SystemClock};
use std::cell::Cell;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct TempDir(PathBuf);
impl TempDir {
    fn new(tag: &str) -> Self {
        let ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir =
            std::env::temp_dir().join(format!("airport-cc-{tag}-{}-{ns}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        Self(fs::canonicalize(&dir).unwrap())
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

struct FakeRunner<F>(F);
impl<F: Fn(&str, &[&str], Option<&Path>) -> CommandOutput + Send + Sync> CommandRunner
    for FakeRunner<F>
{
    fn run(&self, prog: &str, args: &[&str], opts: RunOptions<'_>) -> CommandOutput {
        (self.0)(prog, args, opts.cwd)
    }
}

fn out(code: i32, stdout: &str, stderr: &str) -> CommandOutput {
    CommandOutput {
        code,
        stdout: stdout.into(),
        stderr: stderr.into(),
    }
}

fn app_space(folder: &Path, terminals: &[&str]) -> AppSpace {
    let terms = terminals
        .iter()
        .map(|t| AppTerminal {
            terminal: (*t).into(),
            pane: "p1".into(),
        })
        .collect();
    AppSpace {
        id: "sp1".into(),
        folder: folder.display().to_string(),
        machine: Some(None),
        tabs: vec![AppTab {
            id: "tb1".into(),
            name: "1".into(),
            terminals: terms,
        }],
        active: false,
    }
}

#[test]
fn controller_argv_builds_expected_words_with_allow_home_and_server_env() {
    let (i, c) = (Path::new("/i"), Path::new("/c"));
    let p = SpacePaths::new(c, "sp1").unwrap();
    let expected = [
        "env",
        "AIRPORT_ROLE=controller",
        "AIRPORT_HOME=/c",
        "AIRPORT_SPACE=sp1",
        "/i/omp-session/controller/controller.sh",
        "--system-prompt-template=/c/spaces/sp1/controller.md",
        "--extension=/i/omp-session/shared/extension.ts",
        "--plugin-dir=/i/prompts/commands",
        "--plugin-dir=/i/prompts",
        "--config=/i/omp-session/controller/controller.yml",
        "--session-dir=/c/spaces/sp1/sessions",
        "--continue",
    ];
    assert_eq!(controller_argv(i, c, "sp1", &p, false, None), expected);
    assert_eq!(
        controller_argv(i, c, "sp1", &p, true, None)[5],
        "--allow-home"
    );

    let srv = [
        ("AIRPORT_SERVER_URL_FILE".into(), "/s/url".into()),
        ("AIRPORT_TOKEN_FILE".into(), "/c/tok".into()),
    ];
    let with_srv = controller_argv(i, c, "sp1", &p, false, Some(&srv));
    let prefix = [
        "env",
        "-u",
        "AIRPORT_ADMIN_TOKEN_FILE",
        "AIRPORT_SERVER_URL_FILE=/s/url",
        "AIRPORT_TOKEN_FILE=/c/tok",
        "AIRPORT_ROLE=controller",
    ];
    assert_eq!(&with_srv[..6], &prefix);
    assert!(SpacePaths::new(c, "bad/id").is_err());
}

#[test]
fn shell_line_quotes_only_what_a_shell_would_split_or_expand() {
    let cases: &[(&[&str], &str)] = &[
        (&["env", "A=b c", "omp"], "env 'A=b c' omp"),
        (&["echo", "it's"], "echo 'it'\\''s'"),
        (&["a", ""], "a ''"),
        (
            &[
                "env",
                "AIRPORT_PID=0",
                "omp",
                "--s=/a/b_c-d/e.f",
                "x@y:z,1%+",
            ],
            "env AIRPORT_PID=0 omp --s=/a/b_c-d/e.f x@y:z,1%+",
        ),
        (&["omp", "--x=$HOME/a*"], "omp '--x=$HOME/a*'"),
    ];
    for (words, expected) in cases {
        let owned: Vec<String> = words.iter().map(|s| (*s).into()).collect();
        assert_eq!(shell_line(&owned), *expected);
    }
}

#[test]
fn controller_role_and_write_role_fill_tokens_once_and_escape_omp_tags() {
    let rendered = controller_role(
        "of {{label}}\n{{scope}}\nkeep {{other}}",
        "{{scope}} {%x%} {#y#}",
        true,
    );
    assert!(rendered.starts_with("of { {scope}} { %x%} { #y#}\nFlights work in this repository"));
    assert!(rendered.ends_with("\nkeep {{other}}"));

    let tmp = TempDir::new("role");
    let install = tmp.0.join("install");
    let tpl_path = install.join(CONTROLLER_TEMPLATE);
    fs::create_dir_all(tpl_path.parent().unwrap()).unwrap();
    fs::write(&tpl_path, "controller of {{label}}\n{{scope}}\n").unwrap();

    let p = SpacePaths::new(&tmp.0.join("home"), "sp1").unwrap();
    write_role(&install, &p, "plain", false).unwrap();
    let text = fs::read_to_string(&p.role).unwrap();
    assert!(text.starts_with("controller of plain\nThis tower is not in a repository:"));
}

#[test]
fn controller_folder_resolves_git_main_checkout_plain_folder_home_and_errors() {
    let tmp = TempDir::new("folder");
    let (repo, plain, home) = (tmp.0.join("alpha"), tmp.0.join("plain"), tmp.0.join("home"));
    let gone = plain.join("gone");
    fs::create_dir_all(repo.join(".git")).unwrap();
    fs::create_dir_all(&plain).unwrap();
    fs::create_dir_all(&home).unwrap();

    let (repo_s, plain_s, home_s) = (
        repo.display().to_string(),
        plain.display().to_string(),
        home.display().to_string(),
    );
    let git_dir = repo.join(".git").display().to_string();
    let not_git = "fatal: not a git repository (or any of the parent directories): .git\n";

    let r = FakeRunner(
        |prog: &str, args: &[&str], cwd: Option<&Path>| match (prog, args[0]) {
            ("hc", "get") => match args[1] {
                "t-repo" => out(
                    0,
                    &format!(r#"{{"cwd":"{plain_s}","foreground":{{"cwd":"{repo_s}"}}}}"#),
                    "",
                ),
                "t-plain" => out(0, &format!(r#"{{"cwd":"{plain_s}"}}"#), ""),
                "t-home" => out(0, &format!(r#"{{"cwd":"{home_s}"}}"#), ""),
                _ => out(1, "", r#"{"error":{"message":"no terminal"}}"#),
            },
            ("git", "rev-parse") if cwd == Some(repo.as_path()) => {
                out(0, &format!("{git_dir}\n"), "")
            }
            ("git", "worktree") if cwd == Some(repo.as_path()) => out(
                0,
                &format!("worktree {repo_s}\nHEAD abc\nbranch refs/heads/main\n"),
                "",
            ),
            ("git", "rev-parse") => out(128, "", not_git),
            _ => out(1, "", "unexpected"),
        },
    );

    let in_repo = controller_folder(&r, &home, &app_space(&plain, &["t-repo"]), None).unwrap();
    let rref = in_repo.repo.as_ref().unwrap();
    assert_eq!(
        (&in_repo.folder, in_repo.label.as_str()),
        (&repo_s, "alpha")
    );
    assert_eq!(
        (
            rref.key.as_str(),
            rref.label.as_str(),
            rref.main.as_str(),
            rref.folder
        ),
        (git_dir.as_str(), "alpha", repo_s.as_str(), None)
    );

    for (dir, terms, exp_dir, exp_label) in [
        (&repo, &["t-plain"][..], plain_s.as_str(), "plain"),
        (&repo, &["t-home"][..], home_s.as_str(), "~"),
        (&plain, &["t999"][..], plain_s.as_str(), "plain"),
        (&gone, &[][..], gone.to_str().unwrap(), "gone"),
    ] {
        let res = controller_folder(&r, &home, &app_space(dir, terms), None).unwrap();
        assert_eq!(
            (res.folder.as_str(), res.label.as_str(), res.repo.is_none()),
            (exp_dir, exp_label, true)
        );
    }

    let bad_git = FakeRunner(|_: &str, _: &[&str], _: Option<&Path>| {
        out(
            128,
            "",
            "fatal: detected dubious ownership in repository\nsecond line\n",
        )
    });
    let err = controller_folder(&bad_git, &home, &app_space(&plain, &[]), None).unwrap_err();
    let want = format!(
        "git cannot read {}: fatal: detected dubious ownership in repository",
        plain_s
    );
    assert_eq!(err.message, want);
}

#[test]
fn tower_lock_serializes_replaces_stale_and_times_out() {
    let tmp = TempDir::new("lock");
    let home = &tmp.0;
    let now = SystemClock.epoch_ms();

    let first = take_tower_lock(home, TOWER_LOCK_STALE_MS, now)
        .unwrap()
        .unwrap();
    assert!(
        take_tower_lock(home, TOWER_LOCK_STALE_MS, now)
            .unwrap()
            .is_none()
    );
    drop(first);
    assert!(!home.join("tower.lock").exists());

    let stale = take_tower_lock(home, TOWER_LOCK_STALE_MS, now)
        .unwrap()
        .unwrap();
    std::mem::forget(stale);
    let at_stale = now + TOWER_LOCK_STALE_MS as i64 + 1_000;
    let taken = take_tower_lock(home, TOWER_LOCK_STALE_MS, at_stale)
        .unwrap()
        .unwrap();
    drop(taken);

    let val = with_tower_lock(home, &SystemClock, TOWER_LOCK_STALE_MS, 25, || {
        let lock_dir = home.join("tower.lock");
        let old = SystemTime::now() - Duration::from_secs(3600);
        fs::File::open(&lock_dir)
            .unwrap()
            .set_modified(old)
            .unwrap();
        std::thread::sleep(Duration::from_millis(120));
        let refreshed = fs::metadata(&lock_dir).unwrap().modified().unwrap();
        assert!(refreshed > old);
        Ok(42)
    })
    .unwrap();
    assert_eq!(val, 42);
    assert!(!home.join("tower.lock").exists());

    struct StepClock(Cell<i64>);
    impl Clock for StepClock {
        fn now(&self) -> Instant {
            Instant::now()
        }
        fn sleep(&self, d: Duration) {
            self.0.set(self.0.get() + d.as_millis() as i64);
        }
        fn epoch_ms(&self) -> i64 {
            self.0.get()
        }
    }
    let held = take_tower_lock(home, TOWER_LOCK_STALE_MS, now)
        .unwrap()
        .unwrap();
    let clock = StepClock(Cell::new(now));
    let err = with_tower_lock(home, &clock, TOWER_LOCK_STALE_MS, 50, || Ok(())).unwrap_err();
    assert_eq!(
        err.message,
        "another tower open is running: try again in a moment"
    );
    assert!(clock.epoch_ms() - now >= TOWER_LOCK_WAIT_MS);
    drop(held);
}
