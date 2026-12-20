use super::*;
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::run::{CommandOutput, RunOptions, SystemRunner};
use crate::test_env::env_of;
use crate::test_support::{FakeClock, RecordingHttp, spawn_http};
use std::fs;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

/// Recording runner that permits ONLY read-only `git rev-parse` probes; any `hc` or mutating
/// `git` call (such as `git worktree add`) fails the test immediately.
struct ReadOnlyGitRunner(Mutex<Vec<Vec<String>>>);
impl ReadOnlyGitRunner {
    fn new() -> Self {
        Self(Mutex::new(Vec::new()))
    }
    fn calls(&self) -> Vec<Vec<String>> {
        self.0.lock().unwrap().clone()
    }
}
impl CommandRunner for ReadOnlyGitRunner {
    fn run(&self, prog: &str, args: &[&str], opts: RunOptions<'_>) -> CommandOutput {
        let entry: Vec<String> = std::iter::once(prog)
            .chain(args.iter().copied())
            .map(String::from)
            .collect();
        self.0.lock().unwrap().push(entry.clone());
        let rest = match args {
            ["-C", _, rest @ ..] => rest,
            rest => rest,
        };
        let is_read_only_git =
            prog == "git" && matches!(rest, ["rev-parse", ..] | ["worktree", "list", ..]);
        assert!(
            is_read_only_git,
            "refusal test must never invoke mutating command or hc: {entry:?}"
        );
        SystemRunner.run(prog, args, opts)
    }
}
fn init_git(dir: &Path, commit: bool) {
    let runner = SystemRunner;
    assert_eq!(git_in(&runner, dir, &["init", "-b", "main"]).code, 0);
    if commit {
        for args in [
            &["config", "user.email", "t@t"][..],
            &["config", "user.name", "t"],
            &["commit", "--allow-empty", "-m", "init"],
        ] {
            assert_eq!(git_in(&runner, dir, args).code, 0);
        }
    }
}

fn tower_at(place_path: &Path, folder: Option<bool>) -> Tower {
    let s = place_path.display().to_string();
    let label = place_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("repo");
    serde_json::from_value(serde_json::json!({
        "id": "sp1", "place_key": s, "place_path": s, "repo_label": label,
        "controller_terminal_key": null, "taken_from": null, "reports_enabled": false,
        "created_at": 0, "label": label, "folder": s, "space_folder": s,
        "repo": {"key": s, "label": label, "main": s, "folder": folder}, "controller": null
    }))
    .unwrap()
}

fn input_of(
    id: Option<&str>,
    title: &str,
    charter: &str,
    repo: Option<&str>,
    effort: Option<&str>,
) -> NewFlightInput {
    NewFlightInput {
        id: id.map(String::from),
        title: title.into(),
        charter: charter.into(),
        repo: repo.map(String::from),
        effort: effort.map(String::from),
    }
}

