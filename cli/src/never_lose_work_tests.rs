use crate::auth::airport_home;
use crate::copies::{CopyContext, RandomUuid, Repo, WorkingCopy, remove_copy};
use crate::http::{
    ADMIN_TOKEN_FILE_ENV, BaseUrl, HttpClient, SERVER_URL_ENV, ServerConfig, TOKEN_FILE_ENV,
};
use crate::launch::FLIGHT_TEMPLATE;
use crate::new_flight::{NewFlightInput, create};
use crate::ops::TowerContext;
use crate::run::{CommandOutput, CommandRunner, RunOptions, SystemRunner};
use crate::start_flight::start;
use crate::test_env::env_of;
use crate::test_support::{FakeClock, RecordingHttp};
use airport_protocol::{FlightRecord, Tower, WorkingCopyKind};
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
            return SystemRunner.run(prog, args, opts);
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
    for args in [
        &["init", "-b", "main"][..],
        &["config", "user.email", "t@t"],
        &["config", "user.name", "t"],
        &["commit", "--allow-empty", "-m", "init"],
    ] {
        let mut full = vec!["-C", repo.to_str().unwrap()];
        full.extend_from_slice(args);
        assert_eq!(
            SystemRunner.run("git", &full, RunOptions::default()).code,
            0
        );
    }
}

fn tower_at(repo: &Path) -> Tower {
    let s = repo.display().to_string();
    serde_json::from_value(serde_json::json!({
        "id": "sp1", "place_key": s, "place_path": s, "repo_label": "repo",
        "controller_terminal_key": null, "taken_from": null, "reports_enabled": false,
        "created_at": 0, "label": "repo", "folder": s, "space_folder": s,
        "repo": {"key": s, "label": "repo", "main": s}, "controller": null
    }))
    .unwrap()
}

