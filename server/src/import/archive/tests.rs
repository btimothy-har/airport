use super::*;
use crate::scratchpad::store::MAX_IMPORT_ID;
use crate::store::{TOWER_COLS, initialize_import_schema, row_to_tower};
use serde_json::json;
use std::os::unix::fs::symlink;
use std::sync::atomic::{AtomicU64, Ordering};

mod identifiers;
static NEXT_DIR: AtomicU64 = AtomicU64::new(0);
struct TempDir(PathBuf);
impl TempDir {
    fn new(label: &str) -> Self {
        let n = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "airport-archive-test-{}-{label}-{n}",
            std::process::id()
        ));
        fs::create_dir_all(dir.join("spaces")).unwrap();
        Self(dir)
    }
    fn path(&self) -> &Path {
        &self.0
    }
    fn spaces(&self) -> PathBuf {
        self.0.join("spaces")
    }
}
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn target_db() -> Connection {
    let mut conn = Connection::open_in_memory().unwrap();
    conn.execute_batch("PRAGMA foreign_keys = ON;").unwrap();
    initialize_import_schema(&mut conn).unwrap();
    conn
}

fn legacy_db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE controllers (space TEXT PRIMARY KEY, watch INTEGER, logCursor INTEGER, messageCursor INTEGER);
         CREATE TABLE sessions (key TEXT PRIMARY KEY, terminal TEXT NOT NULL, worktree TEXT, omp TEXT);
         CREATE TABLE flight_plans (id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, state TEXT NOT NULL, holds INTEGER NOT NULL, doc TEXT NOT NULL);",
    )
    .unwrap();
    conn
}

fn scratch_db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, standingRule INTEGER NOT NULL DEFAULT 0, struck INTEGER, reason TEXT, evidence TEXT);",
    )
    .unwrap();
    conn
}

fn scalar_i64(conn: &Connection, sql: &str) -> i64 {
    conn.query_row(sql, [], |r| r.get(0)).unwrap()
}

fn query_json_rows(conn: &Connection, sql: &str) -> Vec<Value> {
    conn.prepare(sql)
        .unwrap()
        .query_map([], |r| {
            Ok(serde_json::from_str(&r.get::<_, String>(0)?).unwrap())
        })
        .unwrap()
        .map(Result::unwrap)
        .collect()
}

fn tower_doc(space: &str, label: &str) -> Value {
    json!({
        "version": 2,
        "space": space,
        "label": label,
        "folder": format!("/sample/{space}"),
        "flights": []
    })
}

fn west_repo_doc(label: &str, with_inbox_pane: bool) -> Value {
    let mut doc = tower_doc("west", label);
    doc["spaceFolder"] = json!("/sample/space-west");
    doc["repo"] = json!({"key": "repo-west", "main": "/sample/main", "label": "West"});
    doc["controller"] = json!({"terminal": "seat1", "tab": "tab1", "since": 70, "launched": 80});
    if with_inbox_pane {
        doc["controller"]["inboxPane"] = json!("pane-old");
    }
    doc
}

fn write_store(copy_root: &Path, id: &str, json: &str) -> PathBuf {
    let dir = copy_root.join("spaces").join(id);
    fs::create_dir_all(&dir).unwrap();
    let file = dir.join("store.json");
    fs::write(&file, json).unwrap();
    file
}

fn write_tower(copy_root: &Path, id: &str, doc: Value) -> PathBuf {
    write_store(copy_root, id, &doc.to_string())
}

fn sample_plan_doc(id: i64, session: &str, state: &str, holds: i64) -> String {
    let mut doc = json!({
        "id": id, "session": session, "state": state, "base": "origin/main",
        "filed": 100, "closed": 500, "holds": holds,
        "objectives": ["ship archive"], "tickets": [9], "archivalNote": "keep-top",
        "steps": [{
            "id": "build", "kind": "build", "state": "completed", "goal": "build it",
            "criteria": ["works"], "fails": 0, "holdsAt": 2, "started": 110, "finished": 400,
            "archivalStep": 42,
            "checks": [{
                "n": 1, "started": 200, "commits": ["abc123"], "verdict": "pass",
                "at": 300, "explanation": "verified", "findings": [], "corrections": [],
                "checker": "chk-1", "archivalCheck": true
            }]
        }],
        "log": [{ "seq": 1, "at": 100, "who": "pilot", "what": "filed", "text": "ship archive" }]
    });
    if state == "ended" {
        doc["ended"] = json!({ "by": "person", "reason": "stopped" });
    }
    doc.to_string()
}

fn insert_plan(conn: &Connection, id: i64, session: &str, state: &str, holds: i64, doc: &str) {
    conn.execute(
        "INSERT INTO flight_plans (id, session, state, holds, doc) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, session, state, holds, doc],
    )
    .unwrap();
}

