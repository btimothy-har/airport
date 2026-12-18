use crate::agents::flights::PlaceRef;
use crate::agents::towers::ControllerRecord;
use crate::plans::contract::{Plan, PlanState};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

const MAX_WATCH_SECONDS: i64 = 86_400;

#[derive(Debug, Deserialize)]
pub(super) struct LegacyTower {
    #[serde(rename = "space")]
    id: String,
    label: String,
    folder: String,
    #[serde(default, rename = "spaceFolder")]
    space_folder: Option<String>,
    #[serde(default)]
    repo: Option<PlaceRef>,
    #[serde(default)]
    controller: Option<ControllerRecord>,
    #[serde(rename = "flights")]
    _flights: Vec<Value>,
}

pub(super) fn towers(root: &Path) -> Result<Vec<LegacyTower>, String> {
    let mut dirs = Vec::new();
    visit_no_symlinks(root, Some(&mut dirs))?;
    dirs.sort();

    let mut parsed = Vec::new();
    for dir_path in dirs {
        let store_path = dir_path.join("store.json");
        match fs::symlink_metadata(&store_path) {
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("I/O failure inspecting tower store.json: {e}")),
            Ok(_) => {}
        }
        super::files::regular_file(&store_path)?;
        let dir_name = dir_path
            .file_name()
            .and_then(|n| n.to_str())
            .ok_or("invalid legacy record: non-UTF-8 tower directory name in spaces")?;
        let raw_json = fs::read_to_string(&store_path)
            .map_err(|e| format!("I/O failure reading spaces/{dir_name}/store.json: {e}"))?;
        parsed.push(parse_tower(dir_name, &raw_json)?);
    }
    Ok(parsed)
}

fn visit_no_symlinks(dir: &Path, mut collect: Option<&mut Vec<PathBuf>>) -> Result<(), String> {
    for entry in fs::read_dir(dir).map_err(|e| format!("I/O failure reading spaces: {e}"))? {
        let path = entry
            .map_err(|e| format!("I/O failure reading spaces: {e}"))?
            .path();
        let ft = fs::symlink_metadata(&path)
            .map_err(|e| format!("I/O failure inspecting spaces: {e}"))?
            .file_type();
        if ft.is_symlink() {
            return Err("unsafe copy: symlink under spaces".to_owned());
        }
        if ft.is_dir() {
            visit_no_symlinks(&path, None)?;
            if let Some(dirs) = collect.as_deref_mut() {
                dirs.push(path);
            }
        }
    }
    Ok(())
}

fn parse_tower(dir_name: &str, raw_json: &str) -> Result<LegacyTower, String> {
    let logical = format!("spaces/{dir_name}/store.json");
    let invalid = |msg: &str| format!("invalid legacy record: {logical} {msg}");
    let value: Value = serde_json::from_str(raw_json).map_err(|_| invalid("is not valid JSON"))?;
    let obj = value
        .as_object()
        .ok_or_else(|| invalid("must be a JSON object"))?;
    if obj.get("version").and_then(Value::as_i64) != Some(2) {
        let observed = match obj.get("version") {
            None => "missing".to_owned(),
            Some(Value::Number(n)) => n.to_string(),
            Some(Value::Null) => "null".to_owned(),
            Some(Value::Bool(_)) => "boolean".to_owned(),
            Some(Value::String(_)) => "string".to_owned(),
            Some(Value::Array(_)) => "array".to_owned(),
            Some(Value::Object(_)) => "object".to_owned(),
        };
        return Err(format!(
            "unsupported source version: {logical} has version {observed}, expected 2"
        ));
    }

    let tower: LegacyTower =
        serde_json::from_value(value).map_err(|_| invalid("has invalid fields"))?;
    if is_blank(&tower.id) || tower.id != dir_name {
        return Err(invalid("space does not match directory"));
    }
    if is_blank(&tower.label) || is_blank(&tower.folder) {
        return Err(invalid("has blank label or folder"));
    }
    if tower.space_folder.as_deref().is_some_and(is_blank) {
        return Err(invalid("has blank spaceFolder"));
    }
    if let Some(repo) = &tower.repo {
        if repo.folder == Some(true) {
            return Err(invalid("tower repo cannot be a folder place"));
        }
        if is_blank(&repo.key) || is_blank(&repo.label) || is_blank(&repo.main) {
            return Err(invalid("has blank repo fields"));
        }
    }
    if let Some(ctrl) = &tower.controller {
        if is_blank(&ctrl.terminal) || is_blank(&ctrl.tab) {
            return Err(invalid("has blank controller fields"));
        }
        if ctrl.since < 0 || ctrl.launched < 0 {
            return Err(invalid("has negative controller timestamp"));
        }
    }
    Ok(tower)
}

