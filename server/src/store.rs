use crate::agents::towers::{CreateTowerRequest, Tower};
use crate::contract::{EventType, ResyncReason, ServerEvent, ServerEventData};
use rusqlite::{Connection, ErrorCode, OptionalExtension, params};
use std::fs::{File, OpenOptions, TryLockError};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::broadcast;

/// Schema version stored in `PRAGMA user_version`. Raise by 1 on any schema change.
const SCHEMA_VERSION: i64 = 25;

const CORE_DDL: &str = "
CREATE TABLE towers (
    id TEXT PRIMARY KEY,
    place_key TEXT NOT NULL,
    folder TEXT NOT NULL,
    label TEXT NOT NULL,
    created_log_cursor INTEGER,
    created_at INTEGER NOT NULL
);
CREATE TABLE tower_state (
    tower_id TEXT PRIMARY KEY REFERENCES towers(id) ON DELETE RESTRICT,
    workspace_id TEXT,
    space_folder TEXT,
    repo_json TEXT,
    reports_enabled INTEGER NOT NULL DEFAULT 0,
    controller_terminal_key TEXT,
    controller_json TEXT,
    ended_at INTEGER
);
CREATE UNIQUE INDEX idx_tower_state_active_workspace_id ON tower_state (workspace_id) WHERE workspace_id IS NOT NULL AND ended_at IS NULL;
CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    tower_id TEXT,
    at INTEGER NOT NULL,
    payload_json TEXT NOT NULL
);
CREATE INDEX idx_events_tower_id ON events (tower_id, id);
CREATE TABLE server_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
INSERT INTO server_meta (key, value) VALUES ('pruned_through', '0');
";

const SCHEMA_DDL: &[&str] = &[
    CORE_DDL,
    crate::auth::TOKENS_DDL,
    crate::deliveries::DELIVERIES_DDL,
    crate::workspace::store::WORKSPACE_CORE_DDL,
    crate::scratchpad::SCRATCHPAD_DDL,
    crate::checkpoints::CHECKPOINTS_DDL,
    crate::message_board::MESSAGE_BOARD_DDL,
    crate::agents::AGENTS_DDL,
    crate::plans::PLANS_DDL,
    crate::tickets::TICKETS_DDL,
    crate::places::PLACES_DDL,
];

#[derive(Debug, Clone, Copy)]
pub struct StoreConfig {
    pub retention_secs: i64,
    pub max_rows: Option<i64>,
}

impl Default for StoreConfig {
    fn default() -> Self {
        Self {
            retention_secs: 86_400,
            max_rows: None,
        }
    }
}

#[derive(Debug)]
pub enum StoreError {
    BadRequest(String),
    Forbidden(String),
    NotFound(String),
    Conflict(String),
    Internal(String),
}

impl StoreError {
    pub fn message(&self) -> &str {
        match self {
            Self::BadRequest(m)
            | Self::Forbidden(m)
            | Self::NotFound(m)
            | Self::Conflict(m)
            | Self::Internal(m) => m,
        }
    }
}

#[derive(Debug)]
pub struct ReplayPlan {
    pub latest_id: i64,
    pub resync: Option<ResyncReason>,
    pub rows: Vec<ServerEvent>,
}

pub struct Store {
    conn: Mutex<Connection>,
    cfg: StoreConfig,
    home_dir: PathBuf,
    created: bool,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[cfg(unix)]
pub fn set_mode(path: &Path, mode: u32) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
        .map_err(|e| format!("chmod {}: {e}", path.display()))
}

#[cfg(not(unix))]
pub fn set_mode(_path: &Path, _mode: u32) -> Result<(), String> {
    Ok(())
}

pub fn server_home() -> Result<PathBuf, String> {
    if let Ok(v) = std::env::var("AIRPORT_SERVER_HOME")
        && !v.trim().is_empty()
    {
        return Ok(PathBuf::from(v));
    }
    if let Ok(v) = std::env::var("XDG_STATE_HOME")
        && !v.trim().is_empty()
    {
        return Ok(PathBuf::from(v).join("airport-server"));
    }
    let home = std::env::var("HOME")
        .map_err(|_| "AIRPORT_SERVER_HOME, XDG_STATE_HOME, or HOME must be set")?;
    Ok(PathBuf::from(home).join(".local/state/airport-server"))
}

