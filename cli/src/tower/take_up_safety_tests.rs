use super::controller_command::{CONTROLLER_TEMPLATE, SpacePaths};
use super::folder_claim::KnownTowerEntry;
use super::take_up::{earlier_tower_of, take_up_earlier};
use super::take_up_tests::{FakeRunner, TempDir, mk_tower, ok};
use super::tower_tab::{EnsureOutcome, FolderClaimContext, TowerTabContext, ensure_controller};
use super::types::{AppSpace, AppTab, AppTerminal};
use crate::http::RawResponse;
use crate::run::CommandOutput;
use crate::test_support::{FakeClock, FakeHttp};
use airport_protocol::Tower;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::sync::{Arc, Mutex};

fn fail(s: &str) -> CommandOutput {
    CommandOutput {
        code: 1,
        stdout: String::new(),
        stderr: s.into(),
    }
}

fn raw(status: u16, body: &str) -> RawResponse {
    RawResponse {
        status,
        reason: String::new(),
        body: body.into(),
    }
}

fn seed_sessions(home: &std::path::Path, id: &str, content: &str) -> SpacePaths {
    let p = SpacePaths::new(home, id).unwrap();
    fs::create_dir_all(&p.omp_sessions).unwrap();
    fs::write(p.omp_sessions.join("s.jsonl"), content).unwrap();
    fs::write(&p.role, format!("role-{id}")).unwrap();
    p
}

