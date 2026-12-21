use super::*;
use crate::scratchpad::store::MAX_IMPORT_ID;
use crate::store::{TOWER_COLS, initialize_import_schema, row_to_tower};
use serde_json::json;
use std::sync::atomic::{AtomicU64, Ordering};

mod plans;
mod towers;
mod watches_scratchpad;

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

fn copy_scan(
    tx: &Connection,
    legacy: &Connection,
    scratch: &Connection,
    scan: TowerScan,
) -> Result<ImportSummary, String> {
    let place_map = PlaceMap::for_towers(&scan.towers);
    copy(tx, legacy, scratch, scan, &place_map)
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

#[test]
fn importing_multiple_towers_for_same_place_marks_older_towers_ended() {
    let tmp = TempDir::new("shared-place");
    for (id, folder, since) in [
        ("a-new", "/sample/shared", Some(200)),
        ("z-old", "/sample/shared", Some(100)),
        ("solo", "/sample/other", Some(50)),
        ("tie-a", "/sample/tied", None),
        ("tie-z", "/sample/tied", None),
    ] {
        let mut doc = tower_doc(id, id);
        doc["folder"] = json!(folder);
        if let Some(s) = since {
            doc["controller"] = json!({"terminal": id, "tab": "tab", "since": s, "launched": s});
        }
        write_tower(tmp.path(), id, doc);
    }
    let target = target_db();
    let scan = towers(tmp.path()).unwrap();
    copy_scan(&target, &legacy_db(), &scratch_db(), scan).unwrap();

    let rows = query_json_rows(
        &target,
        "SELECT json_array(id, created_at, ended_at) FROM towers ORDER BY id",
    );
    assert_eq!(
        rows,
        [
            json!(["a-new", 200, null]),
            json!(["solo", 50, null]),
            json!(["tie-a", 0, 0]),
            json!(["tie-z", 0, null]),
            json!(["z-old", 100, 100]),
        ]
    );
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

fn verify_decode_error(name: &str, err: String, must: &[&str], forbid: &[&str]) {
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
}