pub struct HomeLock {
    _file: File,
    path: PathBuf,
    remove_on_drop: bool,
}

impl HomeLock {
    pub fn acquire(home: &Path) -> Result<Self, String> {
        let path = home.join("server.lock");
        let mut opts = OpenOptions::new();
        opts.read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let (file, created) = match opts.create_new(true).open(&path) {
            Ok(file) => (file, true),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                let file = OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&path)
                    .map_err(|e| format!("open server.lock: {e}"))?;
                (file, false)
            }
            Err(e) => return Err(format!("create server.lock: {e}")),
        };
        for attempt in 0..5 {
            match file.try_lock() {
                Ok(()) => {
                    return Ok(Self {
                        _file: file,
                        path,
                        remove_on_drop: created,
                    });
                }
                // Retry briefly so a momentary `status` shared-lock probe cannot falsely refuse `serve`.
                Err(TryLockError::WouldBlock) if attempt < 4 => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(TryLockError::WouldBlock) => {
                    return Err("server already running for this home".into());
                }
                Err(TryLockError::Error(e)) => return Err(format!("lock server.lock: {e}")),
            }
        }
        Err("server already running for this home".into())
    }

    pub fn keep(&mut self) {
        self.remove_on_drop = false;
    }
}

impl Drop for HomeLock {
    fn drop(&mut self) {
        if self.remove_on_drop {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

fn check_schema_version(conn: &Connection) -> Result<bool, String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| format!("read user_version: {e}"))?;
    if version == SCHEMA_VERSION {
        return Ok(false);
    }
    if version == 0 {
        let existing: i64 = conn
            .query_row("SELECT COUNT(*) FROM sqlite_master", [], |r| r.get(0))
            .map_err(|e| format!("inspect sqlite_master: {e}"))?;
        if existing > 0 {
            return Err("refusing to initialize non-empty database with user_version 0".into());
        }
        return Ok(true);
    }
    Err(format!(
        "this database was made by another build of the airport (schema version {version}, this build uses {SCHEMA_VERSION}): move it and its person token aside to start fresh"
    ))
}

fn apply_fresh_schema(conn: &mut Connection) -> Result<(), String> {
    let tx = conn
        .transaction()
        .map_err(|e| format!("schema init tx: {e}"))?;
    for sql in SCHEMA_DDL {
        tx.execute_batch(sql)
            .map_err(|e| format!("schema init ddl: {e}"))?;
    }
    tx.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION};"))
        .map_err(|e| format!("schema init user_version: {e}"))?;
    tx.commit()
        .map_err(|e| format!("schema init commit: {e}"))?;
    Ok(())
}

fn mint_tower_id() -> Result<String, StoreError> {
    use std::fmt::Write as _;

    let mut bytes = [0u8; 8];
    getrandom::getrandom(&mut bytes).map_err(internal)?;
    let mut id = String::with_capacity(19);
    id.push_str("tw_");
    for byte in bytes {
        let _ = write!(id, "{byte:02x}");
    }
    Ok(id)
}