#[test]
fn take_up_never_takes_from_another_folder_sibling_subfolder_or_other_folder_named_earlier() {
    let tmp = TempDir::new("other-folder");
    let home = tmp.0.join("state");

    let p_beta = seed_sessions(&home, "sp-beta", "beta-conv\n");
    let p_sibling = seed_sessions(&home, "sp-sibling", "sibling-conv\n");
    let p_named = seed_sessions(&home, "sp-named-other", "named-conv\n");

    let towers = vec![
        mk_tower("sp-beta", "/repos/beta", Some(("t-beta", 9_000))),
        mk_tower("sp-sibling", "/repos/alpha/sub-b", Some(("t-sib", 8_000))),
        mk_tower("sp-named-other", "/repos/gamma", Some(("t-gam", 7_000))),
    ];
    let listed = HashSet::from(["sp-new".to_string()]);
    let runner = FakeRunner(|_: &str, _: &[&str]| ok(r#"{"terminals":[]}"#));
    let p_new = SpacePaths::new(&home, "sp-new").unwrap();
    let base = mk_tower("sp-new", "/repos/alpha/sub-a", None);

    let taken = take_up_earlier(
        &runner,
        &home,
        &p_new,
        &base,
        &towers,
        &listed,
        Some("sp-named-other"),
    )
    .unwrap();
    assert_eq!(taken, None);
    assert!(!p_new.omp_sessions.exists());
    assert!(p_beta.omp_sessions.join("s.jsonl").exists());
    assert!(p_sibling.omp_sessions.join("s.jsonl").exists());
    assert!(p_named.omp_sessions.join("s.jsonl").exists());
}

#[test]
fn take_up_failure_before_move_leaves_source_sessions_intact_and_retry_completes_move() {
    let tmp = TempDir::new("fail-retry");
    let home = tmp.0.join("state");
    let folder = "/repos/alpha";

    let p_old = seed_sessions(&home, "sp-old", "keep-conv\n");
    fs::write(p_old.dir.join("no-reports"), "1").unwrap();

    let p_new = SpacePaths::new(&home, "sp-new").unwrap();
    fs::create_dir_all(p_new.dir.parent().unwrap()).unwrap();
    // Block p_new.dir with a regular file so DirBuilder::create fails before rename.
    fs::write(&p_new.dir, "blocker").unwrap();

    let towers = vec![mk_tower("sp-old", folder, Some(("t-old", 1_000)))];
    let listed = HashSet::from(["sp-new".to_string()]);
    let runner = FakeRunner(|_: &str, _: &[&str]| ok(r#"{"terminals":[]}"#));
    let base = mk_tower("sp-new", folder, None);

    assert!(take_up_earlier(&runner, &home, &p_new, &base, &towers, &listed, None).is_err());
    assert_eq!(
        fs::read_to_string(p_old.omp_sessions.join("s.jsonl")).unwrap(),
        "keep-conv\n"
    );
    assert!(p_old.role.exists());

    // Remove the blocking file and retry: take-up moves sessions, copies no-reports, keeps earlier role.md.
    fs::remove_file(&p_new.dir).unwrap();
    let taken = take_up_earlier(&runner, &home, &p_new, &base, &towers, &listed, None).unwrap();
    assert_eq!(taken.as_deref(), Some("sp-old"));
    assert_eq!(
        fs::read_to_string(p_new.omp_sessions.join("s.jsonl")).unwrap(),
        "keep-conv\n"
    );
    assert_eq!(
        fs::read_to_string(p_new.dir.join("no-reports")).unwrap(),
        "1"
    );
    assert!(!p_old.omp_sessions.exists());
    assert_eq!(fs::read_to_string(&p_old.role).unwrap(), "role-sp-old");
}

#[test]
fn take_up_skips_empty_and_live_towers_ranks_by_since_and_chains() {
    let tmp = TempDir::new("rank-chain");
    let home = tmp.0.join("state");
    let folder = "/repos/alpha";

    // Empty newer tower (dir exists, no files in omp_sessions).
    let p_empty = SpacePaths::new(&home, "sp-empty").unwrap();
    fs::create_dir_all(&p_empty.omp_sessions).unwrap();

    // Live-omp newer tower, plus two dead/exited older towers on the same space_folder.
    let p_live = seed_sessions(&home, "sp-live", "live-conv\n");
    let p_older_hi = seed_sessions(&home, "sp-older-hi", "older-hi\n");
    let p_older_lo = seed_sessions(&home, "sp-older-lo", "older-lo\n");

    let towers = vec![
        mk_tower("sp-empty", folder, Some(("t-empty", 9_000))),
        mk_tower("sp-live", folder, Some(("t-live", 8_000))),
        mk_tower("sp-older-lo", folder, Some(("t-lo", 2_000))),
        mk_tower("sp-older-hi", folder, Some(("t-hi", 5_000))),
    ];
    let ls_body = r#"{"terminals":[
        {"address":"t-live","state":"live","status":"idle"},
        {"address":"t-hi","state":"finished","status":null}
    ]}"#;
    let runner = FakeRunner(move |_: &str, _: &[&str]| ok(ls_body));
    let listed = HashSet::from(["sp-mid".to_string()]);
    let p_mid = SpacePaths::new(&home, "sp-mid").unwrap();
    let base_mid = mk_tower("sp-mid", folder, None);

    let first = take_up_earlier(&runner, &home, &p_mid, &base_mid, &towers, &listed, None).unwrap();
    assert_eq!(first.as_deref(), Some("sp-older-hi"));
    assert_eq!(
        fs::read_to_string(p_mid.omp_sessions.join("s.jsonl")).unwrap(),
        "older-hi\n"
    );
    assert!(p_live.omp_sessions.join("s.jsonl").exists());
    assert!(p_older_lo.omp_sessions.join("s.jsonl").exists());
    assert!(!p_older_hi.omp_sessions.exists());

    // Chain: sp-mid becomes unlisted and dead, sp-next takes up from sp-mid.
    let mid_tower = mk_tower("sp-mid", folder, Some(("t-mid", 10_000)));
    let mut towers_chain = towers;
    towers_chain.push(mid_tower);
    let listed_next = HashSet::from(["sp-next".to_string()]);
    let p_next = SpacePaths::new(&home, "sp-next").unwrap();
    let base_next = mk_tower("sp-next", folder, None);
    let second = take_up_earlier(
        &runner,
        &home,
        &p_next,
        &base_next,
        &towers_chain,
        &listed_next,
        None,
    )
    .unwrap();
    assert_eq!(second.as_deref(), Some("sp-mid"));
    assert_eq!(
        fs::read_to_string(p_next.omp_sessions.join("s.jsonl")).unwrap(),
        "older-hi\n"
    );
    assert!(!p_mid.omp_sessions.exists());
}

#[test]
fn earlier_tower_of_picks_newest_breaks_ties_by_id_and_rejects_missing_created_ms_or_unreadable() {
    let folder = "/repos/alpha";
    let entry = |t: Tower| KnownTowerEntry {
        tower: Some(t),
        error: None,
    };
    let mk_space = |terms: &[&str]| AppSpace {
        id: "sp-cur".into(),
        folder: folder.into(),
        machine: Some(None),
        active: true,
        tabs: vec![AppTab {
            id: "tb1".into(),
            name: "1".into(),
            terminals: terms
                .iter()
                .map(|t| AppTerminal {
                    terminal: (*t).into(),
                    pane: format!("p-{t}"),
                })
                .collect(),
        }],
    };
    let listed = HashSet::from(["sp-cur".to_string()]);

    // 1. Two provable towers with different since -> newest wins.
    let known_diff = HashMap::from([
        (
            "sp-old".into(),
            entry(mk_tower("sp-old", folder, Some(("t-old", 3_000)))),
        ),
        (
            "sp-new".into(),
            entry(mk_tower("sp-new", folder, Some(("t-new", 6_000)))),
        ),
    ]);
    let r_all_ok = FakeRunner(|_: &str, args: &[&str]| match args[1] {
        "t-old" => ok(r#"{"created_ms":1000}"#),
        "t-new" => ok(r#"{"created_ms":5000}"#),
        other => fail(other),
    });
    assert_eq!(
        earlier_tower_of(
            &r_all_ok,
            &mk_space(&["t-old", "t-new"]),
            &known_diff,
            &listed
        )
        .as_deref(),
        Some("sp-new")
    );

    // 2. Two provable towers with equal since -> smaller id wins.
    let known_tie = HashMap::from([
        (
            "sp-b".into(),
            entry(mk_tower("sp-b", folder, Some(("t-b", 6_000)))),
        ),
        (
            "sp-a".into(),
            entry(mk_tower("sp-a", folder, Some(("t-a", 6_000)))),
        ),
    ]);
    let r_tie = FakeRunner(|_: &str, _: &[&str]| ok(r#"{"created_ms":5000}"#));
    assert_eq!(
        earlier_tower_of(&r_tie, &mk_space(&["t-b", "t-a"]), &known_tie, &listed).as_deref(),
        Some("sp-a")
    );

    // 3. Missing created_ms and unreadable hc get are no proof -> both skipped / None.
    let known_bad = HashMap::from([
        (
            "sp-nocreated".into(),
            entry(mk_tower("sp-nocreated", folder, Some(("t-nc", 9_000)))),
        ),
        (
            "sp-unread".into(),
            entry(mk_tower("sp-unread", folder, Some(("t-unr", 8_000)))),
        ),
    ]);
    let r_bad = FakeRunner(|_: &str, args: &[&str]| match args[1] {
        "t-nc" => ok(r#"{}"#),
        "t-unr" => fail("hc get failed"),
        other => fail(other),
    });
    assert_eq!(
        earlier_tower_of(&r_bad, &mk_space(&["t-nc", "t-unr"]), &known_bad, &listed),
        None
    );
}

#[test]
fn ensure_controller_moves_sessions_before_tab_new_and_recorded_controller_takes_nothing() {
    let tmp = TempDir::new("ensure-order");
    let root = &tmp.0;
    let install = root.join("install");
    let tpl = install.join(CONTROLLER_TEMPLATE);
    fs::create_dir_all(tpl.parent().unwrap()).unwrap();
    fs::write(&tpl, "controller of {{label}}\n{{scope}}\n").unwrap();
    let home = root.join("state");
    let folder = root.join("repo");
    fs::create_dir_all(&folder).unwrap();
    let folder_s = folder.display().to_string();
    let tok = root.join("tok");
    fs::write(&tok, "secret").unwrap();

    // Part A: Fresh tower moves earlier sessions strictly BEFORE tab.new runs.
    let p_old = seed_sessions(&home, "sp-old", "conv-a\n");
    let p_new = SpacePaths::new(&home, "sp-new").unwrap();
    fs::create_dir_all(&p_new.dir).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&tok, p_new.dir.join("controller.token")).unwrap();

    let old_tower = mk_tower("sp-old", &folder_s, Some(("t-old", 1_000)));
    let new_tower = mk_tower("sp-new", &folder_s, None);
    let new_json = serde_json::to_string(&new_tower).unwrap();
    let towers_json = serde_json::json!({"towers": [old_tower]}).to_string();
    let claim_ok = serde_json::json!({
        "place_key": folder_s, "tower_id": "sp-new", "token_id": "tok_1", "claimed_at": 1000
    })
    .to_string();

    let moved_before_tab_new = Arc::new(Mutex::new(None));
    let flag = Arc::clone(&moved_before_tab_new);
    let expected_session = p_new.omp_sessions.join("s.jsonl");
    let sp_after = serde_json::json!({
        "spaces": [{
            "id": "sp-new", "folder": folder_s, "machine": null, "active": true,
            "tabs": [{"id": "tb-new", "name": "tower", "terminals": [
                {"terminal": "t-new", "pane": "p-new"},
                {"terminal": "t-sh", "pane": "p-sh"}
            ]}]
        }]
    })
    .to_string();
    let runner_a = FakeRunner(move |prog: &str, args: &[&str]| {
        match (prog, args.first().copied(), args.get(1).copied()) {
            ("hc", Some("ls"), _) => ok(r#"{"terminals":[]}"#),
            ("hc", Some("get"), _) => ok(r#"{"cwd":""}"#),
            ("herdr-app", Some("do"), Some("tab.new")) => {
                *flag.lock().unwrap() = Some(expected_session.exists());
                ok(r#"{"tab":"tb-new","terminal":"t-new"}"#)
            }
            ("herdr-app", Some("do"), Some("tab.move")) => ok("{}"),
            ("herdr-app", Some("ls"), _) => ok(&sp_after),
            ("git", _, _) => fail("not a git repo"),
            other => panic!("unexpected {other:?}"),
        }
    });
    let clock = FakeClock::new(20_000);
    let ctx_a = TowerTabContext {
        install: &install,
        home: &home,
        user_home: root,
        runner: &runner_a,
        clock: &clock,
    };
    let empty_known = HashMap::new();
    let read_live = || Some(HashMap::new());
    let claim_ctx = FolderClaimContext::new(&[], &empty_known, &read_live);
    let http_a = FakeHttp::new(&[
        raw(404, r#"{"error":"not_found","message":"none"}"#),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &new_json),
        raw(200, &claim_ok),
        raw(200, &towers_json),
        raw(201, &new_json),
        raw(200, &new_json),
        raw(200, "null"),
        raw(200, "{}"),
    ]);
    let sp_a = AppSpace {
        id: "sp-new".into(),
        folder: folder_s.clone(),
        machine: Some(None),
        active: true,
        tabs: vec![AppTab {
            id: "tb-work".into(),
            name: "work".into(),
            terminals: vec![AppTerminal {
                terminal: "t-w".into(),
                pane: "p-w".into(),
            }],
        }],
    };
    let out_a = ensure_controller(
        &ctx_a,
        &http_a.store(&home),
        &sp_a,
        true,
        &HashSet::from(["sp-new".into()]),
        None,
        Some(&claim_ctx),
    )
    .unwrap();
    assert_eq!(out_a, EnsureOutcome::Created);
    assert_eq!(*moved_before_tab_new.lock().unwrap(), Some(true));
    assert!(p_old.role.exists());
    assert!(http_a.has("POST", "/api/v1/towers/sp-new/controller/take-up"));

    // Part B: Existing tower with recorded controller whose tab is gone takes NOTHING on remake.
    let p_other = seed_sessions(&home, "sp-other", "do-not-steal\n");
    let p_rec = SpacePaths::new(&home, "sp-rec").unwrap();
    fs::create_dir_all(&p_rec.dir).unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(&tok, p_rec.dir.join("controller.token")).unwrap();

    let rec_tower = mk_tower("sp-rec", &folder_s, Some(("t-gone", 5_000)));
    let rec_json = serde_json::to_string(&rec_tower).unwrap();
    let claim_rec = serde_json::json!({
        "place_key": folder_s, "tower_id": "sp-rec", "token_id": "tok_2", "claimed_at": 1000
    })
    .to_string();
    let sp_rec_after = serde_json::json!({
        "spaces": [{
            "id": "sp-rec", "folder": folder_s, "machine": null, "active": true,
            "tabs": [{"id": "tb-rec", "name": "tower", "terminals": [
                {"terminal": "t-rec", "pane": "p-rec"},
                {"terminal": "t-sh", "pane": "p-sh"}
            ]}]
        }]
    })
    .to_string();
    let runner_b = FakeRunner(move |prog: &str, args: &[&str]| {
        match (prog, args.first().copied(), args.get(1).copied()) {
            ("hc", Some("ls"), _) => ok(r#"{"terminals":[]}"#),
            ("herdr-app", Some("do"), Some("tab.new")) => {
                ok(r#"{"tab":"tb-rec","terminal":"t-rec"}"#)
            }
            ("herdr-app", Some("do"), Some("tab.move")) => ok("{}"),
            ("herdr-app", Some("ls"), _) => ok(&sp_rec_after),
            other => panic!("unexpected {other:?}"),
        }
    });
    let ctx_b = TowerTabContext {
        install: &install,
        home: &home,
        user_home: root,
        runner: &runner_b,
        clock: &clock,
    };
    let other_tower = mk_tower("sp-other", &folder_s, Some(("t-other", 1_000)));
    let other_list = serde_json::json!({"towers": [other_tower]}).to_string();
    // Extra responses ensure a mutant removing base.controller.is_none() reaches our assertions
    // instead of failing on queue exhaustion.
    let http_b = FakeHttp::new(&[
        raw(200, &rec_json),
        raw(200, r#"{"claims":[]}"#),
        raw(201, &rec_json),
        raw(200, &claim_rec),
        raw(201, &rec_json),
        raw(200, &rec_json),
        raw(200, &other_list),
        raw(200, "null"),
        raw(200, "{}"),
    ]);
    let sp_b = AppSpace {
        id: "sp-rec".into(),
        folder: folder_s,
        machine: Some(None),
        active: true,
        tabs: vec![AppTab {
            id: "tb-work".into(),
            name: "work".into(),
            terminals: vec![AppTerminal {
                terminal: "t-w".into(),
                pane: "p-w".into(),
            }],
        }],
    };
    let out_b = ensure_controller(
        &ctx_b,
        &http_b.store(&home),
        &sp_b,
        true,
        &HashSet::from(["sp-rec".into()]),
        None,
        Some(&claim_ctx),
    )
    .unwrap();
    assert_eq!(out_b, EnsureOutcome::Created);
    assert!(
        !http_b.calls().iter().any(|(_, p, _)| p.contains("take-up")),
        "recorded controller remake must never call any take-up endpoint"
    );
    assert!(
        !http_b.has("GET", "/api/v1/towers"),
        "recorded controller remake must not list towers for take-up"
    );
    assert_eq!(
        fs::read_to_string(p_other.omp_sessions.join("s.jsonl")).unwrap(),
        "do-not-steal\n"
    );
}
