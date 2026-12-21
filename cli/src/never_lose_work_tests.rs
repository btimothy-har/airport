use crate::auth::airport_home;
use crate::test_support::{FakeClock, init_git_repo, run_git_isolated};
use airport_machine::copies::{CopyContext, RandomUuid, Repo, WorkingCopy, remove_copy};
use airport_machine::env_of;
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions};
use airport_protocol::WorkingCopyKind;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

type ReplyFn = Box<dyn Fn(&str, &[&str]) -> CommandOutput + Send + Sync>;

struct RecRunner(Mutex<Vec<Vec<String>>>, ReplyFn);
impl RecRunner {
    fn new<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync + 'static>(f: F) -> Self {
        Self(Mutex::new(Vec::new()), Box::new(f))
    }
    fn calls(&self) -> Vec<Vec<String>> {
        self.0.lock().unwrap().clone()
    }
}
impl CommandRunner for RecRunner {
    fn run(&self, prog: &str, args: &[&str], opts: RunOptions<'_>) -> CommandOutput {
        self.0.lock().unwrap().push(
            std::iter::once(prog)
                .chain(args.iter().copied())
                .map(String::from)
                .collect(),
        );
        if prog == "git" {
            return run_git_isolated(args, opts);
        }
        (self.1)(prog, args)
    }
}

fn out(code: i32, stdout: &str) -> CommandOutput {
    CommandOutput {
        code,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

fn scratch_dir(tag: &str) -> PathBuf {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("airport-nlw-{tag}-{}-{n}", std::process::id()));
    fs::create_dir_all(&dir).unwrap();
    fs::canonicalize(&dir).unwrap()
}

fn init_git(repo: &Path) {
    init_git_repo(repo, true);
}

#[test]
fn remove_copy_refuses_main_checkout_symlinked_main_other_repo_worktree_and_fake_dot_git_file() {
    let base = scratch_dir("rm-guard");
    let (repo_a, repo_b, wt_b, fake_wt, uhome) = (
        base.join("repo-a"),
        base.join("repo-b"),
        base.join("wt-b"),
        base.join("fake-wt"),
        base.join("u"),
    );
    for d in [&repo_a, &repo_b, &fake_wt, &uhome] {
        fs::create_dir_all(d).unwrap();
    }
    init_git(&repo_a);
    init_git(&repo_b);
    assert_eq!(
        run_git_isolated(
            &[
                "-C",
                repo_b.to_str().unwrap(),
                "worktree",
                "add",
                "-q",
                "-b",
                "wt/b",
                wt_b.to_str().unwrap(),
            ],
            RunOptions::default(),
        )
        .code,
        0
    );
    fs::write(wt_b.join("marker.txt"), "keep-b").unwrap();
    fs::write(fake_wt.join(".git"), "gitdir: /nonexistent\n").unwrap();
    fs::write(fake_wt.join("marker.txt"), "keep-fake").unwrap();
    let main_link = base.join("main-link");
    std::os::unix::fs::symlink(&repo_a, &main_link).unwrap();

    let place_a = Repo {
        main: repo_a.clone(),
        label: "repo-a".into(),
    };
    let env = env_of(&[("HOME", uhome.to_str().unwrap())]);
    let clock = FakeClock::new(10_000);
    let uuid = RandomUuid;

    for (label, target, expect_no_git) in [
        ("main checkout directly", &repo_a, true),
        ("main checkout via symlink", &main_link, true),
        ("other repository worktree", &wt_b, false),
        ("plain folder with .git file", &fake_wt, false),
    ] {
        let runner = RecRunner::new(|prog, args| panic!("unexpected {prog} {args:?}"));
        let ctx = CopyContext {
            runner: &runner,
            env: &env,
            clock: &clock,
            uuid: &uuid,
            user_home: uhome.clone(),
            shell: "/bin/sh".into(),
        };
        let copy = WorkingCopy {
            kind: WorkingCopyKind::Full,
            path: target.clone(),
            branch: "wt/x".into(),
            base: "main".into(),
            subfolder: None,
        };
        let res = remove_copy(&ctx, &place_a, &copy);
        assert!(res.kept, "{label}: must keep copy, got {}", res.line);
        assert!(
            res.line
                .contains("it is not a linked working copy of this repository"),
            "{label}: {}",
            res.line
        );
        assert!(target.exists(), "{label}: target must still exist");
        if expect_no_git {
            assert!(
                runner.calls().is_empty(),
                "{label}: .git is_file() guard must stop before running git, saw {:?}",
                runner.calls()
            );
        }
    }
    // Entry-0 skip guard in is_linked_worktree: even if entry 0 has a .git file (passes is_file()),
    // .skip(1) must reject it before any git worktree remove runs.
    struct Entry0Runner(String);
    impl CommandRunner for Entry0Runner {
        fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
            assert_eq!(prog, "git");
            if args.contains(&"worktree") && args.contains(&"list") {
                out(0, &self.0)
            } else {
                panic!("must not run git {args:?} after entry-0 refusal")
            }
        }
    }
    let entry0_runner = Entry0Runner(format!("worktree {}\nHEAD 1111111\n\n", fake_wt.display()));
    let entry0_ctx = CopyContext {
        runner: &entry0_runner,
        env: &env,
        clock: &clock,
        uuid: &uuid,
        user_home: uhome.clone(),
        shell: "/bin/sh".into(),
    };
    let entry0_copy = WorkingCopy {
        kind: WorkingCopyKind::Full,
        path: fake_wt.clone(),
        branch: "wt/e0".into(),
        base: "main".into(),
        subfolder: None,
    };
    let entry0_res = remove_copy(&entry0_ctx, &place_a, &entry0_copy);
    assert!(entry0_res.kept, "entry 0 must stay: {}", entry0_res.line);
    assert!(
        entry0_res
            .line
            .contains("it is not a linked working copy of this repository"),
        "{}",
        entry0_res.line
    );

    assert!(repo_a.join(".git").is_dir());
    assert!(wt_b.join("marker.txt").is_file());
    assert!(fake_wt.join("marker.txt").is_file());
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn airport_home_follows_state_home_and_never_falls_back_to_home_when_set() {
    let base = scratch_dir("state-home");
    let (h, xdg, ah) = (
        base.join("home").display().to_string(),
        base.join("xdg").display().to_string(),
        base.join("ah").display().to_string(),
    );

    assert_eq!(
        airport_home(&env_of(&[
            ("AIRPORT_HOME", &ah),
            ("XDG_STATE_HOME", &xdg),
            ("HOME", &h)
        ]))
        .unwrap(),
        PathBuf::from(&ah)
    );
    assert_eq!(
        airport_home(&env_of(&[("XDG_STATE_HOME", &xdg), ("HOME", &h)])).unwrap(),
        PathBuf::from(&xdg).join("airport")
    );
    assert_eq!(
        airport_home(&env_of(&[
            ("AIRPORT_HOME", ""),
            ("XDG_STATE_HOME", &xdg),
            ("HOME", &h)
        ]))
        .unwrap(),
        PathBuf::from(&xdg).join("airport")
    );
    assert_eq!(
        airport_home(&env_of(&[("HOME", &h)])).unwrap(),
        PathBuf::from(&h).join(".local/state/airport")
    );
    let _ = fs::remove_dir_all(&base);
}