impl Store {
    pub fn open(
        path: &Path,
        home_dir: &Path,
        human_token_path: &Path,
        tighten_token_parent: bool,
        cfg: StoreConfig,
    ) -> Result<Self, String> {
        let existed_before = path.exists();
        if !existed_before && human_token_path.exists() {
            return Err(format!(
                "a person token already exists at {} for another database: move it aside or set AIRPORT_ADMIN_TOKEN_FILE",
                human_token_path.display()
            ));
        }
        let mut conn = Connection::open(path).map_err(|e| format!("open db: {e}"))?;
        let needs_init = check_schema_version(&conn)?;
        set_mode(path, 0o600)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
        )
        .map_err(|e| format!("pragmas: {e}"))?;
        if needs_init {
            apply_fresh_schema(&mut conn)?;
        }
        if let Err(err) =
            crate::auth::ensure_bootstrap_human_token(&conn, human_token_path, tighten_token_parent)
        {
            drop(conn);
            if !existed_before {
                let _ = std::fs::remove_file(path);
                let _ = std::fs::remove_file(format!("{}-wal", path.display()));
                let _ = std::fs::remove_file(format!("{}-shm", path.display()));
            }
            return Err(err);
        }
        let tx = conn.transaction().map_err(|e| format!("prune tx: {e}"))?;
        prune_events_tx(&tx, cfg, now_ms()).map_err(|e| format!("startup prune: {e:?}"))?;
        tx.commit().map_err(|e| format!("prune commit: {e}"))?;
        Ok(Self {
            conn: Mutex::new(conn),
            cfg,
            home_dir: home_dir.to_path_buf(),
            created: needs_init,
        })
    }

    #[cfg(test)]
    pub(crate) fn open_for_test(
        path: &Path,
        home_dir: &Path,
        cfg: StoreConfig,
    ) -> Result<Self, String> {
        Self::open(path, home_dir, &home_dir.join("human-token"), true, cfg)
    }
    pub fn database_created(&self) -> bool {
        self.created
    }

    pub(crate) fn home_dir(&self) -> &Path {
        &self.home_dir
    }

    pub(crate) fn cfg(&self) -> StoreConfig {
        self.cfg
    }

    pub(crate) fn with_conn<T>(
        &self,
        f: impl FnOnce(&mut Connection) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Internal(e.to_string()))?;
        f(&mut conn)
    }

    pub fn list_towers(
        &self,
        place_key: Option<&str>,
        workspace_id: Option<&str>,
    ) -> Result<Vec<Tower>, StoreError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Internal(e.to_string()))?;
        let mut stmt = conn
            .prepare(&format!(
                "{TOWER_SELECT} WHERE ts.ended_at IS NULL
                 AND (?1 IS NULL OR t.place_key = ?1) AND (?2 IS NULL OR ts.workspace_id = ?2)
                 ORDER BY t.created_at ASC, t.id ASC"
            ))
            .map_err(internal)?;
        let rows = stmt
            .query_map(params![place_key, workspace_id], row_to_tower)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(rows)
    }

    pub(crate) fn list_all_towers(&self) -> Result<Vec<Tower>, StoreError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Internal(e.to_string()))?;
        let mut stmt = conn
            .prepare(&format!(
                "{TOWER_SELECT} ORDER BY t.created_at ASC, t.id ASC"
            ))
            .map_err(internal)?;
        let rows = stmt
            .query_map([], row_to_tower)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(rows)
    }

    pub fn get_tower(&self, id: &str) -> Result<Option<Tower>, StoreError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Internal(e.to_string()))?;
        conn.query_row(
            &format!("{TOWER_SELECT} WHERE t.id = ?1"),
            params![id],
            row_to_tower,
        )
        .optional()
        .map_err(internal)
    }

    pub fn create_tower(
        &self,
        req: CreateTowerRequest,
        events_tx: &broadcast::Sender<ServerEvent>,
    ) -> Result<Tower, StoreError> {
        let id = mint_tower_id()?;
        let place_key = crate::identifiers::validate_place_key("place_key", &req.place_key)
            .map_err(StoreError::BadRequest)?;
        let folder = match req.folder {
            Some(raw) => {
                let t = raw.trim().to_string();
                if t.is_empty() {
                    return Err(StoreError::BadRequest("folder must be non-empty".into()));
                }
                t
            }
            None => place_key.clone(),
        };
        let label = match req.label {
            Some(raw) => {
                let t = raw.trim().to_string();
                if t.is_empty() {
                    return Err(StoreError::BadRequest("label must be non-empty".into()));
                }
                t
            }
            None => Path::new(&place_key)
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|s| !s.is_empty())
                .unwrap_or("/")
                .to_string(),
        };
        let controller_terminal_key = req
            .controller_terminal_key
            .or_else(|| Some(format!("controller:{id}")));
        let workspace_id = req
            .workspace_id
            .as_deref()
            .map(validate_workspace_id)
            .transpose()?;
        let repo_json = req
            .repo
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(internal)?;
        let controller_json = req
            .controller
            .as_ref()
            .map(serde_json::to_string)
            .transpose()
            .map_err(internal)?;
        let reports_enabled = req.reports_enabled.unwrap_or(false);
        let at = now_ms();
        let tower = Tower {
            id,
            place_key,
            folder,
            label,
            created_at: at,
            ended_at: None,
            workspace_id: workspace_id.map(str::to_owned),
            space_folder: req.space_folder,
            repo: req.repo,
            reports_enabled,
            controller_terminal_key,
            controller: req.controller,
        };
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Internal(e.to_string()))?;
        let tx = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(internal)?;
        let active_exists: bool = tx
            .query_row(
                "SELECT EXISTS(
                     SELECT 1 FROM towers t
                     JOIN tower_state ts ON ts.tower_id = t.id
                     WHERE t.place_key = ?1 AND ts.ended_at IS NULL
                 )",
                params![tower.place_key],
                |r| r.get(0),
            )
            .map_err(internal)?;
        if active_exists {
            return Err(StoreError::Conflict(format!(
                "an active tower already exists for place '{}'",
                tower.place_key
            )));
        }
        let newest = crate::tickets::news::newest_update_id(&tx)?;
        tx.execute(
            "INSERT INTO towers (id, place_key, folder, label, created_log_cursor, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                tower.id,
                tower.place_key,
                tower.folder,
                tower.label,
                newest,
                tower.created_at,
            ],
        )
        .map_err(internal)?;
        if let Err(err) = tx.execute(
            "INSERT INTO tower_state (tower_id, workspace_id, space_folder, repo_json, reports_enabled, controller_terminal_key, controller_json, ended_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, NULL)",
            params![
                tower.id,
                tower.workspace_id,
                tower.space_folder,
                repo_json,
                i64::from(tower.reports_enabled),
                tower.controller_terminal_key,
                controller_json,
            ],
        ) {
            if let Some(conflict) = workspace_conflict(&err, tower.workspace_id.as_deref()) {
                return Err(conflict);
            }
            return Err(internal(err));
        }
        let event = insert_event_tx(
            &tx,
            self.cfg,
            EventType::TowerCreated,
            Some(tower.id.clone()),
            at,
            ServerEventData::TowerCreated(tower.clone()),
        )?;
        tx.commit().map_err(internal)?;
        // Broadcast while still holding the SQLite lock so subscribers see commit id order.
        let _ = events_tx.send(event);
        Ok(tower)
    }

    pub fn append_event(
        &self,
        event_type: EventType,
        tower_id: Option<String>,
        data: ServerEventData,
        events_tx: &broadcast::Sender<ServerEvent>,
    ) -> Result<ServerEvent, StoreError> {
        let at = now_ms();
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Internal(e.to_string()))?;
        let tx = conn.transaction().map_err(internal)?;
        let event = insert_event_tx(&tx, self.cfg, event_type, tower_id, at, data)?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event.clone());
        Ok(event)
    }

    pub fn latest_event_id(&self) -> Result<i64, StoreError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Internal(e.to_string()))?;
        let pruned = read_pruned_through(&conn)?;
        let max_id: i64 = conn
            .query_row("SELECT COALESCE(MAX(id), 0) FROM events", [], |r| r.get(0))
            .map_err(internal)?;
        Ok(max_id.max(pruned))
    }

    pub fn read_replay(&self, last_event_id: Option<&str>) -> Result<ReplayPlan, StoreError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Internal(e.to_string()))?;
        let pruned = read_pruned_through(&conn)?;
        let max_id: i64 = conn
            .query_row("SELECT COALESCE(MAX(id), 0) FROM events", [], |r| r.get(0))
            .map_err(internal)?;
        let latest_id = max_id.max(pruned);

        let Some(raw) = last_event_id else {
            return Ok(ReplayPlan {
                latest_id,
                resync: None,
                rows: Vec::new(),
            });
        };
        let Ok(cursor) = raw.trim().parse::<i64>() else {
            return Ok(ReplayPlan {
                latest_id,
                resync: Some(ResyncReason::InvalidCursor),
                rows: Vec::new(),
            });
        };
        if cursor < 0 || cursor > latest_id {
            return Ok(ReplayPlan {
                latest_id,
                resync: Some(ResyncReason::InvalidCursor),
                rows: Vec::new(),
            });
        }
        if cursor < pruned {
            return Ok(ReplayPlan {
                latest_id,
                resync: Some(ResyncReason::HistoryPruned),
                rows: Vec::new(),
            });
        }
        let mut stmt = conn
            .prepare("SELECT id, event_type, tower_id, at, payload_json FROM events WHERE id > ?1 ORDER BY id ASC")
            .map_err(internal)?;
        let rows = stmt
            .query_map(params![cursor], row_to_event)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(ReplayPlan {
            latest_id,
            resync: None,
            rows,
        })
    }
}

