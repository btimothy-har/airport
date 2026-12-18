use crate::agents::flights::PlaceRef;
use crate::agents::towers::ControllerRecord;
use crate::identifiers::validate_tower_identifier;
use crate::plans::contract::{Plan, PlanState};
use rusqlite::{Connection, OptionalExtension, params};
use serde::de::{self, DeserializeOwned, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};

const MAX_WATCH_SECONDS: i64 = 86_400;
const MAX_TOWER_ID_LEN: usize = 80;
const TOWER_ROOT_KEYS: &[&str] = &[
    "version",
    "space",
    "label",
    "folder",
    "spaceFolder",
    "repo",
    "controller",
    "flights",
];
const REPO_KEYS: &[&str] = &["key", "label", "main", "folder"];
const CONTROLLER_KEYS: &[&str] = &["terminal", "tab", "since", "launched"];

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub(super) struct ImportedCounts {
    pub towers: usize,
    pub watches: usize,
    pub scratchpad_entries: usize,
    pub plans: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(super) struct SkippedPlan {
    pub id: i64,
    pub omp_session_id: String,
    pub state: PlanState,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(super) struct DroppedTowerFlights {
    pub tower_id: String,
    pub count: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(super) struct DroppedCursor {
    pub tower_id: String,
    pub log_cursor: Option<i64>,
    pub message_cursor: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(super) struct DroppedUnknownKeys {
    pub source: String,
    pub keys: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(super) struct AdjustedWatch {
    pub tower_id: String,
    pub from_seconds: i64,
    pub to_seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(super) struct SkippedWatch {
    pub tower_id: String,
    pub watch_seconds: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(super) struct UnownedPlan {
    pub id: i64,
    pub omp_session_id: String,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
pub(super) struct ImportSummary {
    pub imported: ImportedCounts,
    pub skipped_plans: Vec<SkippedPlan>,
    pub towers_with_flights: Vec<DroppedTowerFlights>,
    pub dropped_cursors: Vec<DroppedCursor>,
    pub dropped_unknown_keys: Vec<DroppedUnknownKeys>,
    pub adjusted_watches: Vec<AdjustedWatch>,
    pub skipped_watches: Vec<SkippedWatch>,
    pub unowned_plans: Vec<UnownedPlan>,
}

#[derive(Debug, Deserialize)]
struct ParsedTower {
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
    flights: Vec<Value>,
}

#[derive(Debug)]
pub(super) struct LegacyTower {
    id: String,
    label: String,
    folder: String,
    space_folder: Option<String>,
    repo: Option<PlaceRef>,
    controller: Option<ControllerRecord>,
    reports_enabled: bool,
    dropped_flights: usize,
    dropped_unknown_keys: Vec<String>,
}

pub(super) fn towers(copy_root: &Path) -> Result<Vec<LegacyTower>, String> {
    let spaces = copy_root.join("spaces");
    let spaces_ft = fs::symlink_metadata(&spaces)
        .map_err(|e| format!("unprepared copy: spaces: {e}"))?
        .file_type();
    if spaces_ft.is_symlink() {
        return Err("unsafe copy: symlink under spaces".to_owned());
    }
    if !spaces_ft.is_dir() {
        return Err("unsafe copy: spaces must be a non-symlink directory".to_owned());
    }

    let root_on = marker_exists(copy_root, "reports", "reports")?;
    let root_off = marker_exists(copy_root, "no-reports", "no-reports")?;

    let mut dirs = Vec::new();
    visit_no_symlinks(&spaces, Some(&mut dirs))?;
    dirs.sort();

    let mut parsed = Vec::new();
    for dir_path in dirs {
        let dir_name = dir_path
            .file_name()
            .and_then(|n| n.to_str())
            .expect("visit_no_symlinks only collects valid ASCII tower dirs");
        let store_path = dir_path.join("store.json");
        match fs::symlink_metadata(&store_path) {
            Err(e) if e.kind() == ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("I/O failure inspecting tower store.json: {e}")),
            Ok(_) => {}
        }
        super::files::regular_file(&store_path)?;
        let tower_on = marker_exists(&dir_path, "reports", &format!("spaces/{dir_name}/reports"))?;
        let tower_off = marker_exists(
            &dir_path,
            "no-reports",
            &format!("spaces/{dir_name}/no-reports"),
        )?;
        // Legacy precedence (`omp-session/shared/session.ts::reportsOff`):
        // off unless `reports` exists in root or tower, and always off if `no-reports` exists in either.
        let reports_enabled = (root_on || tower_on) && !(root_off || tower_off);
        let raw_json = fs::read_to_string(&store_path)
            .map_err(|e| format!("I/O failure reading spaces/{dir_name}/store.json: {e}"))?;
        parsed.push(parse_tower(dir_name, &raw_json, reports_enabled)?);
    }
    Ok(parsed)
}

/// Legacy workspace directory rule (`core/store/store.ts::SPACE_ID`): `/^[A-Za-z0-9_-]{1,80}$/`.
/// Backup and non-tower directories (e.g. `west.bak`, `.backup`, `not.an.id`) fail this rule and are ignored.
fn is_valid_tower_dir(name: &str) -> bool {
    (1..=MAX_TOWER_ID_LEN).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn marker_exists(dir: &Path, name: &str, logical: &str) -> Result<bool, String> {
    let path = dir.join(name);
    match fs::symlink_metadata(&path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("I/O failure inspecting {logical}: {e}")),
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(format!("unsafe copy: symlink at {logical}"));
            }
            super::files::regular_file(&path)?;
            Ok(true)
        }
    }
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
            if let Some(dirs) = collect.as_deref_mut() {
                if !path
                    .file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(is_valid_tower_dir)
                {
                    continue;
                }
                visit_no_symlinks(&path, None)?;
                dirs.push(path);
            } else {
                visit_no_symlinks(&path, None)?;
            }
        }
    }
    Ok(())
}

fn parse_tower(
    dir_name: &str,
    raw_json: &str,
    reports_enabled: bool,
) -> Result<LegacyTower, String> {
    let logical = format!("spaces/{dir_name}/store.json");
    let invalid = |msg: &str| format!("invalid legacy record: {logical} {msg}");
    let value: Value = serde_json::from_str(raw_json).map_err(|e| {
        invalid(&format!(
            "is not valid JSON at line {}, column {}",
            e.line(),
            e.column()
        ))
    })?;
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

    let parsed: ParsedTower = deserialize_value(&value)
        .map_err(|err| invalid(&decode_failure_msg("has invalid fields", err)))?;
    validate_tower_identifier("space", &parsed.id)
        .map_err(|_| "invalid legacy record: tower store.json has invalid space".to_owned())?;
    if is_blank(&parsed.id) || parsed.id != dir_name {
        return Err(invalid("space does not match directory"));
    }
    if is_blank(&parsed.label) || is_blank(&parsed.folder) {
        return Err(invalid("has blank label or folder"));
    }
    if parsed.space_folder.as_deref().is_some_and(is_blank) {
        return Err(invalid("has blank spaceFolder"));
    }
    if let Some(repo) = &parsed.repo {
        if repo.folder == Some(true) {
            return Err(invalid("tower repo cannot be a folder place"));
        }
        if is_blank(&repo.key) || is_blank(&repo.label) || is_blank(&repo.main) {
            return Err(invalid("has blank repo fields"));
        }
    }
    if let Some(ctrl) = &parsed.controller {
        if is_blank(&ctrl.terminal) || is_blank(&ctrl.tab) {
            return Err(invalid("has blank controller fields"));
        }
        if ctrl.since < 0 || ctrl.launched < 0 {
            return Err(invalid("has negative controller timestamp"));
        }
    }
    Ok(LegacyTower {
        id: parsed.id,
        label: parsed.label,
        folder: parsed.folder,
        space_folder: parsed.space_folder,
        repo: parsed.repo,
        controller: parsed.controller,
        reports_enabled,
        dropped_flights: parsed.flights.len(),
        dropped_unknown_keys: collect_tower_unknown_keys(obj),
    })
}

fn collect_tower_unknown_keys(obj: &serde_json::Map<String, Value>) -> Vec<String> {
    let mut unknown = Vec::new();
    for key in obj.keys() {
        if !TOWER_ROOT_KEYS.contains(&key.as_str()) {
            unknown.push(key.clone());
        }
    }
    for (section, allowed) in [("repo", REPO_KEYS), ("controller", CONTROLLER_KEYS)] {
        if let Some(sub) = obj.get(section).and_then(Value::as_object) {
            for key in sub.keys() {
                if !allowed.contains(&key.as_str()) {
                    unknown.push(format!("{section}.{key}"));
                }
            }
        }
    }
    unknown.sort();
    unknown
}

pub(super) fn copy(
    tx: &Connection,
    legacy: &Connection,
    scratch: &Connection,
    towers: &[LegacyTower],
) -> Result<ImportSummary, String> {
    let mut summary = ImportSummary::default();
    let tower_ids = copy_towers_and_watch(tx, legacy, towers, &mut summary)?;
    copy_scratchpad(tx, scratch, &mut summary)?;
    copy_plans(tx, legacy, &tower_ids, &mut summary)?;
    Ok(summary)
}

fn copy_towers_and_watch<'a>(
    tx: &Connection,
    legacy: &Connection,
    towers: &'a [LegacyTower],
    summary: &mut ImportSummary,
) -> Result<HashSet<&'a str>, String> {
    let mut insert_tower = tx
        .prepare(
            "INSERT INTO towers (id, place_key, place_path, repo_label, controller_terminal_key, \
             taken_from, reports_enabled, created_at, label, folder, space_folder, repo_json, \
             controller_json) VALUES (?1, ?2, ?3, ?4, ?5, NULL, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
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
                i64::from(t.reports_enabled),
                created_at,
                t.label,
                t.folder,
                t.space_folder,
                repo_json,
                ctrl_json,
            ])
            .map_err(|e| format!("SQL failure inserting tower {}: {e}", t.id))?;
        summary.imported.towers += 1;
        if t.dropped_flights > 0 {
            summary.towers_with_flights.push(DroppedTowerFlights {
                tower_id: t.id.clone(),
                count: t.dropped_flights,
            });
        }
        if !t.dropped_unknown_keys.is_empty() {
            summary.dropped_unknown_keys.push(DroppedUnknownKeys {
                source: format!("spaces/{}/store.json", t.id),
                keys: t.dropped_unknown_keys.clone(),
            });
        }
        tower_ids.insert(t.id.as_str());
    }

    let mut select_controllers = legacy
        .prepare("SELECT space, watch, logCursor, messageCursor FROM controllers ORDER BY space")
        .map_err(sql_err("reading controllers"))?;
    let mut rows = select_controllers
        .query([])
        .map_err(sql_err("querying controllers"))?;
    while let Some(r) = rows.next().map_err(sql_err("reading controllers"))? {
        let decode = |e| format!("invalid legacy record: controllers row: {e}");
        let space: String = r.get(0).map_err(decode)?;
        let watch: Option<i64> = r.get(1).map_err(decode)?;
        let log_cursor: Option<i64> = r.get(2).map_err(decode)?;
        let message_cursor: Option<i64> = r.get(3).map_err(decode)?;
        if log_cursor.is_some() || message_cursor.is_some() {
            summary.dropped_cursors.push(DroppedCursor {
                tower_id: space.clone(),
                log_cursor,
                message_cursor,
            });
        }
        let Some(watch) = watch else {
            continue;
        };
        if watch < 0 {
            return Err(format!(
                "invalid legacy record: controllers watch {watch} outside 0..={MAX_WATCH_SECONDS}"
            ));
        }
        if !tower_ids.contains(space.as_str()) {
            summary.skipped_watches.push(SkippedWatch {
                tower_id: space,
                watch_seconds: watch,
            });
            continue;
        }
        let effective = if watch > MAX_WATCH_SECONDS {
            summary.adjusted_watches.push(AdjustedWatch {
                tower_id: space.clone(),
                from_seconds: watch,
                to_seconds: MAX_WATCH_SECONDS,
            });
            MAX_WATCH_SECONDS
        } else {
            watch
        };
        tx.execute(
            "INSERT INTO controller_state (tower_id, watch_seconds, log_cursor) VALUES (?1, ?2, NULL)",
            params![space, effective],
        )
        .map_err(sql_err("inserting watch setting"))?;
        summary.imported.watches += 1;
    }
    Ok(tower_ids)
}