fn insert_sample_plan(conn: &Connection, id: i64, session: &str, state: &str, holds: i64) {
    insert_plan(
        conn,
        id,
        session,
        state,
        holds,
        &sample_plan_doc(id, session, state, holds),
    );
}

#[test]
fn empty_spaces_and_dir_without_store_return_no_towers() {
    let tmp = TempDir::new("empty");
    fs::create_dir_all(tmp.spaces().join("no-store")).unwrap();
    assert!(towers(tmp.path()).unwrap().is_empty());
}

#[test]
fn parses_repo_and_folder_towers_drops_inbox_pane_and_allows_shared_place() {
    let tmp = TempDir::new("valid-towers");
    let mut west_two = tower_doc("west-two", "West Two");
    west_two["repo"] = json!({"key": "repo-west", "main": "/sample/main", "label": "West"});
    write_tower(tmp.path(), "west", west_repo_doc("West Label", true));
    write_tower(tmp.path(), "west-two", west_two);
    write_tower(tmp.path(), "east", tower_doc("east", "East"));

    let found = towers(tmp.path()).unwrap();
    assert_eq!(found.len(), 3);
    let (east, west, west_two) = (&found[0], &found[1], &found[2]);

    assert_eq!(
        (east.id.as_str(), east.label.as_str(), east.folder.as_str()),
        ("east", "East", "/sample/east")
    );
    assert!(east.space_folder.is_none() && east.repo.is_none() && east.controller.is_none());

    assert_eq!(west.id, "west");
    assert_eq!(west.space_folder.as_deref(), Some("/sample/space-west"));
    let repo = west.repo.as_ref().unwrap();
    assert_eq!(
        (repo.key.as_str(), repo.main.as_str(), repo.label.as_str()),
        ("repo-west", "/sample/main", "West")
    );
    let ctrl = west.controller.as_ref().unwrap();
    assert_eq!(
        (
            ctrl.terminal.as_str(),
            ctrl.tab.as_str(),
            ctrl.since,
            ctrl.launched
        ),
        ("seat1", "tab1", 70, 80)
    );
    assert!(!serde_json::to_string(ctrl).unwrap().contains("inboxPane"));

    assert_eq!(west_two.id, "west-two");
    assert_eq!(west_two.repo.as_ref().unwrap().key, "repo-west");
}

#[test]
fn refuses_symlinks_and_hard_links_under_spaces() {
    let valid = tower_doc("west", "West").to_string();
    let outside = TempDir::new("outside");
    let out_store = outside.path().join("store.json");
    fs::write(&out_store, &valid).unwrap();

    let check = |label: &str, setup: &dyn Fn(&Path)| {
        let tmp = TempDir::new(label);
        setup(tmp.path());
        assert!(
            towers(tmp.path()).unwrap_err().contains("symlink"),
            "{label}"
        );
    };
    check("dir-link", &|p| {
        symlink(outside.path(), p.join("spaces/west")).unwrap()
    });
    check("file-link", &|p| {
        fs::create_dir_all(p.join("spaces/west")).unwrap();
        symlink(&out_store, p.join("spaces/west/store.json")).unwrap();
    });
    check("broken-link", &|p| {
        fs::create_dir_all(p.join("spaces/west")).unwrap();
        symlink(
            outside.path().join("missing.json"),
            p.join("spaces/west/store.json"),
        )
        .unwrap();
    });
    check("nested-link", &|p| {
        write_store(p, "west", &valid);
        fs::create_dir_all(p.join("spaces/west/sessions")).unwrap();
        symlink(&out_store, p.join("spaces/west/sessions/link")).unwrap();
    });
    check("root-reports-link", &|p| {
        write_store(p, "west", &valid);
        symlink(&out_store, p.join("reports")).unwrap();
    });
    check("root-no-reports-link", &|p| {
        write_store(p, "west", &valid);
        symlink(&out_store, p.join("no-reports")).unwrap();
    });

    let hard_link = TempDir::new("hard-link");
    let store = write_store(hard_link.path(), "west", &valid);
    fs::hard_link(&store, hard_link.spaces().join("alias.json")).unwrap();
    assert!(
        towers(hard_link.path())
            .unwrap_err()
            .contains("regular file")
    );

    for (label, rel) in [
        ("root-marker-dir", "reports"),
        ("tower-marker-dir", "spaces/west/no-reports"),
    ] {
        let dir = TempDir::new(label);
        write_store(dir.path(), "west", &valid);
        fs::create_dir_all(dir.path().join(rel)).unwrap();
        assert!(
            towers(dir.path()).unwrap_err().contains("regular file"),
            "{label}"
        );
    }
}