pub(crate) fn internal(e: impl std::fmt::Display) -> StoreError {
    StoreError::Internal(e.to_string())
}

pub(crate) fn validate_workspace_id(raw: &str) -> Result<&str, StoreError> {
    crate::identifiers::validate_tower_identifier("workspace_id", raw)
        .map_err(StoreError::BadRequest)?;
    let workspace_id = raw.trim();
    if workspace_id.is_empty() {
        return Err(StoreError::BadRequest(
            "workspace_id must be non-empty".into(),
        ));
    }
    Ok(workspace_id)
}

pub(crate) fn workspace_conflict(
    err: &rusqlite::Error,
    workspace_id: Option<&str>,
) -> Option<StoreError> {
    match (err, workspace_id) {
        (rusqlite::Error::SqliteFailure(f, Some(detail)), Some(ws))
            if f.code == ErrorCode::ConstraintViolation
                && detail == "UNIQUE constraint failed: tower_state.workspace_id" =>
        {
            Some(StoreError::Conflict(format!(
                "an active tower is already attached to workspace '{ws}'"
            )))
        }
        _ => None,
    }
}

pub(crate) const TOWER_SELECT: &str = "SELECT t.id, t.place_key, t.folder, t.label, t.created_at, ts.ended_at, ts.workspace_id, ts.space_folder, ts.repo_json, ts.reports_enabled, ts.controller_terminal_key, ts.controller_json FROM towers t JOIN tower_state ts ON ts.tower_id = t.id";