pub(super) fn copy(
    tx: &Connection,
    legacy: &Connection,
    scratch: &Connection,
    towers: &[LegacyTower],
) -> Result<(), String> {
    copy_towers_and_watch(tx, legacy, towers)?;
    copy_scratchpad(tx, scratch)?;
    copy_plans(tx, legacy)
}

fn copy_towers_and_watch(
    tx: &Connection,
    legacy: &Connection,
    towers: &[LegacyTower],
) -> Result<(), String> {
    let mut insert_tower = tx
        .prepare(
            "INSERT INTO towers (id, place_key, place_path, repo_label, controller_terminal_key, \
             taken_from, reports_enabled, created_at, label, folder, space_folder, repo_json, \
             controller_json) VALUES (?1, ?2, ?3, ?4, ?5, NULL, 0, ?6, ?7, ?8, ?9, ?10, ?11)",
        )
        .map_err(sql_err("preparing tower insert"))?;
    let mut tower_ids = HashSet::with_capacity(towers.len());
    for t in towers {
        let (place_key, place_path, repo_label) = match &t.repo {
            Some(r) => (r.key.clone(), r.main.as_str(), r.label.as_str()),
            None => (
                format!("folder:{}", t.folder),
                t.folder.as_str(),
                t.label.as_str(),
            ),
        };
        let ctrl_term = t.controller.as_ref().map(|c| c.terminal.as_str());
        // Legacy towers store no creation time; use controller `since` when present, else 0.
        let created_at = t.controller.as_ref().map_or(0, |c| c.since);
        let repo_json = opt_json(&t.repo, &t.id)?;
        let ctrl_json = opt_json(&t.controller, &t.id)?;
        insert_tower
            .execute(params![
                t.id,
                place_key,
                place_path,
                repo_label,
                ctrl_term,
                created_at,
                t.label,
                t.folder,
                t.space_folder,
                repo_json,
                ctrl_json,
            ])
            .map_err(|e| format!("SQL failure inserting tower {}: {e}", t.id))?;
        tower_ids.insert(t.id.as_str());
    }

    let mut select_watch = legacy
        .prepare("SELECT space, watch FROM controllers WHERE watch IS NOT NULL ORDER BY space")
        .map_err(sql_err("reading controllers"))?;
    let mut rows = select_watch
        .query([])
        .map_err(sql_err("querying controllers"))?;
    while let Some(r) = rows.next().map_err(sql_err("reading controllers"))? {
        let decode = |e| format!("invalid legacy record: controllers watch row: {e}");
        let (space, watch): (String, i64) = (r.get(0).map_err(decode)?, r.get(1).map_err(decode)?);
        if !(0..=MAX_WATCH_SECONDS).contains(&watch) {
            return Err(format!(
                "invalid legacy record: controllers watch {watch} outside 0..={MAX_WATCH_SECONDS}"
            ));
        }
        if !tower_ids.contains(space.as_str()) {
            return Err("invalid legacy record: controllers watch references unknown tower".into());
        }
        tx.execute(
            "INSERT INTO controller_state (tower_id, watch_seconds, log_cursor) VALUES (?1, ?2, NULL)",
            params![space, watch],
        )
        .map_err(sql_err("inserting watch setting"))?;
    }
    Ok(())
}