#[test]
fn create_refuses_home_linked_home_subfolder_no_commit_and_folder_tower_states() {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!("airport-new-safety-{}-{n}", std::process::id()));
    for sub in ["uhome", "ahome", "empty", "plain", "bare", "other"] {
        fs::create_dir_all(base.join(sub)).unwrap();
    }
    let base = fs::canonicalize(&base).unwrap();
    let (uhome, ahome, empty, plain, gone, bare, other) = (
        base.join("uhome"),
        base.join("ahome"),
        base.join("empty"),
        base.join("plain"),
        base.join("gone"),
        base.join("bare"),
        base.join("other"),
    );
    let tok = base.join("tok");
    fs::write(&tok, "admin").unwrap();
    init_git(&empty, false);
    init_git(&other, true);
    assert_eq!(git_in(&SystemRunner, &bare, &["init", "--bare"]).code, 0);

    let env_for = |url: &str| {
        env_of(&[
            ("HOME", uhome.to_str().unwrap()),
            ("AIRPORT_HOME", ahome.to_str().unwrap()),
            (SERVER_URL_ENV, url),
            (TOKEN_FILE_ENV, tok.to_str().unwrap()),
            (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
        ])
    };
    let run_refusal = |tower: Tower, input: NewFlightInput, home_override: &Path| {
        let rec = RecordingHttp::with_responses(vec![(200, r#"{"tickets":[]}"#.into())]);
        let env = env_for(&rec.url);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        let ctx = TowerContext {
            space: "sp1".into(),
            tower,
            flights: vec![],
            caller: crate::http::HttpClient::new(
                crate::http::BaseUrl::Static(rec.url.clone()),
                None,
            ),
        };
        let runner = ReadOnlyGitRunner::new();
        let err = create(
            &cfg,
            &ctx,
            input,
            &env,
            &runner,
            &FakeClock::new(1_000),
            None,
            Some(home_override),
        )
        .unwrap_err();
        let calls = rec.finish();
        assert_eq!(calls.len(), 1, "unexpected extra HTTP calls: {calls:?}");
        assert_eq!(calls[0].0, "GET");
        assert!(calls[0].1.starts_with("/api/v1/tickets?"), "{calls:?}");
        assert!(
            runner.calls().iter().all(|c| c[0] == "git"
                && !c.iter().any(|a| a == "add")
                && c.iter().any(|a| a == "rev-parse" || a == "list")),
            "unexpected runner calls: {:?}",
            runner.calls()
        );
        err.message
    };

    // 1. Repository with no commit is refused.
    let msg = run_refusal(
        tower_at(&empty, None),
        input_of(Some("a"), "T", "C", None, None),
        &uhome,
    );
    assert_eq!(
        msg,
        format!("flight a: {} has no commit to start from", empty.display())
    );

    // 2. Commit is checked BEFORE home folder: uhome as git repo with no commit gets commit error.
    init_git(&uhome, false);
    let msg = run_refusal(
        tower_at(&uhome, None),
        input_of(Some("a"), "T", "C", None, None),
        &uhome,
    );
    assert_eq!(
        msg,
        format!("flight a: {} has no commit to start from", uhome.display())
    );

    // 3. Home folder with a commit is refused (direct, via symlinked home, and from a subfolder).
    init_git(&uhome, true);
    let home_refusal = format!(
        "flight a: {} is the home folder, where omp makes no session worktree: a flight cannot work in this repository",
        uhome.display()
    );
    assert_eq!(
        run_refusal(
            tower_at(&uhome, None),
            input_of(Some("a"), "T", "C", None, None),
            &uhome
        ),
        home_refusal
    );
    let home_link = base.join("home-link");
    std::os::unix::fs::symlink(&uhome, &home_link).unwrap();
    assert_eq!(
        run_refusal(
            tower_at(&uhome, None),
            input_of(Some("a"), "T", "C", Some("~"), None),
            &home_link
        ),
        home_refusal
    );
    let home_sub = uhome.join("sub");
    fs::create_dir_all(&home_sub).unwrap();
    assert_eq!(
        run_refusal(
            tower_at(&home_sub, None),
            input_of(Some("a"), "T", "C", Some("~/sub"), None),
            &uhome
        ),
        home_refusal
    );

    // 4. Folder tower: plain folder refused in server mode, gone/bare refused, now-a-git-repo refused.
    assert!(
        run_refusal(
            tower_at(&plain, Some(true)),
            input_of(Some("a"), "T", "C", None, None),
            &uhome
        )
        .contains("not in a git repository")
    );
    assert_eq!(
        run_refusal(
            tower_at(&gone, Some(true)),
            input_of(Some("a"), "T", "C", None, None),
            &uhome
        ),
        format!(
            "flight a: {} names no folder, or a bare repository",
            gone.display()
        )
    );
    assert_eq!(
        run_refusal(
            tower_at(&bare, Some(true)),
            input_of(Some("a"), "T", "C", None, None),
            &uhome
        ),
        format!(
            "flight a: {} names no folder, or a bare repository",
            bare.display()
        )
    );
    init_git(&plain, true);
    for repo_arg in [None, Some("")] {
        assert_eq!(
            run_refusal(
                tower_at(&plain, Some(true)),
                input_of(Some("a"), "T", "C", repo_arg, None),
                &uhome
            ),
            format!(
                "flight a: {} is in a git repository now: name it with repo",
                plain.display()
            )
        );
    }

    // 5. Repo naming another folder outside the tower's own folder is refused.
    let msg_other = run_refusal(
        tower_at(&plain, None),
        input_of(Some("a"), "T", "C", Some(other.to_str().unwrap()), None),
        &uhome,
    );
    assert_eq!(
        msg_other,
        "flight a: a tower works in its own folder (plain) only, not other"
    );

    // 5b. A subfolder of the tower's folder that is itself another git repository (another place)
    // is refused even though its path starts with the tower's place_key prefix.
    let sub_place = plain.join("sub-place");
    fs::create_dir_all(&sub_place).unwrap();
    init_git(&sub_place, true);
    let msg_sub_place = run_refusal(
        tower_at(&plain, None),
        input_of(Some("a"), "T", "C", Some("sub-place"), None),
        &uhome,
    );
    assert_eq!(
        msg_sub_place,
        "flight a: a tower works in its own folder (plain) only, not sub-place"
    );
    // 6. ~foo is a relative path from tower's folder, not home; blank repo "   " is a path.
    assert_eq!(
        run_refusal(
            tower_at(&plain, None),
            input_of(Some("a"), "T", "C", Some("~foo"), None),
            &uhome
        ),
        "flight a: ~foo names no folder, or a bare repository"
    );
    assert_eq!(
        run_refusal(
            tower_at(&plain, None),
            input_of(Some("a"), "T", "C", Some("   "), None),
            &uhome
        ),
        "flight a:     names no folder, or a bare repository"
    );

    let _ = fs::remove_dir_all(&base);
}

#[test]
fn create_enforces_validation_order_utf16_limits_callsign_picking_and_409_mapping() {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!("airport-new-val-{}-{n}", std::process::id()));
    let (repo, uhome, ahome, install) = (
        base.join("repo"),
        base.join("uhome"),
        base.join("ahome"),
        base.join("install"),
    );
    for d in [&repo, &uhome, &ahome, &install.join("prompts/templates")] {
        fs::create_dir_all(d).unwrap();
    }
    let base = fs::canonicalize(&base).unwrap();
    let (repo, uhome, ahome, install) = (
        base.join("repo"),
        base.join("uhome"),
        base.join("ahome"),
        base.join("install"),
    );
    fs::write(
        install.join("prompts/templates/FLIGHT_TEMPLATE.md"),
        "hi {{flight}}\n",
    )
    .unwrap();
    fs::create_dir_all(ahome.join("spaces/sp1")).unwrap();
    fs::write(ahome.join("spaces/sp1/controller.token"), "ctrl").unwrap();
    let tok = base.join("tok");
    fs::write(&tok, "admin").unwrap();
    init_git(&repo, true);

    let env_for = |url: &str| {
        env_of(&[
            ("HOME", uhome.to_str().unwrap()),
            ("AIRPORT_HOME", ahome.to_str().unwrap()),
            (SERVER_URL_ENV, url),
            (TOKEN_FILE_ENV, tok.to_str().unwrap()),
            (ADMIN_TOKEN_FILE_ENV, tok.to_str().unwrap()),
        ])
    };
    let tower = tower_at(&repo, None);

    // Table of input validation refusals (checked BEFORE any callsign pick or repo check).
    let long81 = "a".repeat(81);
    let astral41 = "😀".repeat(41);
    let astral4001 = "😀".repeat(4001);
    let charter_ws_over = format!("{}\n\n", "x".repeat(8000));
    let id25 = "a".repeat(25);
    let bad_cases: [(&str, NewFlightInput, &str); 9] = [
        (
            "25-char id",
            input_of(Some(&id25), "T", "C", None, None),
            "must match ^[a-z][a-z0-9-]{0,23}$",
        ),
        (
            "product word airport",
            input_of(Some("airport"), "T", "C", None, None),
            "is a word of the airport",
        ),
        (
            "product word controller",
            input_of(Some("controller"), "T", "C", None, None),
            "is a word of the airport",
        ),
        (
            "title >80 before blank charter",
            input_of(Some("a"), &long81, "", None, None),
            "flight a: title must be one line of 1-80 characters",
        ),
        (
            "41 astral symbols >80 UTF-16",
            input_of(Some("a"), &astral41, "C", None, None),
            "flight a: title must be one line of 1-80 characters",
        ),
        (
            "4001 astral symbols >8000 UTF-16",
            input_of(Some("a"), "T", &astral4001, None, None),
            "flight a: charter must be 1-8000 characters",
        ),
        (
            "charter whitespace counts toward 8000",
            input_of(Some("a"), "T", &charter_ws_over, None, None),
            "flight a: charter must be 1-8000 characters",
        ),
        (
            "charter checked before missing repo",
            input_of(Some("a"), "T", "   ", Some("missing-dir"), None),
            "flight a: charter must be 1-8000 characters",
        ),
        (
            "no callsign picked before bad title",
            input_of(None, "", "C", None, None),
            "flight: title must be one line of 1-80 characters",
        ),
    ];

    for (label, input, expected) in bad_cases {
        let rec = RecordingHttp::with_responses(vec![(200, r#"{"tickets":[]}"#.into())]);
        let env = env_for(&rec.url);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        let ctx = TowerContext {
            space: "sp1".into(),
            tower: tower.clone(),
            flights: vec![],
            caller: crate::http::HttpClient::new(
                crate::http::BaseUrl::Static(rec.url.clone()),
                None,
            ),
        };
        let runner = ReadOnlyGitRunner::new();
        let err = create(
            &cfg,
            &ctx,
            input,
            &env,
            &runner,
            &FakeClock::new(1_000),
            None,
            Some(&uhome),
        )
        .unwrap_err();
        assert!(
            err.message.contains(expected),
            "{label}: got {:?}, expected substring {:?}",
            err.message,
            expected
        );
        assert!(
            runner.calls().is_empty(),
            "{label}: validation refusal must invoke zero subprocesses, saw {:?}",
            runner.calls()
        );
        let calls = rec.finish();
        assert_eq!(
            calls.len(),
            1,
            "{label}: unexpected extra HTTP calls: {calls:?}"
        );
        assert_eq!(calls[0].0, "GET");
        assert!(calls[0].1.starts_with("/api/v1/tickets?"), "{calls:?}");
    }

    // Picked callsign is named in subsequent repo refusal.
    let rec_pick = RecordingHttp::with_responses(vec![
        (200, r#"{"tickets":[]}"#.into()),
        (200, r#"{"towers":[]}"#.into()),
    ]);
    let env_pick = env_for(&rec_pick.url);
    let cfg_pick = ServerConfig::require_from_env(&env_pick).unwrap();
    let ctx_pick = TowerContext {
        space: "sp1".into(),
        tower: tower.clone(),
        flights: vec![],
        caller: crate::http::HttpClient::new(
            crate::http::BaseUrl::Static(rec_pick.url.clone()),
            None,
        ),
    };
    let pick_runner = ReadOnlyGitRunner::new();
    let err_pick = create(
        &cfg_pick,
        &ctx_pick,
        input_of(None, "T", "C", Some("missing-dir"), None),
        &env_pick,
        &pick_runner,
        &FakeClock::new(1_000),
        None,
        Some(&uhome),
    )
    .unwrap_err();
    assert!(
        err_pick.message.starts_with("flight ")
            && err_pick
                .message
                .ends_with(": missing-dir names no folder, or a bare repository")
            && !err_pick.message.starts_with("flight :"),
        "expected picked callsign in refusal: {}",
        err_pick.message
    );
    assert!(
        pick_runner.calls().is_empty(),
        "missing-dir refusal must invoke zero subprocesses, saw {:?}",
        pick_runner.calls()
    );
    let pick_calls = rec_pick.finish();
    assert_eq!(pick_calls.len(), 2, "{pick_calls:?}");
    assert_eq!(pick_calls[0].0, "GET");
    assert!(pick_calls[0].1.starts_with("/api/v1/tickets?"));
    assert_eq!(
        (pick_calls[1].0.as_str(), pick_calls[1].1.as_str()),
        ("GET", "/api/v1/towers")
    );

    // 409 on PUT /flights/{id}?expected_terminal=none maps to "flight a exists already" and drops fresh copy.
    struct RunHc;
    impl CommandRunner for RunHc {
        fn run(&self, prog: &str, args: &[&str], opts: RunOptions<'_>) -> CommandOutput {
            if prog == "git" {
                return SystemRunner.run(prog, args, opts);
            }
            let out = match args[0] {
                "run" => r#"{"address":"t50"}"#,
                "wait" => r#"{"reason":"timeout"}"#,
                "kill" | "rm" => "{}",
                other => panic!("unexpected hc {other}"),
            };
            CommandOutput {
                code: 0,
                stdout: out.into(),
                stderr: String::new(),
            }
        }
    }
    let ptok_s = tok.display().to_string();
    let (u409, h409) = spawn_http(7, move |m, p| {
        match (m, p) {
        ("GET", p) if p.starts_with("/api/v1/tickets?") => (200, r#"{"tickets":[]}"#.into()),
        ("GET", p) if p.starts_with("/api/v1/places") => (200, r#"{"places":[]}"#.into()),
        ("DELETE", p) if p.contains("/sessions?prefix=sp1%2Fa%40") => (200, "{}".into()),
        ("POST", "/api/v1/tokens") => (
            200,
            serde_json::json!({"token_id":"tok-409","token_file":ptok_s,"role":"pilot","terminal_key":"t50"}).to_string(),
        ),
        ("PUT", "/api/v1/towers/sp1/flights/a?expected_terminal=none") => {
            (409, r#"{"error":"conflict"}"#.into())
        }
        ("DELETE", "/api/v1/tokens/tok-409") => (200, String::new()),
        ("POST", "/api/v1/tickets/release-all") => (200, r#"{"tickets":[]}"#.into()),
        other => panic!("unexpected HTTP {other:?}"),
    }
    });
    let env409 = env_for(&u409);
    let cfg409 = ServerConfig::require_from_env(&env409).unwrap();
    let ctx409 = TowerContext {
        space: "sp1".into(),
        tower,
        flights: vec![],
        caller: crate::http::HttpClient::new(crate::http::BaseUrl::Static(u409), None),
    };
    let err409 = create(
        &cfg409,
        &ctx409,
        input_of(Some("a"), "T", "C", None, None),
        &env409,
        &RunHc,
        &FakeClock::new(1_000),
        Some(&install),
        Some(&uhome),
    )
    .unwrap_err();
    assert_eq!(err409.message, "flight a exists already");
    assert_eq!(h409.join().unwrap().len(), 7);
    let _ = fs::remove_dir_all(&base);
}
