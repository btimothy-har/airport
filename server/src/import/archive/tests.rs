use super::*;
use crate::scratchpad::store::MAX_IMPORT_ID;
use crate::store::{TOWER_COLS, initialize_import_schema, row_to_tower};
use serde_json::json;
use std::os::unix::fs::symlink;
use std::sync::atomic::{AtomicU64, Ordering};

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

    for (name, space, watch, expected) in [
        ("negative watch", "east", -1, "outside 0..=86400"),
        ("above max watch", "east", 86_401, "outside 0..=86400"),
        ("orphan explicit watch", "missing", 30, "unknown tower"),
    ] {
        let legacy = legacy_db();
        legacy
            .execute(
                "INSERT INTO controllers (space, watch) VALUES (?1, ?2)",
                params![space, watch],
            )
            .unwrap();
        let err = copy(&target_db(), &legacy, &scratch_db(), &parsed).expect_err(name);
        assert!(err.contains(expected), "case '{name}': got '{err}'");
    }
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