fn copy_scratchpad(
    tx: &Connection,
    scratch: &Connection,
    summary: &mut ImportSummary,
) -> Result<(), String> {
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
        let standing_rule: i64 = r.get(4).map_err(decode)?;
        super::safe_id(id, "scratchpad entry")?;
        let invalid = |msg: &str| format!("invalid legacy record: scratchpad entry {id} {msg}");
        let space: String = r.get(1).map_err(|_| invalid("has invalid space owner"))?;
        if is_blank(&space) {
            return Err(invalid("has empty owner"));
        }
        validate_tower_identifier("space owner", &space)
            .map_err(|_| invalid("has invalid space owner"))?;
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
        summary.imported.scratchpad_entries += 1;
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

enum SessionOwner {
    Known(String),
    Ambiguous,
}

/// Authoritative mapping from legacy `sessions.omp` (`core/store/tickets/session-rows.ts::identify`)
/// to an imported tower id. Maps only when every matching `sessions` row identifies the same
/// imported tower; conflicting or non-imported rows stay unowned.
fn session_owners(
    legacy: &Connection,
    tower_ids: &HashSet<&str>,
) -> Result<HashMap<String, SessionOwner>, String> {
    let mut select = legacy
        .prepare("SELECT key, omp FROM sessions WHERE omp IS NOT NULL")
        .map_err(sql_err("reading sessions"))?;
    let mut rows = select.query([]).map_err(sql_err("querying sessions"))?;
    let mut owners: HashMap<String, SessionOwner> = HashMap::new();
    while let Some(r) = rows.next().map_err(sql_err("reading sessions"))? {
        let decode = |e| format!("invalid legacy record: session row: {e}");
        let key: String = r.get(0).map_err(decode)?;
        let omp: String = r.get(1).map_err(decode)?;
        if is_blank(&omp) {
            continue;
        }
        let candidate = key
            .split_once('/')
            .filter(|(space, rest)| {
                !space.is_empty() && !rest.is_empty() && tower_ids.contains(*space)
            })
            .map(|(space, _)| space);
        match (owners.get_mut(&omp), candidate) {
            (None, Some(space)) => {
                owners.insert(omp, SessionOwner::Known(space.to_owned()));
            }
            (None, None) => {
                owners.insert(omp, SessionOwner::Ambiguous);
            }
            (Some(SessionOwner::Known(existing)), Some(space)) if existing == space => {}
            (Some(entry), _) => {
                *entry = SessionOwner::Ambiguous;
            }
        }
    }
    Ok(owners)
}

fn copy_plans(
    tx: &Connection,
    legacy: &Connection,
    tower_ids: &HashSet<&str>,
    summary: &mut ImportSummary,
) -> Result<(), String> {
    let owners = session_owners(legacy, tower_ids)?;
    let mut select = legacy
        .prepare("SELECT id, session, state, holds, doc FROM flight_plans ORDER BY id")
        .map_err(sql_err("reading flight_plans"))?;
    let mut insert = tx
        .prepare(
            "INSERT INTO flight_plans (id, omp_session_id, tower_id, flight_id, terminal_key, \
             state, holds, doc) VALUES (?1, ?2, ?3, NULL, NULL, ?4, ?5, ?6)",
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
            "active" => {
                summary.skipped_plans.push(SkippedPlan {
                    id,
                    omp_session_id: session,
                    state: PlanState::Active,
                });
                continue;
            }
            "held" => {
                summary.skipped_plans.push(SkippedPlan {
                    id,
                    omp_session_id: session,
                    state: PlanState::Held,
                });
                continue;
            }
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
        let tower_id = match owners.get(session.as_str()) {
            Some(SessionOwner::Known(tower)) => Some(tower.as_str()),
            _ => None,
        };
        insert
            .execute(params![id, session, tower_id, state, holds, doc_json])
            .map_err(|e| format!("SQL failure inserting flight plan {id}: {e}"))?;
        summary.imported.plans += 1;
        if tower_id.is_none() {
            summary.unowned_plans.push(UnownedPlan {
                id,
                omp_session_id: session,
            });
        }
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
    let mut value: Value = serde_json::from_str(raw_doc).map_err(|e| {
        invalid(&format!(
            "document is not valid JSON at line {}, column {}",
            e.line(),
            e.column()
        ))
    })?;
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
        for (idx, step) in steps.iter_mut().enumerate() {
            let Some(step) = step.as_object_mut() else {
                continue;
            };
            if step.contains_key("holds_at") {
                return Err(invalid(&format!("step {idx} already has holds_at")));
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
    let parsed: Plan = deserialize_value(&value).map_err(|err| {
        invalid(&decode_failure_msg(
            "document failed schema validation",
            err,
        ))
    })?;
    let doc_json = serde_json::to_string(&value)
        .map_err(|e| format!("serialize transformed flight plan {id}: {e}"))?;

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

#[derive(Debug)]
enum DecodeFailure {
    Missing(String),
    Invalid(String),
}

fn decode_failure_msg(prefix: &str, err: DecodeFailure) -> String {
    match err {
        DecodeFailure::Missing(field) => format!("{prefix}: missing '{field}'"),
        DecodeFailure::Invalid(field) if field.is_empty() => prefix.to_owned(),
        DecodeFailure::Invalid(field) => format!("{prefix} at '{field}'"),
    }
}

#[derive(Debug)]
enum DecodeError {
    MissingField(&'static str),
    Invalid,
    At(DecodeFailure),
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("decode failed")
    }
}
impl std::error::Error for DecodeError {}
impl de::Error for DecodeError {
    fn custom<T: fmt::Display>(_msg: T) -> Self {
        Self::Invalid
    }
    fn missing_field(field: &'static str) -> Self {
        Self::MissingField(field)
    }
}

fn deserialize_value<T: DeserializeOwned>(value: &Value) -> Result<T, DecodeFailure> {
    T::deserialize(PathValue {
        value,
        path: String::new(),
    })
    .map_err(|e| match e {
        DecodeError::At(failure) => failure,
        DecodeError::MissingField(field) => DecodeFailure::Missing(field.to_owned()),
        DecodeError::Invalid => DecodeFailure::Invalid(String::new()),
    })
}

fn push_field(base: &str, field: &str) -> String {
    if base.is_empty() {
        field.to_owned()
    } else {
        format!("{base}.{field}")
    }
}

struct PathValue<'a> {
    value: &'a Value,
    path: String,
}

impl PathValue<'_> {
    fn invalid(self) -> DecodeError {
        DecodeError::At(DecodeFailure::Invalid(self.path))
    }

    fn tag(self, err: DecodeError) -> DecodeError {
        match err {
            DecodeError::MissingField(f) => {
                DecodeError::At(DecodeFailure::Missing(push_field(&self.path, f)))
            }
            DecodeError::Invalid => DecodeError::At(DecodeFailure::Invalid(self.path)),
            already @ DecodeError::At(_) => already,
        }
    }
}

impl<'de> de::Deserializer<'de> for PathValue<'de> {
    type Error = DecodeError;

    fn deserialize_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
        match self.value {
            Value::Null => visitor.visit_unit().map_err(|e| self.tag(e)),
            Value::Bool(b) => visitor.visit_bool(*b).map_err(|e| self.tag(e)),
            Value::Number(n) => if let Some(i) = n.as_i64() {
                visitor.visit_i64(i)
            } else if let Some(u) = n.as_u64() {
                visitor.visit_u64(u)
            } else if let Some(f) = n.as_f64() {
                visitor.visit_f64(f)
            } else {
                return Err(self.invalid());
            }
            .map_err(|e| self.tag(e)),
            Value::String(s) => visitor.visit_str(s).map_err(|e| self.tag(e)),
            Value::Array(_) => self.deserialize_seq(visitor),
            Value::Object(_) => self.deserialize_map(visitor),
        }
    }

    fn deserialize_option<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
        if self.value.is_null() {
            visitor.visit_none().map_err(|e| self.tag(e))
        } else {
            visitor.visit_some(self)
        }
    }

    fn deserialize_newtype_struct<V: Visitor<'de>>(
        self,
        _: &'static str,
        v: V,
    ) -> Result<V::Value, Self::Error> {
        v.visit_newtype_struct(self)
    }

    fn deserialize_seq<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
        let Value::Array(items) = self.value else {
            return Err(self.invalid());
        };
        let res = visitor.visit_seq(PathSeqAccess {
            items: items.iter().enumerate(),
            parent: &self.path,
        });
        res.map_err(|e| self.tag(e))
    }

    fn deserialize_map<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
        let Value::Object(entries) = self.value else {
            return Err(self.invalid());
        };
        let res = visitor.visit_map(PathMapAccess {
            entries: entries.iter(),
            current: None,
            parent: &self.path,
        });
        res.map_err(|e| self.tag(e))
    }

    fn deserialize_struct<V: Visitor<'de>>(
        self,
        _: &'static str,
        _: &'static [&'static str],
        v: V,
    ) -> Result<V::Value, Self::Error> {
        self.deserialize_map(v)
    }

    fn deserialize_enum<V: Visitor<'de>>(
        self,
        _: &'static str,
        _: &'static [&'static str],
        v: V,
    ) -> Result<V::Value, Self::Error> {
        let Value::String(s) = self.value else {
            return Err(self.invalid());
        };
        v.visit_enum(de::value::StrDeserializer::<DecodeError>::new(s))
            .map_err(|e| self.tag(e))
    }

    fn deserialize_ignored_any<V: Visitor<'de>>(self, visitor: V) -> Result<V::Value, Self::Error> {
        visitor.visit_unit()
    }

    serde::forward_to_deserialize_any! {
        bool i8 i16 i32 i64 u8 u16 u32 u64 f32 f64 char str string bytes byte_buf
        unit unit_struct tuple tuple_struct identifier
    }
}

