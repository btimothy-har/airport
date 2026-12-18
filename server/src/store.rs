use crate::contract::{
    CreateTowerRequest, EventType, ResyncReason, ServerEvent, ServerEventData, Tower,
};
use rusqlite::{Connection, ErrorCode, OptionalExtension, params};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::sync::broadcast;

const SCHEMA_VERSION: i64 = 4;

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

impl Store {
    pub fn open(path: &Path, home_dir: &Path, cfg: StoreConfig) -> Result<Self, String> {
        let mut conn = Connection::open(path).map_err(|e| format!("open db: {e}"))?;
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(|e| format!("read user_version: {e}"))?;
        if version != 0 && version != SCHEMA_VERSION {
            return Err(format!(
                "unsupported database user_version {version} (expected {SCHEMA_VERSION})"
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
        set_mode(path, 0o600)?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
        )
        .map_err(|e| format!("pragmas: {e}"))?;
        if version == 0 {
            let tx = conn.transaction().map_err(|e| format!("init tx: {e}"))?;
            tx.execute_batch(
                "CREATE TABLE towers (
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
                INSERT INTO server_meta (key, value) VALUES ('pruned_through', '0');",
            )
            .map_err(|e| format!("init schema: {e}"))?;
            tx.execute_batch(crate::auth::TOKENS_DDL)
                .map_err(|e| format!("init tokens schema: {e}"))?;
            tx.execute_batch(crate::deliveries::DELIVERIES_DDL)
                .map_err(|e| format!("init deliveries schema: {e}"))?;
            tx.execute_batch(crate::workspace::store::WORKSPACE_CORE_DDL)
                .map_err(|e| format!("init workspace schema: {e}"))?;
            tx.execute_batch(crate::workspace::store::WORKSPACE_ACTIONS_DDL)
                .map_err(|e| format!("init workspace actions schema: {e}"))?;
            tx.execute_batch("PRAGMA user_version = 4;")
                .map_err(|e| format!("set user_version: {e}"))?;
            tx.commit().map_err(|e| format!("init commit: {e}"))?;
        }
        crate::auth::ensure_bootstrap_human_token(&conn, home_dir)?;
        let tx = conn.transaction().map_err(|e| format!("prune tx: {e}"))?;
        prune_events_tx(&tx, cfg, now_ms()).map_err(|e| format!("startup prune: {e:?}"))?;
        tx.commit().map_err(|e| format!("prune commit: {e}"))?;
        Ok(Self {
            conn: Mutex::new(conn),
            cfg,
            home_dir: home_dir.to_path_buf(),
        })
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
            .prepare(
                "SELECT id, place_key, place_path, repo_label, controller_terminal_key, taken_from, reports_enabled, created_at
                 FROM towers ORDER BY created_at ASC, id ASC",
            )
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
            "SELECT id, place_key, place_path, repo_label, controller_terminal_key, taken_from, reports_enabled, created_at
             FROM towers WHERE id = ?1",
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
        let id = req.id.trim().to_string();
        let place_key = req.place_key.trim().to_string();
        let place_path = req.place_path.trim().to_string();
        if id.is_empty() || place_key.is_empty() || place_path.is_empty() {
            return Err(StoreError::BadRequest(
                "id, place_key, and place_path must be non-empty".into(),
            ));
        }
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
        };
        let mut conn = self
            .conn
            .lock()
            .map_err(|e| StoreError::Internal(e.to_string()))?;
        let tx = conn.transaction().map_err(internal)?;
        if let Err(err) = tx.execute(
            "INSERT INTO towers (id, place_key, place_path, repo_label, controller_terminal_key, taken_from, reports_enabled, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, NULL, 0, ?6)",
            params![
                tower.id,
                tower.place_key,
                tower.place_path,
                tower.repo_label,
                tower.controller_terminal_key,
                tower.created_at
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

fn row_to_tower(r: &rusqlite::Row<'_>) -> rusqlite::Result<Tower> {
    Ok(Tower {
        id: r.get(0)?,
        place_key: r.get(1)?,
        place_path: r.get(2)?,
        repo_label: r.get(3)?,
        controller_terminal_key: r.get(4)?,
        taken_from: r.get(5)?,
        reports_enabled: r.get::<_, i64>(6)? != 0,
        created_at: r.get(7)?,
    })
}

fn row_to_event(r: &rusqlite::Row<'_>) -> rusqlite::Result<ServerEvent> {
    let payload: String = r.get(4)?;
    serde_json::from_str(&payload).map_err(|e| {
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