#[test]
fn failed_launch_with_still_running_terminal_keeps_claims_and_fresh_working_copy() {
    let base = scratch_dir("still-run");
    let (repo, uhome, ahome, install) = (
        base.join("repo"),
        base.join("u"),
        base.join("a"),
        base.join("install"),
    );
    for d in [
        &repo,
        &uhome,
        &ahome.join("spaces/sp1"),
        &install.join("prompts/templates"),
    ] {
        fs::create_dir_all(d).unwrap();
    }
    fs::write(install.join(FLIGHT_TEMPLATE), "hi {{flight}}\n").unwrap();
    fs::write(ahome.join("spaces/sp1/controller.token"), "ctrl").unwrap();
    let tok = base.join("tok");
    fs::write(&tok, "admin").unwrap();
    init_git(&repo);

    let ptok_s = tok.display().to_string();
    let rec = RecordingHttp::with_responses(vec![
        (200, r#"{"tickets":[]}"#.into()),
        (200, r#"{"places":[]}"#.into()),
        (200, "{}".into()), // DELETE sessions?prefix=sp1/a@
        (
            200,
            serde_json::json!({"token_id":"tok-sr","token_file":ptok_s,"role":"pilot","terminal_key":"t50"}).to_string(),
        ),
        (200, String::new()), // DELETE /api/v1/tokens/tok-sr
    ]);
    let env = env_of(&[
        ("HOME", uhome.to_str().unwrap()),
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, &rec.url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg = ServerConfig::require_from_env(&env).unwrap();
    let ctx = TowerContext {
        space: "sp1".into(),
        tower: tower_at(&repo),
        flights: vec![],
        caller: HttpClient::new(BaseUrl::Static(rec.url.clone()), None),
    };
    let runner = RecRunner::new(|_, args| match args[0] {
        "run" => out(0, r#"{"address":"t50"}"#),
        "wait" if args.contains(&"--timeout") => {
            out(1, r#"{"error":{"kind":"internal","message":"wait broke"}}"#)
        }
        "kill" => out(1, r#"{"error":{"kind":"denied","message":"still busy"}}"#),
        "rm" => out(0, "{}"),
        other => panic!("unexpected hc {other}"),
    });
    let input = NewFlightInput {
        id: Some("a".into()),
        title: "Work".into(),
        charter: "Ship it".into(),
        repo: None,
        effort: None,
    };

    let err = create(
        &cfg,
        &ctx,
        input,
        &env,
        &runner,
        &FakeClock::new(1_000),
        Some(&install),
        Some(&uhome),
    )
    .unwrap_err();
    assert!(
        err.message.contains("terminal t50 may still run"),
        "{}",
        err.message
    );

    // 1. Claims must NOT be released and no flight record written.
    let calls: Vec<(String, String)> = rec.finish().into_iter().map(|(m, p, _)| (m, p)).collect();
    assert!(
        !calls.iter().any(|(_, p)| p.contains("release-all")),
        "must not release claims when terminal may still run: {calls:?}"
    );
    assert!(
        !calls
            .iter()
            .any(|(m, p)| m == "PUT" && p.contains("/flights/")),
        "must not record flight when launch failed: {calls:?}"
    );

    // 2. Freshly created working copy MUST stay on disk (not removed by drop_fresh).
    let wt_parent = uhome.join(".airport/wt/repo");
    let entries: Vec<_> = fs::read_dir(&wt_parent)
        .unwrap()
        .filter_map(Result::ok)
        .filter(|e| e.path().is_dir())
        .collect();
    assert_eq!(
        entries.len(),
        1,
        "fresh working copy must be kept when terminal may still run"
    );
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn start_with_unendable_old_terminal_releases_nothing_writes_no_record_and_keeps_worktree() {
    let base = scratch_dir("start-unend");
    let (repo, wt, uhome, ahome, install) = (
        base.join("repo"),
        base.join("wt"),
        base.join("u"),
        base.join("a"),
        base.join("install"),
    );
    for d in [
        &repo,
        &wt,
        &uhome,
        &ahome.join("spaces/sp1"),
        &install.join("prompts/templates"),
    ] {
        fs::create_dir_all(d).unwrap();
    }
    fs::write(install.join(FLIGHT_TEMPLATE), "hi {{flight}}\n").unwrap();
    fs::write(ahome.join("spaces/sp1/controller.token"), "ctrl").unwrap();
    let tok = base.join("tok");
    fs::write(&tok, "admin").unwrap();
    init_git(&repo);
    fs::write(wt.join(".git"), "gitdir: ../repo/.git\n").unwrap();
    fs::write(wt.join("keep.txt"), "important").unwrap();

    let s = repo.display().to_string();
    let flight: FlightRecord = serde_json::from_value(serde_json::json!({
        "id": "a", "title": "t", "charter": "c",
        "repo": {"key": s, "label": "repo", "main": s},
        "effort": null, "terminal": "t1", "launched": 1_000,
        "copy": {"kind": "full", "path": wt.display().to_string(), "branch": "wt/a", "base": "main", "subfolder": null, "custom": null}
    }))
    .unwrap();

    // Unplaced live flight in main checkout whose old terminal t1 cannot be ended.
    let sess_json = serde_json::json!({
        "sessions": [{"key": "sp1/a@t1", "terminal": "t1", "worktree": s, "omp_session_id": null}]
    })
    .to_string();
    let rec =
        RecordingHttp::with_responses(vec![(200, sess_json), (200, r#"{"towers":[]}"#.into())]);
    let env = env_of(&[
        ("HOME", uhome.to_str().unwrap()),
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        (SERVER_URL_ENV, &rec.url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg = ServerConfig::require_from_env(&env).unwrap();
    let ctx = TowerContext {
        space: "sp1".into(),
        tower: tower_at(&repo),
        flights: vec![flight],
        caller: HttpClient::new(BaseUrl::Static(rec.url.clone()), None),
    };
    let runner = RecRunner::new(|_, args| match args[0] {
        "ls" => out(
            0,
            r#"{"terminals":[{"address":"t1","state":"live","status":"working"}]}"#,
        ),
        "kill" => out(1, r#"{"error":{"kind":"denied","message":"no"}}"#),
        "wait" | "rm" => out(0, "{}"),
        other => panic!("unexpected hc {other}"),
    });

    let err = start(
        &cfg,
        &ctx,
        "a",
        &env,
        &runner,
        &FakeClock::new(5_000),
        Some(&install),
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(
        err.message,
        "flight a: terminal t1 could not be ended (hc kill failed: no): end it, then start again"
    );

    // Exact HTTP request list: only sessions + towers (zero release-all, zero POST tokens, zero PUT flights).
    let calls: Vec<(String, String)> = rec.finish().into_iter().map(|(m, p, _)| (m, p)).collect();
    assert_eq!(
        calls,
        vec![
            (
                "GET".into(),
                "/api/v1/towers/sp1/sessions?prefix=sp1%2Fa%40t1".into()
            ),
            ("GET".into(), "/api/v1/towers".into()),
        ]
    );
    // Worktree and its file remain untouched; no hc run or git worktree remove ran.
    assert!(wt.join("keep.txt").is_file());
    let ran = runner.calls();
    assert!(!ran.iter().any(|c| c[0] == "hc" && c[1] == "run"));
    assert!(
        !ran.iter()
            .any(|c| c[0] == "git" && c.iter().any(|a| a == "remove"))
    );
    let _ = fs::remove_dir_all(&base);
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
        SystemRunner
            .run(
                "git",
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
                RunOptions::default()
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
