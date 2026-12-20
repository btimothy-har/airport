use crate::agents::towers::{CreateTowerRequest, Tower};
use crate::contract::{EventType, ResyncReason, ServerEvent, ServerEventData};
use rusqlite::{Connection, ErrorCode, OptionalExtension, params};
use std::fs::{File, OpenOptions, TryLockError};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::sync::broadcast;

type SchemaMigrate = fn(&rusqlite::Transaction<'_>) -> Result<(), String>;

struct SchemaStep {
    name: &'static str,
    ddl: &'static [&'static str],
    migrate: Option<SchemaMigrate>,
}

const CORE_DDL: &str = "
CREATE TABLE towers (
    id TEXT PRIMARY KEY,
    place_key TEXT NOT NULL,
    place_path TEXT NOT NULL,
    repo_label TEXT,
    controller_terminal_key TEXT,
    taken_from TEXT,
    reports_enabled INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
);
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

/// Ordered, append-only schema steps; `PRAGMA user_version` equals the count applied.
/// Later pieces append one step here without touching any version number.
const SCHEMA_STEPS: &[SchemaStep] = &[
    SchemaStep {
        name: "core",
        ddl: &[CORE_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "auth_and_deliveries",
        ddl: &[crate::auth::TOKENS_DDL, crate::deliveries::DELIVERIES_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "workspace_core",
        ddl: &[crate::workspace::store::WORKSPACE_CORE_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "scratchpad",
        ddl: &[crate::scratchpad::SCRATCHPAD_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "message_board",
        ddl: &[crate::message_board::MESSAGE_BOARD_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "agents",
        ddl: &[crate::agents::AGENTS_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "plans",
        ddl: &[crate::plans::PLANS_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "tickets",
        ddl: &[crate::tickets::TICKETS_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "controller_session_needs",
        ddl: &[crate::agents::CONTROLLER_SESSION_NEEDS_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "folder_claims",
        ddl: &[crate::agents::FOLDER_CLAIMS_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "place_settings",
        ddl: &[crate::places::PLACES_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "unique_session_omp_id",
        ddl: &[crate::agents::SESSIONS_UNIQUE_OMP_ID_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "ticket_update_kind",
        ddl: &[crate::tickets::TICKET_UPDATE_KIND_DDL],
        migrate: Some(crate::tickets::backfill_ticket_update_kinds),
    },
    SchemaStep {
        name: "session_presence",
        ddl: &[crate::agents::SESSIONS_PRESENCE_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "session_activity_and_conditions",
        ddl: &[crate::agents::SESSION_ACTIVITY_AND_CONDITIONS_DDL],
        migrate: None,
    },
    SchemaStep {
        name: "flight_conditions_per_condition_key",
        ddl: &[crate::agents::FLIGHT_CONDITIONS_PER_CONDITION_KEY_DDL],
        migrate: None,
    },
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

fn schema_version(conn: &Connection) -> Result<usize, String> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| format!("read user_version: {e}"))?;
    let max_version = SCHEMA_STEPS.len() as i64;
    if version < 0 || version > max_version {
        return Err(format!(
            "unsupported database user_version {version} (max supported {max_version})"
        ));
    }
    if version == 0 {
        let existing: i64 = conn
            .query_row("SELECT COUNT(*) FROM sqlite_master", [], |r| r.get(0))
            .map_err(|e| format!("inspect sqlite_master: {e}"))?;
        if existing > 0 {
            return Err("refusing to initialize non-empty database with user_version 0".into());
        }
    }
    Ok(version as usize)
}

fn apply_schema_steps(conn: &mut Connection, from_version: usize) -> Result<(), String> {
    for (idx, step) in SCHEMA_STEPS.iter().enumerate().skip(from_version) {
        let next_version = idx + 1;
        let tx = conn
            .transaction()
            .map_err(|e| format!("schema step {} tx: {e}", step.name))?;
        for sql in step.ddl {
            tx.execute_batch(sql)
                .map_err(|e| format!("schema step {} ddl: {e}", step.name))?;
        }
        if let Some(migrate) = step.migrate {
            migrate(&tx).map_err(|e| format!("schema step {} migrate: {e}", step.name))?;
        }
        tx.execute_batch(&format!("PRAGMA user_version = {next_version};"))
            .map_err(|e| format!("schema step {} user_version: {e}", step.name))?;
        tx.commit()
            .map_err(|e| format!("schema step {} commit: {e}", step.name))?;
    }
    Ok(())
}

#[cfg(unix)]
pub(crate) fn initialize_import_schema(conn: &mut Connection) -> Result<(), String> {
    let version = schema_version(conn)?;
    apply_schema_steps(conn, version)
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
        let version = schema_version(&conn)?;
        set_mode(path, 0o600)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
        )
        .map_err(|e| format!("pragmas: {e}"))?;
        apply_schema_steps(&mut conn, version)?;
        if let Err(err) = crate::auth::ensure_bootstrap_human_token(
            &conn,
            home_dir,
            human_token_path,
            tighten_token_parent,
        ) {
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
            created: version == 0,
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

    pub fn list_towers(&self) -> Result<Vec<Tower>, StoreError> {
        let conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Internal(e.to_string()))?;
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {TOWER_COLS} FROM towers ORDER BY created_at ASC, id ASC"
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
            &format!("SELECT {TOWER_COLS} FROM towers WHERE id = ?1"),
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
        crate::identifiers::validate_tower_identifier("tower id", &req.id)
            .map_err(StoreError::BadRequest)?;
        let id = req.id.trim().to_string();
        let place_path = req.place_path.trim().to_string();
        if id.is_empty() || place_path.is_empty() {
            return Err(StoreError::BadRequest(
                "id and place_path must be non-empty".into(),
            ));
        }
        let place_key = crate::identifiers::validate_place_key("place_key", &req.place_key)
            .map_err(StoreError::BadRequest)?;
        let at = now_ms();
        let tower = Tower {
            id,
            place_key,
            place_path,
            repo_label: req.repo_label,
            controller_terminal_key: req.controller_terminal_key,
            taken_from: None,
            reports_enabled: false,
            created_at: at,
            label: None,
            folder: None,
            space_folder: None,
            repo: None,
            controller: None,
        };
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Internal(e.to_string()))?;
        let tx = conn.transaction().map_err(internal)?;
        let newest = crate::tickets::news::newest_update_id(&tx)?;
        if let Err(err) = tx.execute(
            "INSERT INTO towers (id, place_key, place_path, repo_label, controller_terminal_key, taken_from, reports_enabled, created_at, created_log_cursor)
             VALUES (?1, ?2, ?3, ?4, ?5, NULL, 0, ?6, ?7)",
            params![
                tower.id,
                tower.place_key,
                tower.place_path,
                tower.repo_label,
                tower.controller_terminal_key,
                tower.created_at,
                newest
            ],
        ) {
            if let rusqlite::Error::SqliteFailure(f, _) = &err
                && matches!(f.code, ErrorCode::ConstraintViolation)
            {
                return Err(StoreError::Conflict(format!("tower '{}' already exists", tower.id)));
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
pub(crate) const TOWER_COLS: &str = "id, place_key, place_path, repo_label, controller_terminal_key, taken_from, reports_enabled, created_at, label, folder, space_folder, repo_json, controller_json";

pub(crate) fn row_to_tower(r: &rusqlite::Row<'_>) -> rusqlite::Result<Tower> {
    let repo = r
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
    let controller = r
        .get::<_, Option<String>>(12)?
        .map(|s| {
            serde_json::from_str(&s).map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    12,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })
        })
        .transpose()?;
    Ok(Tower {
        id: r.get(0)?,
        place_key: r.get(1)?,
        place_path: r.get(2)?,
        repo_label: r.get(3)?,
        controller_terminal_key: r.get(4)?,
        taken_from: r.get(5)?,
        reports_enabled: r.get::<_, i64>(6)? != 0,
        created_at: r.get(7)?,
        label: r.get(8)?,
        folder: r.get(9)?,
        space_folder: r.get(10)?,
        repo,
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
    fn older_schema_step_upgrades_in_place_and_keeps_existing_rows() {
        let home = temp_dir("upgrade");
        let db_path = home.join("airport.db");
        {
            let conn = Connection::open(&db_path).expect("open v1 db");
            conn.execute_batch(CORE_DDL).expect("apply step 1");
            conn.execute(
                "INSERT INTO towers (id, place_key, place_path, created_at) VALUES (?1, ?2, ?3, ?4)",
                params!["t1", "repo-1", "/tmp/r1", 1000_i64],
            )
            .expect("seed tower");
            conn.execute_batch("PRAGMA user_version = 1;")
                .expect("set v1");
        }

        let store = Store::open_for_test(&db_path, &home, StoreConfig::default())
            .expect("upgrade v1 -> v2");
        assert!(!store.database_created());
        let towers = store.list_towers().expect("list towers");
        assert_eq!(towers.len(), 1);
        assert_eq!(towers[0].id, "t1");
        assert_eq!(towers[0].place_key, "repo-1");

        let conn = Connection::open(&db_path).expect("reopen upgraded db");
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .expect("read user_version");
        assert_eq!(version, SCHEMA_STEPS.len() as i64);
        let has_deliveries: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'deliveries'",
                [],
                |r| r.get(0),
            )
            .expect("check deliveries table");
        assert_eq!(has_deliveries, 1);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn higher_schema_version_is_refused_without_modifying_file() {
        let home = temp_dir("future");
        let db_path = home.join("airport.db");
        let future_version = SCHEMA_STEPS.len() as i64 + 1;
        {
            let conn = Connection::open(&db_path).expect("open future db");
            conn.execute_batch(&format!("PRAGMA user_version = {future_version};"))
                .expect("set future version");
        }
        let before = fs::read(&db_path).expect("read before");
        let err = match Store::open_for_test(&db_path, &home, StoreConfig::default()) {
            Ok(_) => panic!("future schema version must be refused"),
            Err(err) => err,
        };
        assert!(err.contains("unsupported database user_version"), "{err}");
        let after = fs::read(&db_path).expect("read after");
        assert_eq!(before, after);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn open_reports_created_on_fresh_database_and_existing_on_reopen() {
        let home = temp_dir("created-flag");
        let db_path = home.join("airport.db");
        let first =
            Store::open_for_test(&db_path, &home, StoreConfig::default()).expect("open fresh db");
        assert!(first.database_created());
        drop(first);

        let second =
            Store::open_for_test(&db_path, &home, StoreConfig::default()).expect("reopen db");
        assert!(!second.database_created());
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn unique_session_omp_id_step_deduplicates_keeping_newest_and_enforces_uniqueness() {
        let home = temp_dir("dedup-sessions");
        let db_path = home.join("airport.db");
        let step_idx = SCHEMA_STEPS
            .iter()
            .position(|s| s.name == "unique_session_omp_id")
            .expect("unique_session_omp_id step");
        {
            let conn = Connection::open(&db_path).expect("open pre-step db");
            for step in &SCHEMA_STEPS[..step_idx] {
                for sql in step.ddl {
                    conn.execute_batch(sql).expect(step.name);
                }
            }
            conn.execute_batch(&format!("PRAGMA user_version = {step_idx};"))
                .expect("set pre-step version");
            for id in ["t1", "t2"] {
                conn.execute(
                    "INSERT INTO towers (id, place_key, place_path, created_at) VALUES (?1, ?2, ?3, ?4)",
                    params![id, format!("/work/r-{id}"), format!("/work/r-{id}"), 1000_i64],
                )
                .expect("seed tower");
            }
            for (tower, key, term, wt, omp) in [
                ("t1", "t1/f1@p1", "p1", Some("/wt/1"), Some("dup-1")),
                ("t1", "t1/f2@p2", "p2", Some("/wt/2"), Some("dup-1")),
                ("t1", "t1/f3@p3", "p3", Some("/wt/3"), Some("dup-2")),
                ("t2", "t2/f1@p1", "p1", Some("/wt/4"), Some("dup-2")),
                // Newer rowid has lexicographically smaller key to prove MAX(rowid), not MAX(key).
                ("t1", "t1/f9@p9", "p9", Some("/wt/9"), Some("dup-3")),
                ("t1", "t1/f0@p0", "p0", Some("/wt/0"), Some("dup-3")),
                ("t1", "t1/f4@p4", "p4", Some("/wt/5"), Some("uniq-1")),
                ("t1", "t1/f5@p5", "p5", None, None),
                ("t2", "t2/f2@p2", "p2", None, None),
            ] {
                conn.execute(
                    "INSERT INTO sessions (tower_id, key, terminal, worktree, omp_session_id) VALUES (?1, ?2, ?3, ?4, ?5)",
                    params![tower, key, term, wt, omp],
                )
                .expect("seed session");
            }
        }

        let _store = Store::open_for_test(&db_path, &home, StoreConfig::default())
            .expect("upgrade through dedup");
        let conn = Connection::open(&db_path).expect("reopen upgraded db");
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .expect("read user_version");
        assert_eq!(version, SCHEMA_STEPS.len() as i64);

        let read = |tower: &str, key: &str| -> (Option<String>, Option<String>) {
            conn.query_row(
                "SELECT worktree, omp_session_id FROM sessions WHERE tower_id = ?1 AND key = ?2",
                params![tower, key],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("read session")
        };
        assert_eq!(read("t1", "t1/f1@p1"), (Some("/wt/1".into()), None));
        assert_eq!(
            read("t1", "t1/f2@p2"),
            (Some("/wt/2".into()), Some("dup-1".into()))
        );
        assert_eq!(read("t1", "t1/f3@p3"), (Some("/wt/3".into()), None));
        assert_eq!(
            read("t2", "t2/f1@p1"),
            (Some("/wt/4".into()), Some("dup-2".into()))
        );
        assert_eq!(read("t1", "t1/f9@p9"), (Some("/wt/9".into()), None));
        assert_eq!(
            read("t1", "t1/f0@p0"),
            (Some("/wt/0".into()), Some("dup-3".into()))
        );
        assert_eq!(
            read("t1", "t1/f4@p4"),
            (Some("/wt/5".into()), Some("uniq-1".into()))
        );

        // Partial unique index rejects duplicate non-null omp_session_id but still allows NULL.
        let dup_err = conn.execute(
            "INSERT INTO sessions (tower_id, key, terminal, worktree, omp_session_id) VALUES ('t2', 't2/f9@p9', 'p9', NULL, 'dup-1')",
            [],
        );
        assert!(
            dup_err.is_err(),
            "duplicate non-null omp_session_id must fail"
        );
        conn.execute(
            "INSERT INTO sessions (tower_id, key, terminal, worktree, omp_session_id) VALUES ('t2', 't2/f10@p10', 'p10', NULL, NULL)",
            [],
        )
        .expect("multiple NULL omp_session_id rows remain allowed");
        let _ = fs::remove_dir_all(&home);
    }
}
