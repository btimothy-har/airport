use super::give_tower::give_tower;
use super::tower_tab::{
    ClaimTicket, EnsureOutcome, FolderClaimContext, TowerTabContext, ensure_controller,
    open_controller,
};
use super::tower_tab_tests::{ScriptedRunner, TabFixture, fail, mk_tower, raw};
use super::types::{AppSpace, AppTab, AppTerminal};
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, ServerConfig, TOKEN_FILE_ENV};
use crate::places::SERVER_OLDER_MESSAGE;
use crate::run::CommandOutput;
use crate::status::refuse_if_folder_held;
use crate::test_env::env_of;
use crate::test_support::{FakeHttp, spawn_http};
use airport_protocol::ControllerRecord;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

fn ok(stdout: &str) -> CommandOutput {
    CommandOutput {
        code: 0,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

fn empty_space(id: &str, folder: &str, tabs: Vec<AppTab>) -> AppSpace {
    AppSpace {
        id: id.into(),
        folder: folder.into(),
        machine: None,
        active: true,
        tabs,
    }
}

fn tab_of(id: &str, name: &str, terminals: &[(&str, &str)]) -> AppTab {
    AppTab {
        id: id.into(),
        name: name.into(),
        terminals: terminals
            .iter()
            .map(|(t, p)| AppTerminal {
                terminal: (*t).into(),
                pane: (*p).into(),
            })
            .collect(),
    }
}

#[test]
fn retry_after_failed_tab_move_and_failed_pane_split_makes_no_second_controller_tab() {
    let f = TabFixture::new("partial-open", 10_000);
    let mut base = mk_tower("sp1", &f.folder);
    base.repo = Some(airport_protocol::PlaceRef {
        key: f.folder.clone(),
        label: "alpha".into(),
        main: f.folder.clone(),
        folder: None,
    });
    fs::create_dir_all(&f.p.dir).unwrap();
    fs::write(f.p.dir.join("taken-from"), "sp-old").unwrap();
    let tok_link = f.symlink_token();
    let claimed = ClaimTicket {
        token_file: tok_link,
        token_id: Some("tok_1".into()),
        minted_here: false,
        claimed_here: true,
    };

    // Part A: open_controller fails at tab.move AFTER saving controller PATCH and clearing taken-from.
    let marker_path = f.p.dir.join("taken-from");
    let marker_at_move: Arc<Mutex<Option<bool>>> = Arc::new(Mutex::new(None));
    let m_a = Arc::clone(&marker_at_move);
    let runner_a = ScriptedRunner {
        handler: move |prog: &str, args: &[&str]| match (
            prog,
            args.first().copied(),
            args.get(1).copied(),
        ) {
            ("herdr-app", Some("do"), Some("tab.new")) => {
                ok(r#"{"tab":"tb-ctrl","terminal":"t-ctrl"}"#)
            }
            ("herdr-app", Some("do"), Some("tab.move")) => {
                *m_a.lock().unwrap() = Some(marker_path.exists());
                fail("move boom")
            }
            other => panic!("unexpected {other:?}"),
        },
    };
    let base_json = serde_json::to_string(&base).unwrap();
    let http_a = FakeHttp::new(&[
        raw(201, &base_json),
        raw(200, &base_json),
        raw(200, "null"),
        raw(200, "{}"),
    ]);
    let err = open_controller(
        &f.ctx(&runner_a),
        &http_a.store(&f.home),
        &f.p,
        &base,
        Some("sp-old"),
        &claimed,
    )
    .unwrap_err();
    assert!(err.message.contains("move boom"), "got: {}", err.message);
    assert!(http_a.has("PATCH", "/api/v1/towers/sp1"));
    assert!(http_a.has("POST", "/api/v1/towers/sp1/controller/take-up"));
    assert_eq!(
        *marker_at_move.lock().unwrap(),
        Some(false),
        "taken-from must be cleared before tab.move"
    );

    // Retry ensure_controller with the saved controller tab still at index 1 -> no second tab.new, moves to index 1.
    let mut saved = base.clone();
    saved.controller = Some(ControllerRecord {
        terminal: "t-ctrl".into(),
        tab: "tb-ctrl".into(),
        since: 10_000,
        launched: 10_000,
    });
    let saved_json = serde_json::to_string(&saved).unwrap();
    let calls_retry: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let cr = Arc::clone(&calls_retry);
    let runner_retry = ScriptedRunner {
        handler: move |prog: &str, args: &[&str]| {
            cr.lock()
                .unwrap()
                .push(format!("{prog} {}", args.join(" ")));
            match (prog, args.first().copied(), args.get(1).copied()) {
                ("herdr-app", Some("do"), Some("tab.move")) => ok("{}"),
                ("hc", Some("get"), _) => ok(r#"{"status":{"app":"omp","state":"idle"}}"#),
                other => panic!("unexpected {other:?}"),
            }
        },
    };
    let space_idx1 = empty_space(
        "sp1",
        &f.folder,
        vec![
            tab_of("tb-other", "work", &[("t-w", "p-w")]),
            tab_of("tb-ctrl", "tower", &[("t-ctrl", "p-ctrl")]),
        ],
    );
    let http_retry = FakeHttp::new(&[raw(200, &saved_json)]);
    let outcome = ensure_controller(
        &f.ctx(&runner_retry),
        &http_retry.store(&f.home),
        &space_idx1,
        true,
        &HashSet::from(["sp1".into()]),
        None,
        None,
    )
    .unwrap();
    assert_eq!(outcome, EnsureOutcome::Kept);
    let retry_log = calls_retry.lock().unwrap();
    assert!(!retry_log.iter().any(|c| c.contains("tab.new")));
    assert!(
        retry_log
            .iter()
            .any(|c| c.contains("tab.move") && c.contains(r#""index":1"#))
    );

    // Part B: open_controller fails at pane.split; retry via give_tower makes only companion shell,
    // no second tab.new, and focuses controller; also pane.focus error is surfaced.
    let sp1_single_pane = serde_json::json!({
        "spaces": [{
            "id": "sp1", "folder": f.folder, "machine": null, "active": true,
            "tabs": [{"id": "tb-ctrl", "name": "tower", "terminals": [{"terminal": "t-ctrl", "pane": "p-ctrl"}]}]
        }]
    })
    .to_string();
    let sp1_for_open = sp1_single_pane.clone();
    let runner_split_fail = ScriptedRunner {
        handler: move |prog: &str, args: &[&str]| match (
            prog,
            args.first().copied(),
            args.get(1).copied(),
        ) {
            ("herdr-app", Some("do"), Some("tab.new")) => {
                ok(r#"{"tab":"tb-ctrl","terminal":"t-ctrl"}"#)
            }
            ("herdr-app", Some("do"), Some("tab.move")) => ok("{}"),
            ("herdr-app", Some("ls"), _) => ok(&sp1_for_open),
            ("herdr-app", Some("do"), Some("pane.split")) => fail("split boom"),
            other => panic!("unexpected {other:?}"),
        },
    };
    let http_split = FakeHttp::new(&[raw(201, &saved_json), raw(200, &saved_json)]);
    let split_err = open_controller(
        &f.ctx(&runner_split_fail),
        &http_split.store(&f.home),
        &f.p,
        &base,
        None,
        &claimed,
    )
    .unwrap_err();
    assert!(split_err.message.contains("split boom"));
    assert!(http_split.has("PATCH", "/api/v1/towers/sp1"));

    let retry_cmds: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let rc = Arc::clone(&retry_cmds);
    let sp1_for_give = sp1_single_pane.clone();
    let runner_repair = ScriptedRunner {
        handler: move |prog: &str, args: &[&str]| {
            rc.lock()
                .unwrap()
                .push(format!("{prog} {}", args.join(" ")));
            match (prog, args.first().copied(), args.get(1).copied()) {
                ("herdr-app", Some("ls"), _) => ok(&sp1_for_give),
                ("hc", Some("get"), _) => ok(r#"{"status":{"app":"omp","state":"idle"}}"#),
                ("herdr-app", Some("do"), Some("pane.split")) => ok("{}"),
                ("herdr-app", Some("do"), Some("pane.focus")) => ok("{}"),
                other => panic!("unexpected {other:?}"),
            }
        },
    };
    let towers_list = serde_json::json!({"towers": [saved]}).to_string();
    let http_repair = FakeHttp::new(&[
        raw(200, &towers_list),
        raw(200, &saved_json),
        raw(200, &saved_json),
    ]);
    let said = give_tower(
        &f.ctx(&runner_repair),
        &http_repair.store(&f.home),
        true,
        None::<fn() -> Result<String, super::folder_claim::FolderClaimError>>,
        None,
        Vec::new,
    )
    .unwrap();
    assert_eq!(said, None);
    let log = retry_cmds.lock().unwrap();
    assert!(!log.iter().any(|c| c.contains("tab.new")));
    assert_eq!(log.iter().filter(|c| c.contains("pane.split")).count(), 1);
    assert_eq!(log.iter().filter(|c| c.contains("pane.focus")).count(), 1);

    // pane.focus failure is surfaced as Err.
    let sp1_two_panes = serde_json::json!({
        "spaces": [{
            "id": "sp1", "folder": f.folder, "machine": null, "active": true,
            "tabs": [{"id": "tb-ctrl", "name": "tower", "terminals": [
                {"terminal": "t-ctrl", "pane": "p-ctrl"},
                {"terminal": "t-sh", "pane": "p-sh"}
            ]}]
        }]
    })
    .to_string();
    let runner_focus_fail = ScriptedRunner {
        handler: move |prog: &str, args: &[&str]| match (
            prog,
            args.first().copied(),
            args.get(1).copied(),
        ) {
            ("herdr-app", Some("ls"), _) => ok(&sp1_two_panes),
            ("hc", Some("get"), _) => ok(r#"{"status":{"app":"omp","state":"idle"}}"#),
            ("herdr-app", Some("do"), Some("pane.focus")) => fail("focus boom"),
            other => panic!("unexpected {other:?}"),
        },
    };
    let http_focus = FakeHttp::new(&[
        raw(200, &towers_list),
        raw(200, &saved_json),
        raw(200, &saved_json),
    ]);
    let focus_err = give_tower(
        &f.ctx(&runner_focus_fail),
        &http_focus.store(&f.home),
        true,
        None::<fn() -> Result<String, super::folder_claim::FolderClaimError>>,
        None,
        Vec::new,
    )
    .unwrap_err();
    assert!(focus_err.message.contains("focus boom"));
}

#[test]
fn closed_tower_tab_with_recorded_controller_is_remade_once_in_recorded_folder() {
    let f = TabFixture::new("closed-tab", 20_000);
    let recorded_dir = f.root.join("recorded-repo");
    fs::create_dir_all(&recorded_dir).unwrap();
    let recorded_s = recorded_dir.display().to_string();
    let mut existing = mk_tower("sp1", &recorded_s);
    existing.space_folder = Some(f.folder.clone());
    existing.controller = Some(ControllerRecord {
        terminal: "t-gone".into(),
        tab: "tb-gone".into(),
        since: 1_000,
        launched: 1_000,
    });
    let existing_json = serde_json::to_string(&existing).unwrap();
    f.symlink_token();

    let tab_new_payloads: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
    let cap = Arc::clone(&tab_new_payloads);
    let sp_after = serde_json::json!({
        "spaces": [{
            "id": "sp1", "folder": f.folder, "machine": null, "active": true,
            "tabs": [{"id": "tb-new", "name": "tower", "terminals": [
                {"terminal": "t-new", "pane": "p-new"},
                {"terminal": "t-sh", "pane": "p-sh"}
            ]}]
        }]
    })
    .to_string();
    let runner = ScriptedRunner {
        handler: move |prog: &str, args: &[&str]| match (
            prog,
            args.first().copied(),
            args.get(1).copied(),
        ) {
            ("herdr-app", Some("do"), Some("tab.new")) => {
                cap.lock()
                    .unwrap()
                    .push(serde_json::from_str(args[2]).unwrap());
                ok(r#"{"tab":"tb-new","terminal":"t-new"}"#)
            }
            ("herdr-app", Some("do"), Some("tab.move")) => ok("{}"),
            ("herdr-app", Some("ls"), _) => ok(&sp_after),
            other => panic!("unexpected {other:?}"),
        },
    };
    let claim_ok = serde_json::json!({
        "place_key": recorded_s, "tower_id": "sp1", "token_id": "tok_1", "claimed_at": 1000
    })
    .to_string();
    let http = FakeHttp::new(&[
        raw(200, &existing_json),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &existing_json),
        raw(200, &claim_ok),
        raw(201, &existing_json),
        raw(200, &existing_json),
    ]);
    let empty_known = HashMap::new();
    let read_live = || Some(HashMap::new());
    let claim_ctx = FolderClaimContext::new(&[], &empty_known, &read_live);
    let space = empty_space(
        "sp1",
        &f.folder,
        vec![tab_of("tb-work", "work", &[("t-w", "p-w")])],
    );
    let out = ensure_controller(
        &f.ctx(&runner),
        &http.store(&f.home),
        &space,
        true,
        &HashSet::from(["sp1".into()]),
        None,
        Some(&claim_ctx),
    )
    .unwrap();
    assert_eq!(out, EnsureOutcome::Created);
    let made = tab_new_payloads.lock().unwrap();
    assert_eq!(made.len(), 1);
    assert_eq!(made[0]["folder"], recorded_s);
    assert_eq!(made[0]["focus"], false);
    assert!(!http.has("POST", "/api/v1/towers/sp1/take-up"));
}

#[test]
fn allow_home_edge_cases_and_failed_hc_send_and_shell_table() {
    let f = TabFixture::new("allow-home", 50_000);
    let real_home = f.root.join("real-home");
    let link_to_home = f.root.join("home-link");
    let other_dir = f.root.join("elsewhere");
    fs::create_dir_all(&real_home).unwrap();
    fs::create_dir_all(&other_dir).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&real_home, &link_to_home).unwrap();

    let real_home_s = real_home.display().to_string();
    let link_s = link_to_home.display().to_string();
    let other_s = other_dir.display().to_string();
    f.symlink_token();

    // 1. Symlinked user_home + recorded folder == real_home -> --allow-home present.
    // 2. Real user_home + recorded folder is a symlink to home -> --allow-home absent.
    // 3. Space folder is home, recorded folder is elsewhere -> --allow-home absent.
    let cases = [
        (
            "symlinked-user-home",
            &link_to_home,
            &real_home_s,
            &real_home_s,
            true,
        ),
        ("symlinked-folder", &real_home, &link_s, &link_s, false),
        (
            "home-space-elsewhere-folder",
            &real_home,
            &other_s,
            &real_home_s,
            false,
        ),
    ];
    for (name, uhome, rec_folder, sp_folder, expect_allow_home) in cases {
        let mut tower = mk_tower("sp1", rec_folder);
        tower.space_folder = Some(sp_folder.clone());
        tower.controller = Some(ControllerRecord {
            terminal: "t-ctrl".into(),
            tab: "tb-ctrl".into(),
            since: 1_000,
            launched: 1_000,
        });
        let t_json = serde_json::to_string(&tower).unwrap();
        let sent_line: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let cap = Arc::clone(&sent_line);
        let runner = ScriptedRunner {
            handler: move |prog: &str, args: &[&str]| match (prog, args.first().copied()) {
                ("hc", Some("get")) => {
                    ok(r#"{"status":null,"pid":42,"foreground":{"name":"zsh","pid":42}}"#)
                }
                ("hc", Some("send")) => {
                    *cap.lock().unwrap() = Some(args[3].into());
                    ok("{}")
                }
                other => panic!("unexpected {other:?}"),
            },
        };
        let ctx = TowerTabContext {
            install: &f.install,
            home: &f.home,
            user_home: uhome,
            runner: &runner,
            clock: &f.clock,
        };
        let claim_ok = serde_json::json!({
            "place_key": rec_folder, "tower_id": "sp1", "token_id": "tok_1", "claimed_at": 1000
        })
        .to_string();
        let empty_known = HashMap::new();
        let read_live = || Some(HashMap::new());
        let claim_ctx = FolderClaimContext::new(&[], &empty_known, &read_live);
        let http = FakeHttp::new(&[
            raw(200, &t_json),
            raw(200, r#"{"claims":[]}"#),
            raw(201, &t_json),
            raw(200, &claim_ok),
            raw(201, &t_json),
            raw(200, &t_json),
        ]);
        let sp = empty_space(
            "sp1",
            sp_folder,
            vec![tab_of("tb-ctrl", "tower", &[("t-ctrl", "p-ctrl")])],
        );
        ensure_controller(
            &ctx,
            &http.store(&f.home),
            &sp,
            true,
            &HashSet::from(["sp1".into()]),
            None,
            Some(&claim_ctx),
        )
        .unwrap();
        let line = sent_line.lock().unwrap().clone().expect(name);
        assert_eq!(
            line.contains("--allow-home"),
            expect_allow_home,
            "case {name}: line={line}"
        );
        // Also verify first-launch open_controller argv for the same case.
        let open_argv: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let cap_argv = Arc::clone(&open_argv);
        let sp_after = serde_json::json!({
            "spaces": [{
                "id": "sp1", "folder": sp_folder, "machine": null, "active": true,
                "tabs": [{"id": "tb-open", "name": "tower", "terminals": [
                    {"terminal": "t-open", "pane": "p-open"},
                    {"terminal": "t-sh", "pane": "p-sh"}
                ]}]
            }]
        })
        .to_string();
        let runner_open = ScriptedRunner {
            handler: move |prog: &str, args: &[&str]| match (
                prog,
                args.first().copied(),
                args.get(1).copied(),
            ) {
                ("herdr-app", Some("do"), Some("tab.new")) => {
                    let p: serde_json::Value = serde_json::from_str(args[2]).unwrap();
                    *cap_argv.lock().unwrap() = p["argv"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|v| v.as_str().unwrap().to_string())
                        .collect();
                    ok(r#"{"tab":"tb-open","terminal":"t-open"}"#)
                }
                ("herdr-app", Some("do"), Some("tab.move")) => ok("{}"),
                ("herdr-app", Some("ls"), _) => ok(&sp_after),
                other => panic!("unexpected {other:?}"),
            },
        };
        let ctx_open = TowerTabContext {
            install: &f.install,
            home: &f.home,
            user_home: uhome,
            runner: &runner_open,
            clock: &f.clock,
        };
        let http_open = FakeHttp::new(&[raw(201, &t_json), raw(200, &t_json)]);
        let claimed_open = ClaimTicket {
            token_file: f.p.dir.join("controller.token"),
            token_id: Some("tok_1".into()),
            minted_here: false,
            claimed_here: true,
        };
        open_controller(
            &ctx_open,
            &http_open.store(&f.home),
            &f.p,
            &tower,
            None,
            &claimed_open,
        )
        .unwrap();
        assert_eq!(
            open_argv
                .lock()
                .unwrap()
                .iter()
                .any(|w| w == "--allow-home"),
            expect_allow_home,
            "open_controller case {name}"
        );
    }

    // 4. Failed hc send leaves launched unchanged (no PATCH) and reports error.
    let mut tower = mk_tower("sp1", &f.folder);
    tower.controller = Some(ControllerRecord {
        terminal: "t-ctrl".into(),
        tab: "tb-ctrl".into(),
        since: 1_000,
        launched: 1_000,
    });
    let t_json = serde_json::to_string(&tower).unwrap();
    let runner_send_fail = ScriptedRunner {
        handler: move |prog: &str, args: &[&str]| match (prog, args.first().copied()) {
            ("hc", Some("get")) => {
                ok(r#"{"status":null,"pid":99,"foreground":{"name":"bash","pid":99}}"#)
            }
            ("hc", Some("send")) => fail("send broken"),
            other => panic!("unexpected {other:?}"),
        },
    };
    let empty_known = HashMap::new();
    let read_live = || Some(HashMap::new());
    let claim_ctx = FolderClaimContext::new(&[], &empty_known, &read_live);
    let claim_ok = f.claim_json("sp1", "tok_1");
    let http_send_fail = FakeHttp::new(&[
        raw(200, &t_json),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &t_json),
        raw(200, &claim_ok),
    ]);
    let sp = empty_space(
        "sp1",
        &f.folder,
        vec![tab_of("tb-ctrl", "tower", &[("t-ctrl", "p-ctrl")])],
    );
    let err = ensure_controller(
        &f.ctx(&runner_send_fail),
        &http_send_fail.store(&f.home),
        &sp,
        true,
        &HashSet::from(["sp1".into()]),
        None,
        Some(&claim_ctx),
    )
    .unwrap_err();
    assert!(err.message.contains("send broken"));
    assert!(
        !http_send_fail.has("PATCH", "/api/v1/towers/sp1"),
        "failed hc send must not PATCH launched timestamp"
    );

    // 5. All supported shells (bash, fish, sh, dash, ksh) trigger relaunch when pid matches.
    for shell in ["bash", "fish", "sh", "dash", "ksh"] {
        let sent = Arc::new(Mutex::new(false));
        let s_flag = Arc::clone(&sent);
        let shell_s = shell.to_string();
        let runner_sh = ScriptedRunner {
            handler: move |prog: &str, args: &[&str]| match (prog, args.first().copied()) {
                ("hc", Some("get")) => ok(&format!(
                    r#"{{"status":null,"pid":77,"foreground":{{"name":"{shell_s}","pid":77}}}}"#
                )),
                ("hc", Some("send")) => {
                    *s_flag.lock().unwrap() = true;
                    ok("{}")
                }
                other => panic!("unexpected {other:?}"),
            },
        };
        let http_sh = FakeHttp::new(&[
            raw(200, &t_json),
            raw(200, r#"{"claims":[]}"#),
            raw(201, &t_json),
            raw(200, &claim_ok),
            raw(201, &t_json),
            raw(200, &t_json),
        ]);
        ensure_controller(
            &f.ctx(&runner_sh),
            &http_sh.store(&f.home),
            &sp,
            true,
            &HashSet::from(["sp1".into()]),
            None,
            Some(&claim_ctx),
        )
        .unwrap();
        assert!(*sent.lock().unwrap(), "shell {shell} must trigger relaunch");
    }
}

#[test]
fn ensure_tower_exists_refuses_409_collision_on_different_place_key_and_status_maps_older_server_404()
 {
    let f = TabFixture::new("409-collision", 10_000);
    let base = mk_tower("sp1", &f.folder);
    let mut other = mk_tower("sp1", "/other-place");
    other.place_key = "/other-place".into();
    let other_json = serde_json::to_string(&other).unwrap();

    let http = FakeHttp::new(&[
        raw(409, r#"{"error":"conflict","message":"exists"}"#),
        raw(200, &other_json),
    ]);
    let err = http.store(&f.home).ensure_tower_exists(&base).unwrap_err();
    assert_eq!(
        err.message,
        format!(
            "tower sp1 already exists for folder /other-place, not {}",
            f.folder
        )
    );
    assert!(!http.has("PATCH", "/api/v1/towers/sp1"));

    // status refuse_if_folder_held maps 404 on /api/v1/folder-claims to SERVER_OLDER_MESSAGE.
    let (url, bg) = spawn_http(1, |m, p| match (m, p) {
        ("GET", p) if p.starts_with("/api/v1/folder-claims") => {
            (404, r#"{"error":"not_found","message":"no route"}"#.into())
        }
        other => panic!("unexpected {other:?}"),
    });
    let env = env_of(&[
        ("AIRPORT_HOME", f.home.to_str().unwrap()),
        (SERVER_URL_ENV, &url),
        (TOKEN_FILE_ENV, f.tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, f.tok.to_str().unwrap()),
    ]);
    let cfg = ServerConfig::require_from_env(&env).unwrap();
    let ls_json = serde_json::json!({
        "spaces": [{"id": "sp1", "folder": f.folder, "machine": null, "tabs": []}]
    })
    .to_string();
    let runner = ScriptedRunner {
        handler: move |_: &str, _: &[&str]| ok(&ls_json),
    };
    let older_err = refuse_if_folder_held(&runner, &cfg, &env, "sp1").unwrap_err();
    assert_eq!(older_err.message, SERVER_OLDER_MESSAGE);
    assert_eq!(bg.join().unwrap().len(), 1);

    // Dangling controller.token symlink is replaced cleanly by ensure_controller_token.
    fs::create_dir_all(&f.p.dir).unwrap();
    let link = f.p.dir.join("controller.token");
    #[cfg(unix)]
    std::os::unix::fs::symlink(PathBuf::from("/nonexistent/dangling-target"), &link).unwrap();
    let http_tok = FakeHttp::new(&[raw(201, &f.mint_json("tok_fresh"))]);
    let got = http_tok
        .store(&f.home)
        .ensure_controller_token("sp1")
        .unwrap();
    assert_eq!(got, link);
    assert_eq!(fs::read_link(&link).unwrap(), f.tok);
}