pub(crate) fn row_to_tower(r: &rusqlite::Row<'_>) -> rusqlite::Result<Tower> {
    let repo = r
        .get::<_, Option<String>>(8)?
        .map(|s| {
            serde_json::from_str(&s).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    8,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })
        })
        .transpose()?;
    let controller = r
        .get::<_, Option<String>>(11)?
        .map(|s| {
            serde_json::from_str(&s).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    11,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })
        })
        .transpose()?;
    Ok(Tower {
        id: r.get(0)?,
        place_key: r.get(1)?,
        folder: r.get(2)?,
        label: r.get(3)?,
        created_at: r.get(4)?,
        ended_at: r.get(5)?,
        workspace_id: r.get(6)?,
        space_folder: r.get(7)?,
        repo,
        reports_enabled: r.get::<_, i64>(9)? != 0,
        controller_terminal_key: r.get(10)?,
        controller,
    })
}

fn row_to_event(r: &rusqlite::Row<'_>) -> rusqlite::Result<ServerEvent> {
    let payload: String = r.get(4)?;
    crate::contract::parse_server_event(&payload).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(e))
    })
}

fn read_pruned_through(conn: &Connection) -> Result<i64, StoreError> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM server_meta WHERE key = 'pruned_through'",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(internal)?;
    Ok(raw.and_then(|v| v.parse::<i64>().ok()).unwrap_or(0))
}

pub(crate) fn insert_event_tx(
    tx: &rusqlite::Transaction<'_>,
    cfg: StoreConfig,
    event_type: EventType,
    tower_id: Option<String>,
    at: i64,
    data: ServerEventData,
) -> Result<ServerEvent, StoreError> {
    tx.execute(
        "INSERT INTO events (event_type, tower_id, at, payload_json) VALUES (?1, ?2, ?3, '')",
        params![event_type.as_str(), tower_id, at],
    )
    .map_err(internal)?;
    let id = tx.last_insert_rowid();
    let event = ServerEvent {
        id,
        event_type,
        tower_id,
        at,
        data,
    };
    let json = serde_json::to_string(&event).map_err(internal)?;
    tx.execute(
        "UPDATE events SET payload_json = ?1 WHERE id = ?2",
        params![json, id],
    )
    .map_err(internal)?;
    prune_events_tx(tx, cfg, at)?;
    Ok(event)
}