struct PathSeqAccess<'de, 'p> {
    items: std::iter::Enumerate<std::slice::Iter<'de, Value>>,
    parent: &'p str,
}

impl<'de> SeqAccess<'de> for PathSeqAccess<'de, '_> {
    type Error = DecodeError;
    fn next_element_seed<T: de::DeserializeSeed<'de>>(
        &mut self,
        seed: T,
    ) -> Result<Option<T::Value>, Self::Error> {
        let Some((idx, value)) = self.items.next() else {
            return Ok(None);
        };
        seed.deserialize(PathValue {
            value,
            path: format!("{}[{idx}]", self.parent),
        })
        .map(Some)
    }
}

struct PathMapAccess<'de, 'p> {
    entries: serde_json::map::Iter<'de>,
    current: Option<(&'de str, &'de Value)>,
    parent: &'p str,
}

impl<'de> MapAccess<'de> for PathMapAccess<'de, '_> {
    type Error = DecodeError;
    fn next_key_seed<K: de::DeserializeSeed<'de>>(
        &mut self,
        seed: K,
    ) -> Result<Option<K::Value>, Self::Error> {
        let Some((key, value)) = self.entries.next() else {
            return Ok(None);
        };
        self.current = Some((key, value));
        seed.deserialize(de::value::StrDeserializer::<DecodeError>::new(key))
            .map(Some)
    }
    fn next_value_seed<V: de::DeserializeSeed<'de>>(
        &mut self,
        seed: V,
    ) -> Result<V::Value, Self::Error> {
        let (key, value) = self.current.take().ok_or(DecodeError::Invalid)?;
        seed.deserialize(PathValue {
            value,
            path: push_field(self.parent, key),
        })
    }
}

#[cfg(test)]
mod tests;
