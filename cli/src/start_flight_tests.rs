use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::launch::FLIGHT_TEMPLATE;
use crate::run::{CommandOutput, RunOptions, SystemRunner};
use crate::test_env::env_of;
use crate::test_support::{FakeClock, spawn_http, spawn_http_with_body};
use airport_protocol::{FlightRecord, Tower};
use std::fs;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

type Handler = Box<dyn Fn(&str, &[&str]) -> CommandOutput + Send + Sync>;
pub(super) struct ScriptedRunner(pub(super) Mutex<Vec<Vec<String>>>, Handler);
impl ScriptedRunner {
    pub(super) fn new<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync + 'static>(f: F) -> Self {
        Self(Mutex::new(Vec::new()), Box::new(f))
    }
}
impl CommandRunner for ScriptedRunner {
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

pub(super) fn out(code: i32, stdout: &str) -> CommandOutput {
    CommandOutput {
        code,
        stdout: stdout.into(),
        stderr: String::new(),
    }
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

pub(super) fn setup(tag: &str) -> (PathBuf, PathBuf, PathBuf, PathBuf, PathBuf) {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!("airport-start-{tag}-{}-{n}", std::process::id()));
    for sub in ["repo", "wt", "u", "a", "install/prompts/templates"] {
        fs::create_dir_all(base.join(sub)).unwrap();
    }
    let base = fs::canonicalize(&base).unwrap();
    fs::write(
        base.join("install").join(FLIGHT_TEMPLATE),
        "hi {{flight}}\n",
    )
    .unwrap();
    fs::write(base.join("tok"), "admin").unwrap();
    init_git(&base.join("repo"));
    (
        base.clone(),
        base.join("repo"),
        base.join("wt"),
        base.join("u"),
        base.join("a"),
    )
}

fn make_ctx(
    cfg: &ServerConfig,
    env: &dyn Env,
    repo: &Path,
    wt: &Path,
    launched: i64,
) -> TowerContext {
    let (key, main_s, wt_s) = (
        repo.join(".git").display().to_string(),
        repo.display().to_string(),
        wt.display().to_string(),
    );
    let tower: Tower = serde_json::from_value(serde_json::json!({
        "id": "sp1", "place_key": key, "place_path": main_s, "repo_label": "repo",
        "controller_terminal_key": null, "taken_from": null, "reports_enabled": false,
        "created_at": 0, "label": "repo", "folder": main_s, "space_folder": main_s,
        "repo": {"key": key, "label": "repo", "main": main_s}, "controller": null
    }))
    .unwrap();
    let flight: FlightRecord = serde_json::from_value(serde_json::json!({
        "id": "kestrel-10", "title": "Fix parser", "charter": "Ship it",
        "repo": {"key": key, "label": "repo", "main": main_s}, "effort": null,
        "terminal": "t-old", "launched": launched,
        "copy": {"kind": "full", "path": wt_s, "branch": "wt/1", "base": "refs/heads/main"}
    }))
    .unwrap();
    TowerContext {
        space: "sp1".into(),
        tower,
        flights: vec![flight],
        caller: cfg.admin_client(env).unwrap(),
    }
}

#[test]
fn start_refuses_running_flight_and_unendable_live_terminal_and_drops_remade_copy() {
    let (base, repo, wt, uhome, ahome) = setup("guards");
    let tok = base.join("tok");

    // 1. Live non-unplaced flight is refused before any kill/release/launch.
    let (u1, b1) = spawn_http(1, |m, p| {
        assert!(m == "GET" && p.starts_with("/api/v1/towers/sp1/sessions?prefix="));
        (200, r#"{"sessions":[]}"#.into())
    });
    let env1 = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        ("AIRPORT_SPACE", "sp1"),
        (SERVER_URL_ENV, &u1),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg1 = ServerConfig::require_from_env(&env1).unwrap();
    let ctx1 = make_ctx(&cfg1, &env1, &repo, &wt, 0);
    let r1 = ScriptedRunner::new(|_, a| match a[0] {
        "ls" => out(
            0,
            r#"{"terminals":[{"address":"t-old","state":"live","status":"idle"}]}"#,
        ),
        other => panic!("unexpected hc {other}"),
    });
    let e1 = start(
        &cfg1,
        &ctx1,
        "kestrel-10",
        &env1,
        &r1,
        &FakeClock::new(200_000),
        None,
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(e1.message, "flight kestrel-10 is already running as t-old");
    assert_eq!(b1.join().unwrap().len(), 1);

    // 1b. Still-starting flight (live, status: null, launched < 120 s ago) is refused even when session row names main.
    let main_for_start = repo.display().to_string();
    let (u1b, b1b) = spawn_http(1, move |m, p| {
        assert!(m == "GET" && p.starts_with("/api/v1/towers/sp1/sessions?prefix="));
        (200, serde_json::json!({"sessions":[{"key":"sp1/kestrel-10@t-old","terminal":"t-old","worktree":main_for_start,"omp_session_id":null}]}).to_string())
    });
    let env1b = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        ("AIRPORT_SPACE", "sp1"),
        (SERVER_URL_ENV, &u1b),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg1b = ServerConfig::require_from_env(&env1b).unwrap();
    let ctx1b = make_ctx(&cfg1b, &env1b, &repo, &wt, 150_000);
    let r1b = ScriptedRunner::new(|_, a| match a[0] {
        "ls" => out(
            0,
            r#"{"terminals":[{"address":"t-old","state":"live","status":null}]}"#,
        ),
        other => panic!("unexpected hc {other}"),
    });
    let e1b = start(
        &cfg1b,
        &ctx1b,
        "kestrel-10",
        &env1b,
        &r1b,
        &FakeClock::new(200_000),
        None,
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(e1b.message, "flight kestrel-10 is already running as t-old");
    assert_eq!(b1b.join().unwrap().len(), 1);

    // 1c. Unreadable terminal list fails with hc's error and makes zero HTTP calls or kills.
    let r1c = ScriptedRunner::new(|_, a| match a[0] {
        "ls" => out(1, r#"{"error":{"kind":"internal","message":"herdr down"}}"#),
        other => panic!("unexpected hc {other}"),
    });
    let e1c = start(
        &cfg1,
        &ctx1,
        "kestrel-10",
        &env1,
        &r1c,
        &FakeClock::new(200_000),
        None,
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(e1c.message, "hc ls failed: herdr down");
    // 2. Unplaced live terminal whose hc kill fails refuses AND drops the remade copy without releasing tickets.
    let wt_gone = base.join("gone-wt");
    let wt_root = base.join("wt-root");
    fs::create_dir_all(&wt_root).unwrap();
    let main_s = repo.display().to_string();
    let wt_root_s = wt_root.display().to_string();
    let (u2, b2) = spawn_http(2, move |m, p| {
        match (m, p) {
        ("GET", p) if p.starts_with("/api/v1/towers/sp1/sessions?prefix=") => (
            200,
            serde_json::json!({"sessions":[{"key":"sp1/kestrel-10@t-old","terminal":"t-old","worktree":main_s,"omp_session_id":null}]}).to_string(),
        ),
        ("GET", p) if p.starts_with("/api/v1/places/resolve") => (
            200,
            serde_json::json!({"place": {"folder": "/r", "worktree_folder": wt_root_s, "extra_paths": [], "setup_command": null, "updated_at": 0}}).to_string(),
        ),
        other => panic!("unexpected {other:?}"),
    }
    });
    let env2 = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        ("AIRPORT_SPACE", "sp1"),
        (SERVER_URL_ENV, &u2),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg2 = ServerConfig::require_from_env(&env2).unwrap();
    let ctx2 = make_ctx(&cfg2, &env2, &repo, &wt_gone, 0);
    let r2 = ScriptedRunner::new(|_, a| match a[0] {
        "ls" => out(
            0,
            r#"{"terminals":[{"address":"t-old","state":"live","status":"idle"}]}"#,
        ),
        "kill" => out(1, r#"{"error":{"kind":"denied","message":"no"}}"#),
        "wait" | "rm" => out(0, "{}"),
        other => panic!("unexpected hc {other}"),
    });
    let e2 = start(
        &cfg2,
        &ctx2,
        "kestrel-10",
        &env2,
        &r2,
        &FakeClock::new(200_000),
        None,
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(
        e2.message,
        "flight kestrel-10: terminal t-old could not be ended (hc kill failed: no): end it, then start again"
    );
    assert_eq!(b2.join().unwrap().len(), 2);
    assert_eq!(
        fs::read_dir(&wt_root).unwrap().count(),
        0,
        "remade copy must be dropped"
    );
    let wt_list = SystemRunner.run(
        "git",
        &[
            "-C",
            repo.to_str().unwrap(),
            "worktree",
            "list",
            "--porcelain",
        ],
        RunOptions::default(),
    );
    assert_eq!(
        wt_list
            .stdout
            .lines()
            .filter(|l| l.starts_with("worktree "))
            .count(),
        1,
        "no leftover git worktree"
    );

    // 3. Continued start into a worktree held by another live flight is refused before ending or releasing.
    fs::write(wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();
    let wt_s = wt.display().to_string();
    let tower_json = serde_json::to_string(&airport_protocol::TowerListResponse {
        towers: vec![ctx1.tower.clone()],
    })
    .unwrap();
    let (u3, b3) = spawn_http(3, move |m, p| {
        match (m, p) {
        ("GET", p) if p.starts_with("/api/v1/towers/sp1/sessions?prefix=") => (200, r#"{"sessions":[]}"#.into()),
        ("GET", "/api/v1/towers") => (200, tower_json.clone()),
        ("GET", "/api/v1/towers/sp1/sessions") => (200, serde_json::json!({"sessions":[{"key":"sp1/hawk-11@t-other","terminal":"t-other","worktree":wt_s,"omp_session_id":null}]}).to_string()),
        other => panic!("unexpected {other:?}"),
    }
    });
    let env3 = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        ("AIRPORT_SPACE", "sp1"),
        (SERVER_URL_ENV, &u3),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg3 = ServerConfig::require_from_env(&env3).unwrap();
    let ctx3 = make_ctx(&cfg3, &env3, &repo, &wt, 0);
    let r3 = ScriptedRunner::new(|_, a| match a[0] {
        "ls" => out(
            0,
            r#"{"terminals":[{"address":"t-other","state":"live","status":"working"}]}"#,
        ),
        other => panic!("unexpected hc {other}"),
    });
    let e3 = start(
        &cfg3,
        &ctx3,
        "kestrel-10",
        &env3,
        &r3,
        &FakeClock::new(200_000),
        None,
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(
        e3.message,
        format!(
            "flight kestrel-10: its worktree {} is the worktree of hawk-11 (t-other): bring it to the user",
            wt.display()
        )
    );
    assert_eq!(b3.join().unwrap().len(), 3);
    let _ = fs::remove_dir_all(&base);
}

#[test]
fn start_maps_replace_409_and_appends_back_lines_on_launch_failure() {
    let (base, repo, wt, uhome, ahome) = setup("409");
    fs::write(wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();
    let tok = base.join("tok");
    let ptok = base.join("pilot-tok");
    fs::write(&ptok, "pilot").unwrap();
    let ptok_s = ptok.display().to_string();
    let tjson = |id: i64| {
        serde_json::json!({
            "id": id, "place_key": "/r", "place_label": "repo", "title": "t", "body": "b",
            "state": "ready", "rank": null, "filed_by": "u", "holder": null, "assigned_to": null,
            "claimed_at": null, "branch": null, "pull": null, "closed_as": null, "parent": null,
            "created_at": 0, "updated_at": 0
        })
    };
    let first_release = std::sync::atomic::AtomicBool::new(true);
    let (url, bg) = spawn_http_with_body(9, move |m, p, req_body| {
        match (m, p) {
        ("GET", p) if p.starts_with("/api/v1/towers/sp1/sessions?prefix=") => {
            (200, r#"{"sessions":[]}"#.into())
        }
        ("GET", "/api/v1/towers") => (200, r#"{"towers":[]}"#.into()),
        ("POST", "/api/v1/tickets/release-all") => {
            if first_release.swap(false, std::sync::atomic::Ordering::SeqCst) {
                let v: serde_json::Value = serde_json::from_slice(req_body).unwrap();
                assert_eq!(v["holder"], "sp1/kestrel-10@t-old");
                assert_eq!(v["reason"], "the flight was started again");
            }
            (200, serde_json::json!({"tickets": [tjson(7)]}).to_string())
        }
        ("GET", p) if p.starts_with("/api/v1/tickets?assigned_to=") => (
            200,
            serde_json::json!({"tickets": [{"ticket": tjson(9), "latest_update": null, "done_by": null, "under": null, "open_waits_for": [], "labels": []}]}).to_string(),
        ),
        ("POST", "/api/v1/tokens") => (
            200,
            serde_json::json!({"token_id":"tok-1","token_file":ptok_s,"role":"pilot","terminal_key":"t-new"}).to_string(),
        ),
        ("PUT", p) if p.contains("expected_terminal=t-old") => {
            (409, r#"{"error":"conflict","message":"stale"}"#.into())
        }
        ("DELETE", "/api/v1/tokens/tok-1") => (200, String::new()),
        other => panic!("unexpected {other:?}"),
    }
    });
    let env = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        ("AIRPORT_SPACE", "sp1"),
        ("SHELL", "/bin/sh"),
        (SERVER_URL_ENV, &url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg = ServerConfig::require_from_env(&env).unwrap();
    let ctx = make_ctx(&cfg, &env, &repo, &wt, 0);
    let inst = base.join("install");
    let runner = ScriptedRunner::new(|_, a| match a[0] {
        "ls" => out(0, r#"{"terminals":[]}"#),
        "run" => out(0, r#"{"address":"t-new"}"#),
        "wait" => out(0, r#"{"reason":"timeout"}"#),
        "kill" | "rm" => out(0, "{}"),
        other => panic!("unexpected hc {other}"),
    });
    let err = start(
        &cfg,
        &ctx,
        "kestrel-10",
        &env,
        &runner,
        &FakeClock::new(200_000),
        Some(&inst),
        Some(&uhome),
    )
    .unwrap_err();
    assert!(
        err.message
            .starts_with("flight kestrel-10 was started by another command\n")
    );
    assert!(err.message.contains("Back in the queue: #7\n"));
    assert!(
        err.message
            .contains("Assigned to its earlier session and not claimed: #9: assign them again")
    );
    assert_eq!(bg.join().unwrap().len(), 9);

    // Deliberate difference: when assigned_tickets fails after release_all_tickets, the error carries Back in the queue.
    let (u_af, b_af) = spawn_http(4, move |m, p| match (m, p) {
        ("GET", p) if p.starts_with("/api/v1/towers/sp1/sessions?prefix=") => {
            (200, r#"{"sessions":[]}"#.into())
        }
        ("GET", "/api/v1/towers") => (200, r#"{"towers":[]}"#.into()),
        ("POST", "/api/v1/tickets/release-all") => {
            (200, serde_json::json!({"tickets": [tjson(7)]}).to_string())
        }
        ("GET", p) if p.starts_with("/api/v1/tickets?assigned_to=") => (
            500,
            r#"{"error":"internal","message":"tickets down"}"#.into(),
        ),
        other => panic!("unexpected {other:?}"),
    });
    let env_af = env_of(&[
        ("AIRPORT_HOME", ahome.to_str().unwrap()),
        ("AIRPORT_SPACE", "sp1"),
        (SERVER_URL_ENV, &u_af),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
    ]);
    let cfg_af = ServerConfig::require_from_env(&env_af).unwrap();
    let ctx_af = make_ctx(&cfg_af, &env_af, &repo, &wt, 0);
    let r_af = ScriptedRunner::new(|_, a| match a[0] {
        "ls" => out(0, r#"{"terminals":[]}"#),
        other => panic!("unexpected {other}"),
    });
    let e_af = start(
        &cfg_af,
        &ctx_af,
        "kestrel-10",
        &env_af,
        &r_af,
        &FakeClock::new(200_000),
        Some(&inst),
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(e_af.message, "tickets down\nBack in the queue: #7");
    assert_eq!(b_af.join().unwrap().len(), 4);
    let _ = fs::remove_dir_all(&base);
}