#[test]
fn ignores_non_tower_and_backup_directories_under_spaces() {
    let tmp = TempDir::new("dir-names");
    let max_len = "a".repeat(80);
    let too_long = "b".repeat(81);
    write_tower(tmp.path(), "a", tower_doc("a", "Short"));
    write_tower(tmp.path(), &max_len, tower_doc(&max_len, "Max"));
    for ignored in [
        "west.bak",
        "west.backup",
        "west.2026-12-18",
        ".backup",
        "not.an.id",
        "west backup",
        too_long.as_str(),
        "café",
    ] {
        write_store(tmp.path(), ignored, "{corrupt backup json");
    }
    symlink(tmp.path().join("x"), tmp.spaces().join("west.bak/link")).unwrap();
    write_store(tmp.path(), "backups/west", "{corrupt nested backup");
    let ids: Vec<String> = towers(tmp.path())
        .unwrap()
        .into_iter()
        .map(|t| t.id)
        .collect();
    assert_eq!(ids, vec!["a", max_len.as_str()]);
}

#[test]
fn preserves_reports_setting_with_legacy_marker_precedence() {
    let cases: &[(&str, &[&str], bool)] = &[
        ("no markers", &[], false),
        ("root reports only", &["reports"], true),
        ("tower reports only", &["spaces/west/reports"], true),
        ("both reports", &["reports", "spaces/west/reports"], true),
        (
            "root reports + tower no-reports",
            &["reports", "spaces/west/no-reports"],
            false,
        ),
        (
            "tower reports + root no-reports",
            &["no-reports", "spaces/west/reports"],
            false,
        ),
        (
            "root reports + root no-reports",
            &["reports", "no-reports"],
            false,
        ),
        (
            "tower reports + tower no-reports",
            &["spaces/west/reports", "spaces/west/no-reports"],
            false,
        ),
        ("root no-reports only", &["no-reports"], false),
    ];
    let tower_reports = |target: &Connection, id: &str| {
        let sql = format!("SELECT {TOWER_COLS} FROM towers WHERE id = ?1");
        target
            .query_row(&sql, [id], row_to_tower)
            .unwrap()
            .reports_enabled
    };
    for (label, markers, expected) in cases {
        let tmp = TempDir::new("reports-precedence");
        write_tower(tmp.path(), "west", tower_doc("west", "West"));
        for rel in *markers {
            fs::write(tmp.path().join(rel), "marker\n").unwrap();
        }
        let parsed = towers(tmp.path()).unwrap();
        let target = target_db();
        copy(&target, &legacy_db(), &scratch_db(), &parsed).unwrap();
        assert_eq!(tower_reports(&target, "west"), *expected, "case '{label}'");
    }

    let shared = TempDir::new("reports-shared-root");
    fs::write(shared.path().join("reports"), "").unwrap();
    write_tower(shared.path(), "east", tower_doc("east", "East"));
    write_tower(shared.path(), "west", tower_doc("west", "West"));
    fs::write(shared.spaces().join("west/no-reports"), "").unwrap();
    let parsed = towers(shared.path()).unwrap();
    let target = target_db();
    copy(&target, &legacy_db(), &scratch_db(), &parsed).unwrap();
    assert!(tower_reports(&target, "east"));
    assert!(!tower_reports(&target, "west"));
}

#[test]
fn refuses_unsupported_versions_and_invalid_tower_json() {
    let check_raw = |name: &str, dir: &str, json: &str, parts: &[&str]| {
        let tmp = TempDir::new("bad-json");
        write_store(tmp.path(), dir, json);
        let err = towers(tmp.path()).expect_err(name);
        for part in parts {
            assert!(
                err.contains(part),
                "case '{name}': '{err}' missing '{part}'"
            );
        }
    };
    let bad = |name: &str, f: fn(&mut Value), parts: &[&str]| {
        let mut v = tower_doc("west", "West");
        f(&mut v);
        check_raw(name, "west", &v.to_string(), parts);
    };
    fn rm(v: &mut Value, key: &str) {
        v.as_object_mut().unwrap().remove(key);
    }

    let w = "spaces/west/store.json";
    bad(
        "version 1",
        |v| v["version"] = json!(1),
        &[w, "1", "expected 2"],
    );
    bad(
        "string version",
        |v| v["version"] = json!("2"),
        &[w, "expected 2"],
    );
    bad(
        "float version",
        |v| v["version"] = json!(2.0),
        &[w, "2.0", "expected 2"],
    );
    bad(
        "missing version",
        |v| rm(v, "version"),
        &[w, "missing", "expected 2"],
    );
    check_raw("undecodable json", "west", "{not json", &[w]);
    let mut mismatch = tower_doc("south", "North");
    mismatch["folder"] = json!("/sample/north");
    check_raw(
        "space mismatch",
        "north",
        &mismatch.to_string(),
        &["spaces/north/store.json", "space"],
    );
    bad(
        "folder repo",
        |v| v["repo"] = json!({"key": "k", "main": "/m", "label": "L", "folder": true}),
        &[w, "folder"],
    );
    bad("blank label", |v| v["label"] = json!("   "), &[w]);
    bad("blank spaceFolder", |v| v["spaceFolder"] = json!(" "), &[w]);
    bad(
        "missing flights",
        |v| rm(v, "flights"),
        &[w, "invalid fields", "flights"],
    );
}