fn prune_events_tx(
    tx: &rusqlite::Transaction<'_>,
    cfg: StoreConfig,
    now: i64,
) -> Result<(), StoreError> {
    let mut cutoff_id: i64 = 0;
    if cfg.retention_secs >= 0 {
        let cutoff_at = now.saturating_sub(cfg.retention_secs.saturating_mul(1000));
        if let Some(id) = tx
            .query_row(
                "SELECT MAX(id) FROM events WHERE at < ?1",
                params![cutoff_at],
                |r| r.get::<_, Option<i64>>(0),
            )
            .map_err(internal)?
        {
            cutoff_id = cutoff_id.max(id);
        }
    }
    if let Some(max_rows) = cfg.max_rows
        && max_rows > 0
        && let Some(id) = tx
            .query_row(
                "SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?1",
                params![max_rows],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map_err(internal)?
    {
        cutoff_id = cutoff_id.max(id);
    }
    if cutoff_id > 0 {
        tx.execute("DELETE FROM events WHERE id <= ?1", params![cutoff_id])
            .map_err(internal)?;
        let prev = read_pruned_through(tx)?;
        let next = prev.max(cutoff_id);
        tx.execute(
            "INSERT INTO server_meta (key, value) VALUES ('pruned_through', ?1)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            params![next.to_string()],
        )
        .map_err(internal)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "airport-store-{label}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn other_schema_versions_are_refused_without_modifying_file() {
        for other_version in [-1, 1, SCHEMA_VERSION - 1, SCHEMA_VERSION + 1] {
            let home = temp_dir(&format!("ver-{other_version}"));
            let db_path = home.join("airport.db");
            {
                let conn = Connection::open(&db_path).expect("open db");
                conn.execute_batch(&format!(
                    "CREATE TABLE sentinel (id INTEGER PRIMARY KEY);
                     INSERT INTO sentinel VALUES (1);
                     PRAGMA user_version = {other_version};"
                ))
                .expect("seed db");
            }
            let before = fs::read(&db_path).expect("read before");
            let err = match Store::open_for_test(&db_path, &home, StoreConfig::default()) {
                Ok(_) => panic!("schema version {other_version} must be refused"),
                Err(err) => err,
            };
            assert_eq!(
                err,
                format!(
                    "this database was made by another build of the airport (schema version {other_version}, this build uses {SCHEMA_VERSION}): move it and its person token aside to start fresh"
                )
            );
            assert_eq!(fs::read(&db_path).expect("read after"), before);
            assert!(!home.join("human-token").exists());
            let _ = fs::remove_dir_all(&home);
        }
    }

    #[test]
    fn nonempty_zero_version_database_is_refused_without_modifying_file() {
        let home = temp_dir("ver-0-nonempty");
        let db_path = home.join("airport.db");
        {
            let conn = Connection::open(&db_path).expect("open db");
            conn.execute_batch(
                "CREATE TABLE sentinel (id INTEGER PRIMARY KEY);
                 INSERT INTO sentinel VALUES (1);",
            )
            .expect("seed db");
        }
        let before = fs::read(&db_path).expect("read before");
        let err = match Store::open_for_test(&db_path, &home, StoreConfig::default()) {
            Ok(_) => panic!("non-empty user_version 0 database must be refused"),
            Err(err) => err,
        };
        assert_eq!(
            err,
            "refusing to initialize non-empty database with user_version 0"
        );
        assert_eq!(fs::read(&db_path).expect("read after"), before);
        assert!(!home.join("human-token").exists());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn open_initializes_v24_and_reports_existing_on_reopen() {
        let home = temp_dir("created-flag");
        let db_path = home.join("airport.db");
        let first =
            Store::open_for_test(&db_path, &home, StoreConfig::default()).expect("open fresh db");
        assert!(first.database_created());
        let version: i64 = first
            .with_conn(|conn| {
                conn.query_row("PRAGMA user_version", [], |r| r.get(0))
                    .map_err(internal)
            })
            .expect("read user_version");
        assert_eq!(version, SCHEMA_VERSION);
        first
            .with_conn(|conn| {
                conn.execute_batch(
                    "INSERT INTO towers (id, place_key, folder, label, created_at)
                 VALUES ('old', '/work/project', '/work/project', '', 1000),
                        ('active', '/work/project', '/work/project', '', 2000);
                 INSERT INTO tower_state (tower_id, ended_at)
                 VALUES ('old', 1000),
                        ('active', NULL);",
                )
                .map_err(internal)
            })
            .expect("an ended tower does not occupy its place");
        drop(first);

        let second =
            Store::open_for_test(&db_path, &home, StoreConfig::default()).expect("reopen db");
        assert!(!second.database_created());
        let towers = second.list_towers(None, None).expect("list active towers");
        assert_eq!(towers.len(), 1);
        assert_eq!(towers[0].id, "active");
        let _ = fs::remove_dir_all(&home);
    }
}