fn copy_scratchpad(tx: &Connection, scratch: &Connection) -> Result<(), String> {
    let mut select = scratch
        .prepare("SELECT id, space, text, at, standingRule, struck, reason, evidence FROM entries ORDER BY id")
        .map_err(sql_err("reading scratchpad entries"))?;
    let mut insert = tx
        .prepare(
            "INSERT INTO scratchpad_entries (id, tower_id, text, at, standing_rule, struck_at, \
             reason, evidence) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        )
        .map_err(sql_err("preparing scratchpad insert"))?;
    let mut rows = select
        .query([])
        .map_err(sql_err("querying scratchpad entries"))?;
    let mut max_id = None;
    while let Some(r) = rows.next().map_err(sql_err("reading scratchpad entries"))? {
        let decode = |e| format!("invalid legacy record: scratchpad entry row: {e}");
        let id: i64 = r.get(0).map_err(decode)?;
        let space: String = r.get(1).map_err(decode)?;
        let standing_rule: i64 = r.get(4).map_err(decode)?;
        super::safe_id(id, "scratchpad entry")?;
        let invalid = |msg: &str| format!("invalid legacy record: scratchpad entry {id} {msg}");
        if is_blank(&space) {
            return Err(invalid("has empty owner"));
        }
        if standing_rule != 0 && standing_rule != 1 {
            return Err(invalid("standingRule must be 0 or 1"));
        }
        insert
            .execute(params![
                id,
                space,
                r.get::<_, String>(2).map_err(decode)?,
                r.get::<_, i64>(3).map_err(decode)?,
                standing_rule,
                r.get::<_, Option<i64>>(5).map_err(decode)?,
                r.get::<_, Option<String>>(6).map_err(decode)?,
                r.get::<_, Option<String>>(7).map_err(decode)?,
            ])
            .map_err(|e| format!("SQL failure inserting scratchpad entry {id}: {e}"))?;
        max_id = max_id.max(Some(id));
    }
    sync_sequence(
        tx,
        scratch,
        ("entries", "scratchpad_entries"),
        "scratchpad",
        max_id,
    )
}

fn copy_plans(tx: &Connection, legacy: &Connection) -> Result<(), String> {
    let mut select = legacy
        .prepare("SELECT id, session, state, holds, doc FROM flight_plans ORDER BY id")
        .map_err(sql_err("reading flight_plans"))?;
    let mut insert = tx
        .prepare(
            "INSERT INTO flight_plans (id, omp_session_id, tower_id, flight_id, terminal_key, \
             state, holds, doc) VALUES (?1, ?2, NULL, NULL, NULL, ?3, ?4, ?5)",
        )
        .map_err(sql_err("preparing flight_plans insert"))?;
    let mut rows = select.query([]).map_err(sql_err("querying flight_plans"))?;
    let mut max_id = None;
    while let Some(r) = rows.next().map_err(sql_err("reading flight_plans"))? {
        let decode = |e| format!("invalid legacy record: flight plan row: {e}");
        let id: i64 = r.get(0).map_err(decode)?;
        let session: String = r.get(1).map_err(decode)?;
        let state: String = r.get(2).map_err(decode)?;
        let holds: i64 = r.get(3).map_err(decode)?;
        let raw_doc: String = r.get(4).map_err(decode)?;
        super::safe_id(id, "flight plan")?;
        max_id = max_id.max(Some(id));
        let invalid = |msg: &str| format!("invalid legacy record: flight plan {id} {msg}");
        let expected_state = match state.as_str() {
            "active" | "held" => continue,
            "complete" => PlanState::Complete,
            "ended" => PlanState::Ended,
            _ => return Err(invalid("has unknown state")),
        };
        if is_blank(&session) {
            return Err(invalid("has empty session"));
        }
        if holds < 0 {
            return Err(invalid("has negative holds"));
        }
        let doc_json = transform_plan_doc(id, &session, expected_state, holds, &raw_doc)?;
        insert
            .execute(params![id, session, state, holds, doc_json])
            .map_err(|e| format!("SQL failure inserting flight plan {id}: {e}"))?;
    }
    sync_sequence(
        tx,
        legacy,
        ("flight_plans", "flight_plans"),
        "flight plan",
        max_id,
    )
}

fn transform_plan_doc(
    id: i64,
    session: &str,
    expected_state: PlanState,
    holds: i64,
    raw_doc: &str,
) -> Result<String, String> {
    let invalid = |msg: &str| format!("invalid legacy record: flight plan {id} {msg}");
    let mut value: Value =
        serde_json::from_str(raw_doc).map_err(|_| invalid("document is not valid JSON"))?;
    let root = value
        .as_object_mut()
        .ok_or_else(|| invalid("document must be an object"))?;

    if root.contains_key("omp_session_id") {
        return Err(invalid("document already has omp_session_id"));
    }
    let doc_session = root
        .remove("session")
        .ok_or_else(|| invalid("document is missing session"))?;
    root.insert("omp_session_id".to_owned(), doc_session);

    if let Some(steps) = root.get_mut("steps").and_then(Value::as_array_mut) {
        for step in steps.iter_mut().filter_map(Value::as_object_mut) {
            if step.contains_key("holds_at") {
                return Err(invalid("step already has holds_at"));
            }
            if let Some(holds_at) = step.remove("holdsAt") {
                step.insert("holds_at".to_owned(), holds_at);
            }
            if let Some(checks) = step.get_mut("checks").and_then(Value::as_array_mut) {
                for check in checks.iter_mut().filter_map(Value::as_object_mut) {
                    check
                        .entry("commands")
                        .or_insert_with(|| Value::Array(Vec::new()));
                }
            }
        }
    }

    // Store the transformed Value so archival keys survive, while validating against typed `Plan`.
    let doc_json = serde_json::to_string(&value)
        .map_err(|e| format!("serialize transformed flight plan {id}: {e}"))?;
    let parsed: Plan = serde_json::from_str(&doc_json)
        .map_err(|_| invalid("document failed schema validation"))?;

    for (matches, field) in [
        (parsed.id == id, "id"),
        (parsed.omp_session_id == session, "session"),
        (parsed.state == expected_state, "state"),
        (parsed.holds == holds, "holds"),
    ] {
        if !matches {
            return Err(invalid(&format!("document {field} mismatch")));
        }
    }
    Ok(doc_json)
}

fn sync_sequence(
    tx: &Connection,
    source: &Connection,
    (source_table, target_table): (&str, &str),
    kind: &str,
    max_id: Option<i64>,
) -> Result<(), String> {
    let has_seq: bool = source
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence')",
            [],
            |r| r.get(0),
        )
        .map_err(sql_err("inspecting sqlite_sequence"))?;
    let legacy_seq = if has_seq {
        source
            .query_row(
                "SELECT seq FROM sqlite_sequence WHERE name = ?1",
                [source_table],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map_err(|e| {
                format!("invalid legacy record: sqlite_sequence for {source_table}: {e}")
            })?
    } else {
        None
    };
    if let Some(seq) = legacy_seq {
        super::safe_id(seq, &format!("{kind} sequence"))?;
    }
    let Some(high_water) = max_id.max(legacy_seq) else {
        return Ok(());
    };
    // sqlite_sequence has no unique constraint on name, so update before inserting.
    let updated = tx
        .execute(
            "UPDATE sqlite_sequence SET seq = MAX(seq, ?2) WHERE name = ?1",
            params![target_table, high_water],
        )
        .map_err(|e| format!("SQL failure updating sequence for {target_table}: {e}"))?;
    if updated == 0 {
        tx.execute(
            "INSERT INTO sqlite_sequence (name, seq) VALUES (?1, ?2)",
            params![target_table, high_water],
        )
        .map_err(|e| format!("SQL failure inserting sequence for {target_table}: {e}"))?;
    }
    Ok(())
}

fn is_blank(s: &str) -> bool {
    s.trim().is_empty()
}

fn opt_json<T: Serialize>(value: &Option<T>, tower_id: &str) -> Result<Option<String>, String> {
    value
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(|e| format!("serialize tower {tower_id}: {e}"))
}

fn sql_err(ctx: &str) -> impl FnOnce(rusqlite::Error) -> String + '_ {
    move |e| format!("SQL failure {ctx}: {e}")
}

#[cfg(test)]
mod tests;