#[test]
fn document_decode_errors_name_path_field_or_position_without_echoing_values() {
    let verify = |name: &str, err: String, must: &[&str], forbid: &[&str]| {
        for part in must {
            assert!(
                err.contains(part),
                "case '{name}': '{err}' missing '{part}'"
            );
        }
        for secret in forbid {
            assert!(
                !err.contains(secret),
                "case '{name}': '{err}' echoed '{secret}'"
            );
        }
    };
    let w = "spaces/west/store.json";
    let mut bad_ctrl = west_repo_doc("West", false);
    bad_ctrl["controller"]["since"] = json!("SECRET_SINCE_VAL");
    let mut missing_repo_main = west_repo_doc("West", false);
    missing_repo_main["repo"]
        .as_object_mut()
        .unwrap()
        .remove("main");
    for (name, raw, must, forbid) in [
        (
            "tower syntax",
            r#"{"version": 2, "secret": SECRET_SYNTAX_VAL}"#.into(),
            &[w, "line 1", "column"][..],
            &["SECRET_SYNTAX_VAL"][..],
        ),
        (
            "tower bad field",
            bad_ctrl.to_string(),
            &[w, "controller.since"][..],
            &["SECRET_SINCE_VAL"][..],
        ),
        (
            "tower missing field",
            missing_repo_main.to_string(),
            &[w, "repo.main"][..],
            &[][..],
        ),
    ] {
        let tmp = TempDir::new("tower-decode");
        write_store(tmp.path(), "west", &raw);
        verify(name, towers(tmp.path()).expect_err(name), must, forbid);
    }

    let valid = sample_plan_doc(4, "sess-4", "complete", 2);
    let mut missing_goal: Value = serde_json::from_str(&valid).unwrap();
    missing_goal["steps"][0]
        .as_object_mut()
        .unwrap()
        .remove("goal");
    for (name, doc, must, forbid) in [
        (
            "plan syntax",
            r#"{"id": 4, "bad": SECRET_PLAN_JSON}"#.into(),
            &["flight plan 4", "line 1", "column"][..],
            &["SECRET_PLAN_JSON"][..],
        ),
        (
            "plan bad enum",
            valid.replace(r#""kind":"build""#, r#""kind":"SECRET_KIND_VAL""#),
            &["flight plan 4", "steps[0].kind"][..],
            &["SECRET_KIND_VAL"][..],
        ),
        (
            "plan bad check n",
            valid.replace(r#""n":1"#, r#""n":"SECRET_CHECK_N""#),
            &["flight plan 4", "steps[0].checks[0].n"][..],
            &["SECRET_CHECK_N"][..],
        ),
        (
            "plan missing goal",
            missing_goal.to_string(),
            &["flight plan 4", "steps[0].goal"][..],
            &[][..],
        ),
    ] {
        let legacy = legacy_db();
        insert_plan(&legacy, 4, "sess-4", "complete", 2, &doc);
        verify(
            name,
            copy(&target_db(), &legacy, &scratch_db(), &[]).expect_err(name),
            must,
            forbid,
        );
    }
}

#[test]
fn copies_towers_and_watch_settings_without_synthetic_identity() {
    let tmp = TempDir::new("copy-towers");
    write_tower(tmp.path(), "west", west_repo_doc("West", false));
    write_tower(tmp.path(), "east", tower_doc("east", "East"));
    let parsed = towers(tmp.path()).unwrap();

    let legacy = legacy_db();
    legacy
        .execute_batch(
            "INSERT INTO controllers (space, watch, logCursor, messageCursor) VALUES
             ('east', 0, 12, 3), ('west', NULL, 99, 4), ('gone-cursor-only', NULL, 55, 8);",
        )
        .unwrap();
    let target = target_db();
    copy(&target, &legacy, &scratch_db(), &parsed).unwrap();

    let load = |id: &str| {
        let sql = format!("SELECT {TOWER_COLS} FROM towers WHERE id = ?1");
        target.query_row(&sql, [id], row_to_tower).unwrap()
    };
    let west = load("west");
    assert_eq!(west.place_key, "repo-west");
    assert_eq!(west.place_path, "/sample/main");
    assert_eq!(west.repo_label.as_deref(), Some("West"));
    assert_eq!(west.controller_terminal_key.as_deref(), Some("seat1"));
    assert_eq!(west.created_at, 70);
    assert_eq!(west.label.as_deref(), Some("West"));
    assert_eq!(west.folder.as_deref(), Some("/sample/west"));
    assert_eq!(west.space_folder.as_deref(), Some("/sample/space-west"));
    assert_eq!(west.repo.as_ref().unwrap().key, "repo-west");
    assert_eq!(west.controller.as_ref().unwrap().tab, "tab1");

    let east = load("east");
    assert_eq!(east.place_key, "folder:/sample/east");
    assert_eq!(east.place_path, "/sample/east");
    assert_eq!(east.repo_label.as_deref(), Some("East"));
    assert_eq!(east.created_at, 0);
    assert!(east.controller.is_none());

    let east_watch = "SELECT watch_seconds FROM controller_state WHERE tower_id = 'east'";
    let west_watch = "SELECT COUNT(*) FROM controller_state WHERE tower_id = 'west'";
    assert_eq!(scalar_i64(&target, east_watch), 0);
    assert_eq!(scalar_i64(&target, west_watch), 0);
    for table in [
        "tokens",
        "events",
        "flights",
        "sessions",
        "flight_conditions",
    ] {
        let sql = format!("SELECT COUNT(*) FROM {table}");
        assert_eq!(
            scalar_i64(&target, &sql),
            0,
            "table {table} must stay empty"
        );
    }
}

#[test]
fn clamps_watches_above_max_skips_orphan_watches_and_refuses_negative_watch() {
    let tmp = TempDir::new("watch-rules");
    write_tower(tmp.path(), "east", tower_doc("east", "East"));
    write_tower(tmp.path(), "west", tower_doc("west", "West"));
    let parsed = towers(tmp.path()).unwrap();

    let legacy = legacy_db();
    legacy
        .execute_batch(
            "INSERT INTO controllers (space, watch, logCursor, messageCursor) VALUES
             ('east', 86400, NULL, NULL),
             ('west', 90000, NULL, NULL),
             ('missing', 30, 5, NULL),
             ('missing-big', 999999, NULL, NULL);",
        )
        .unwrap();
    let target = target_db();
    let summary = copy(&target, &legacy, &scratch_db(), &parsed).unwrap();
    let watches = query_json_rows(
        &target,
        "SELECT json_array(tower_id, watch_seconds) FROM controller_state ORDER BY tower_id",
    );
    assert_eq!(
        watches,
        vec![json!(["east", 86_400]), json!(["west", 86_400])]
    );
    assert_eq!(summary.imported.watches, 2);
    assert_eq!(
        summary.adjusted_watches,
        vec![AdjustedWatch {
            tower_id: "west".into(),
            from_seconds: 90_000,
            to_seconds: 86_400,
        }]
    );
    assert_eq!(
        summary.skipped_watches,
        vec![
            SkippedWatch {
                tower_id: "missing".into(),
                watch_seconds: 30,
            },
            SkippedWatch {
                tower_id: "missing-big".into(),
                watch_seconds: 999_999,
            },
        ]
    );

    let neg = legacy_db();
    neg.execute(
        "INSERT INTO controllers (space, watch) VALUES ('east', -1)",
        [],
    )
    .unwrap();
    let err = copy(&target_db(), &neg, &scratch_db(), &parsed).expect_err("negative watch");
    assert!(err.contains("outside 0..=86400"), "got '{err}'");
}

#[test]
fn copies_scratchpad_rows_orphaned_owner_and_sequence_high_water() {
    let legacy = legacy_db();
    let scratch = scratch_db();
    scratch
        .execute_batch(
            "INSERT INTO entries (id, space, text, at, standingRule, struck, reason, evidence) VALUES
             (2, 'west', 'standing note', 100, 1, NULL, NULL, 'source'),
             (7, 'gone-tower', 'old note', 200, 0, 300, 'obsolete', NULL);
             UPDATE sqlite_sequence SET seq = 9 WHERE name = 'entries';",
        )
        .unwrap();
    let target = target_db();
    copy(&target, &legacy, &scratch, &[]).unwrap();

    let rows = query_json_rows(
        &target,
        "SELECT json_array(id, tower_id, text, at, standing_rule, struck_at, reason, evidence) \
         FROM scratchpad_entries ORDER BY id",
    );
    assert_eq!(
        rows,
        vec![
            json!([2, "west", "standing note", 100, 1, null, null, "source"]),
            json!([7, "gone-tower", "old note", 200, 0, 300, "obsolete", null]),
        ]
    );
    assert_eq!(scalar_i64(&target, "SELECT COUNT(*) FROM towers"), 0);
    let next_sql = "INSERT INTO scratchpad_entries (tower_id, text, at, standing_rule) VALUES ('west', 'native', 400, 0) RETURNING id";
    assert_eq!(scalar_i64(&target, next_sql), 10);

    let empty = scratch_db();
    empty
        .execute_batch("INSERT INTO sqlite_sequence (name, seq) VALUES ('entries', 5);")
        .unwrap();
    let target2 = target_db();
    copy(&target2, &legacy, &empty, &[]).unwrap();
    assert_eq!(scalar_i64(&target2, next_sql), 6);
}

#[test]
fn refuses_invalid_scratchpad_flags_ids_and_sequences() {
    let legacy = legacy_db();
    let check = |name: &str, sql: &str, expected: &str| {
        let scratch = scratch_db();
        scratch.execute_batch(sql).unwrap();
        let err = copy(&target_db(), &legacy, &scratch, &[]).expect_err(name);
        assert!(err.contains(expected), "case '{name}': got '{err}'");
    };
    let ins = |id: i64, flag: i64| {
        format!(
            "INSERT INTO entries (id, space, text, at, standingRule) VALUES ({id}, 'west', 'x', 10, {flag});"
        )
    };
    let seq = |n: i64| format!("INSERT INTO sqlite_sequence (name, seq) VALUES ('entries', {n});");

    check("standingRule 2", &ins(1, 2), "standingRule");
    check("standingRule -1", &ins(1, -1), "standingRule");
    check("id 0", &ins(0, 0), "headroom");
    check("id at max", &ins(MAX_IMPORT_ID, 0), "headroom");
    check("seq at max", &seq(MAX_IMPORT_ID), "headroom");
    check("seq 0", &seq(0), "headroom");
}

#[test]
fn copies_terminal_plans_transforms_json_and_preserves_sequence_past_open_plans() {
    let legacy = legacy_db();
    let doc8 = sample_plan_doc(8, "sess-8", "active", 0);
    for (id, sess, state, holds) in [
        (4, "sess-4", "complete", 1),
        (6, "old-omp", "ended", 2),
        (7, "sess-7", "held", 1),
        (8, "sess-8", "active", 0),
    ] {
        insert_sample_plan(&legacy, id, sess, state, holds);
    }
    let scratch = scratch_db();
    let target = target_db();
    copy(&target, &legacy, &scratch, &[]).unwrap();

    let rows = query_json_rows(
        &target,
        "SELECT json_array(id, omp_session_id, tower_id, flight_id, terminal_key, state, holds) \
         FROM flight_plans ORDER BY id",
    );
    assert_eq!(
        rows,
        vec![
            json!([4, "sess-4", null, null, null, "complete", 1]),
            json!([6, "old-omp", null, null, null, "ended", 2]),
        ]
    );
    let doc4: String = target
        .query_row("SELECT doc FROM flight_plans WHERE id = 4", [], |r| {
            r.get(0)
        })
        .unwrap();
    let doc6: String = target
        .query_row("SELECT doc FROM flight_plans WHERE id = 6", [], |r| {
            r.get(0)
        })
        .unwrap();

    let raw4: Value = serde_json::from_str(&doc4).unwrap();
    assert_eq!(raw4["omp_session_id"], "sess-4");
    assert!(raw4.get("session").is_none());
    assert_eq!(raw4["archivalNote"], "keep-top");
    assert_eq!(raw4["steps"][0]["holds_at"], 2);
    assert!(raw4["steps"][0].get("holdsAt").is_none());
    assert!(raw4["steps"][0].get("base_commit_at_start").is_none());
    assert_eq!(raw4["steps"][0]["archivalStep"], 42);
    assert_eq!(raw4["steps"][0]["checks"][0]["commands"], json!([]));
    assert_eq!(raw4["steps"][0]["checks"][0]["archivalCheck"], true);

    let typed4: Plan = serde_json::from_str(&doc4).unwrap();
    assert_eq!(
        (typed4.id, typed4.omp_session_id.as_str(), typed4.state),
        (4, "sess-4", PlanState::Complete)
    );
    assert_eq!((typed4.holds, typed4.steps[0].holds_at), (1, 2));
    assert!(typed4.steps[0].base_commit_at_start.is_none());
    assert!(typed4.steps[0].checks[0].commands.is_empty());

    let typed6: Plan = serde_json::from_str(&doc6).unwrap();
    assert_eq!(typed6.ended.as_ref().unwrap().reason, "stopped");
    let next_sql = "INSERT INTO flight_plans (omp_session_id, state, holds, doc) VALUES ('new-sess', 'active', 0, '{}') RETURNING id";
    assert_eq!(scalar_i64(&target, next_sql), 9);

    let open_only = legacy_db();
    insert_plan(&open_only, 8, "sess-8", "active", 0, &doc8);
    let target2 = target_db();
    copy(&target2, &open_only, &scratch, &[]).unwrap();
    assert_eq!(scalar_i64(&target2, "SELECT COUNT(*) FROM flight_plans"), 0);
    assert_eq!(scalar_i64(&target2, next_sql), 9);
}

#[test]
fn recovers_plan_tower_owner_only_when_authoritative_sessions_agree() {
    let tmp = TempDir::new("plan-owners");
    write_tower(tmp.path(), "west", tower_doc("west", "West"));
    write_tower(tmp.path(), "east", tower_doc("east", "East"));
    let parsed = towers(tmp.path()).unwrap();

    let legacy = legacy_db();
    legacy
        .execute_batch(
            "INSERT INTO sessions (key, terminal, worktree, omp) VALUES
             ('west/kestrel-10@t1', 't1', '/wt/1', 'omp-single'),
             ('west/kestrel-10@t2', 't2', '/wt/2', 'omp-same-tower'),
             ('west/heron-11@t3', 't3', '/wt/3', 'omp-same-tower'),
             ('west/kestrel-10@t4', 't4', '/wt/4', 'omp-conflict-two-towers'),
             ('east/kestrel-10@t5', 't5', '/wt/5', 'omp-conflict-two-towers'),
             ('west/kestrel-10@t6', 't6', '/wt/6', 'omp-conflict-with-gone'),
             ('gone/kestrel-10@t7', 't7', '/wt/7', 'omp-conflict-with-gone'),
             ('gone/kestrel-10@t8', 't8', '/wt/8', 'omp-gone-first'),
             ('west/kestrel-10@t9', 't9', '/wt/9', 'omp-gone-first'),
             ('gone/kestrel-10@t10', 't10', '/wt/10', 'omp-gone-only'),
             ('malformed-no-slash', 't11', '/wt/11', 'omp-malformed');",
        )
        .unwrap();
    let plans = [
        (1, "omp-single", Some("west")),
        (2, "omp-same-tower", Some("west")),
        (3, "omp-conflict-two-towers", None),
        (4, "omp-conflict-with-gone", None),
        (5, "omp-gone-first", None),
        (6, "omp-gone-only", None),
        (7, "omp-malformed", None),
        (8, "omp-missing-west-in-text", None),
    ];
    for (id, sess, _) in plans {
        insert_sample_plan(&legacy, id, sess, "complete", 0);
    }

    let target = target_db();
    let summary = copy(&target, &legacy, &scratch_db(), &parsed).unwrap();
    let rows = query_json_rows(
        &target,
        "SELECT json_array(id, omp_session_id, tower_id, flight_id, terminal_key) \
         FROM flight_plans ORDER BY id",
    );
    let expected_rows: Vec<Value> = plans
        .iter()
        .map(|(id, sess, owner)| json!([id, sess, owner, null, null]))
        .collect();
    assert_eq!(rows, expected_rows);
    let expected_unowned: Vec<UnownedPlan> = plans
        .iter()
        .filter(|(_, _, owner)| owner.is_none())
        .map(|(id, sess, _)| UnownedPlan {
            id: *id,
            omp_session_id: (*sess).into(),
        })
        .collect();
    assert_eq!(summary.unowned_plans, expected_unowned);
}

#[test]
fn returns_complete_typed_import_and_loss_summary_without_leaking_values() {
    let tmp = TempDir::new("full-summary");
    let mut west = west_repo_doc("West", true);
    west["legacyExtra"] = json!("SECRET_ROOT_VALUE");
    west["repo"]["repoExtra"] = json!("SECRET_REPO_VALUE");
    west["controller"]["inboxPane"] = json!("SECRET_PANE_VALUE");
    west["flights"] = json!([{"id": "kestrel-10"}, {"id": "heron-11"}]);
    write_tower(tmp.path(), "west", west);
    write_tower(tmp.path(), "east", tower_doc("east", "East"));
    let parsed = towers(tmp.path()).unwrap();

    let legacy = legacy_db();
    legacy
        .execute_batch(
            "INSERT INTO controllers (space, watch, logCursor, messageCursor) VALUES
             ('east', 30, NULL, NULL),
             ('west', 100000, 12, 3),
             ('gone-watch', 45, 7, NULL),
             ('gone-cursor', NULL, NULL, 9);
             INSERT INTO sessions (key, terminal, worktree, omp) VALUES
             ('west/kestrel-10@t1', 't1', '/wt/1', 'sess-owned');",
        )
        .unwrap();
    for (id, sess, state, holds) in [
        (1, "sess-owned", "complete", 0),
        (2, "sess-unowned", "ended", 1),
        (3, "sess-held", "held", 2),
        (4, "sess-active", "active", 0),
    ] {
        insert_sample_plan(&legacy, id, sess, state, holds);
    }
    let scratch = scratch_db();
    scratch
        .execute_batch(
            "INSERT INTO entries (id, space, text, at, standingRule) VALUES (1, 'west', 'note', 100, 0);",
        )
        .unwrap();

    let summary = copy(&target_db(), &legacy, &scratch, &parsed).unwrap();
    assert_eq!(
        summary,
        ImportSummary {
            imported: ImportedCounts {
                towers: 2,
                watches: 2,
                scratchpad_entries: 1,
                plans: 2
            },
            skipped_plans: vec![
                SkippedPlan {
                    id: 3,
                    omp_session_id: "sess-held".into(),
                    state: PlanState::Held
                },
                SkippedPlan {
                    id: 4,
                    omp_session_id: "sess-active".into(),
                    state: PlanState::Active
                },
            ],
            towers_with_flights: vec![DroppedTowerFlights {
                tower_id: "west".into(),
                count: 2
            }],
            dropped_cursors: vec![
                DroppedCursor {
                    tower_id: "gone-cursor".into(),
                    log_cursor: None,
                    message_cursor: Some(9)
                },
                DroppedCursor {
                    tower_id: "gone-watch".into(),
                    log_cursor: Some(7),
                    message_cursor: None
                },
                DroppedCursor {
                    tower_id: "west".into(),
                    log_cursor: Some(12),
                    message_cursor: Some(3)
                },
            ],
            dropped_unknown_keys: vec![DroppedUnknownKeys {
                source: "spaces/west/store.json".into(),
                keys: vec![
                    "controller.inboxPane".into(),
                    "legacyExtra".into(),
                    "repo.repoExtra".into()
                ],
            }],
            adjusted_watches: vec![AdjustedWatch {
                tower_id: "west".into(),
                from_seconds: 100_000,
                to_seconds: 86_400
            }],
            skipped_watches: vec![SkippedWatch {
                tower_id: "gone-watch".into(),
                watch_seconds: 45
            }],
            unowned_plans: vec![UnownedPlan {
                id: 2,
                omp_session_id: "sess-unowned".into()
            }],
        }
    );
    let rendered = serde_json::to_string(&summary).unwrap();
    for secret in [
        "SECRET_ROOT_VALUE",
        "SECRET_REPO_VALUE",
        "SECRET_PANE_VALUE",
    ] {
        assert!(!rendered.contains(secret), "summary leaked {secret}");
    }
}

#[test]
fn refuses_invalid_plans_unknown_states_mismatches_and_unsafe_ids() {
    let scratch = scratch_db();
    let check = |name: &str, id: i64, state: &str, holds: i64, doc: &str, expected: &str| {
        let legacy = legacy_db();
        insert_plan(&legacy, id, &format!("sess-{id}"), state, holds, doc);
        let err = copy(&target_db(), &legacy, &scratch, &[]).expect_err(name);
        assert!(err.contains(expected), "case '{name}': got '{err}'");
    };
    let doc_err = |name: &str, doc: &str, exp: &str| check(name, 4, "complete", 2, doc, exp);
    let row_err = |name: &str, id: i64, state: &str, holds: i64, exp: &str| {
        let doc = sample_plan_doc(id, &format!("sess-{id}"), state, holds);
        check(name, id, state, holds, &doc, exp);
    };

    let d = sample_plan_doc;
    let valid = d(4, "sess-4", "complete", 2);
    let bad_kind = valid.replace(r#""kind":"build""#, r#""kind":"deploy""#);
    let dup_sess = valid.replace(
        r#""session":"sess-4""#,
        r#""session":"sess-4","omp_session_id":"sess-4""#,
    );
    let dup_holds = valid.replace(r#""holdsAt":2"#, r#""holdsAt":2,"holds_at":2"#);

    check("unknown state", 4, "cancelled", 2, &valid, "unknown state");
    doc_err(
        "holds mismatch",
        &d(4, "sess-4", "complete", 3),
        "holds mismatch",
    );
    doc_err("id mismatch", &d(5, "sess-4", "complete", 2), "id mismatch");
    doc_err(
        "session mismatch",
        &d(4, "other", "complete", 2),
        "session mismatch",
    );
    doc_err(
        "state mismatch",
        &d(4, "sess-4", "ended", 2),
        "state mismatch",
    );
    doc_err("invalid json", "{bad", "valid JSON");
    doc_err("invalid step kind", &bad_kind, "schema validation");
    doc_err("both session keys", &dup_sess, "omp_session_id");
    doc_err("both holdsAt keys", &dup_holds, "holds_at");
    row_err("negative holds", 4, "complete", -1, "negative holds");
    row_err("id 0", 0, "complete", 0, "headroom");
    row_err("terminal id max", MAX_IMPORT_ID, "complete", 0, "headroom");
    row_err("active id max", MAX_IMPORT_ID, "active", 0, "headroom");
    let legacy = legacy_db();
    let seq_sql = "INSERT INTO sqlite_sequence (name, seq) VALUES ('flight_plans', ?1)";
    legacy.execute(seq_sql, params![MAX_IMPORT_ID]).unwrap();
    let err = copy(&target_db(), &legacy, &scratch, &[]).expect_err("sequence max");
    assert!(err.contains("headroom"), "got '{err}'");
}
