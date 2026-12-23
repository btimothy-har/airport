use crate::contract::{
    EventType, ResyncReason, ServerEvent, ServerEventData, parse_server_event_data,
};
use crate::store::{Store, StoreConfig, StoreError, internal, now_ms};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use tokio::sync::broadcast;

pub(crate) const EVENTS_DDL: &str = "
CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    tower_id TEXT,
    at INTEGER NOT NULL,
    data_json TEXT NOT NULL
);
CREATE INDEX idx_events_tower_id ON events (tower_id, id);
";

#[derive(Debug)]
pub struct ReplayPlan {
    pub latest_id: i64,
    pub resync: Option<ResyncReason>,
    pub rows: Vec<ServerEvent>,
}

impl Store {
    pub fn append_event(
        &self,
        event_type: EventType,
        tower_id: Option<String>,
        data: ServerEventData,
        events_tx: &broadcast::Sender<ServerEvent>,
    ) -> Result<ServerEvent, StoreError> {
        let at = now_ms();
        let cfg = self.cfg();
        let event = self.with_conn(|conn| {
            let tx = conn.transaction().map_err(internal)?;
            let event = insert_event_tx(&tx, cfg, event_type, tower_id, at, data)?;
            tx.commit().map_err(internal)?;
            Ok(event)
        })?;
        let _ = events_tx.send(event.clone());
        Ok(event)
    }

    pub fn latest_event_id(&self) -> Result<i64, StoreError> {
        self.with_conn(|conn| {
            let pruned = read_pruned_through(conn)?;
            let max_id: i64 = conn
                .query_row("SELECT COALESCE(MAX(id), 0) FROM events", [], |r| r.get(0))
                .map_err(internal)?;
            Ok(max_id.max(pruned))
        })
    }

    pub fn read_replay(&self, last_event_id: Option<&str>) -> Result<ReplayPlan, StoreError> {
        self.with_conn(|conn| {
            let pruned = read_pruned_through(conn)?;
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
                .prepare(
                    "SELECT id, event_type, tower_id, at, data_json
                     FROM events
                     WHERE id > ?1
                     ORDER BY id ASC",
                )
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
        })
    }
}

fn payload_uses_header_tower(event_type: EventType) -> bool {
    matches!(
        event_type,
        EventType::MessageCreated
            | EventType::ScratchpadUpdated
            | EventType::FlightUpdated
            | EventType::SessionPresenceUpdated
            | EventType::InboxUnreadUpdated
            | EventType::WorkspaceUnread
    )
}

fn row_to_event(r: &rusqlite::Row<'_>) -> rusqlite::Result<ServerEvent> {
    let id: i64 = r.get(0)?;
    let event_type_raw: String = r.get(1)?;
    let event_type = EventType::parse(&event_type_raw).ok_or_else(|| {
        rusqlite::Error::FromSqlConversionFailure(
            1,
            rusqlite::types::Type::Text,
            format!("unknown event_type: {event_type_raw}").into(),
        )
    })?;
    let tower_id: Option<String> = r.get(2)?;
    let at: i64 = r.get(3)?;
    let mut data_json: String = r.get(4)?;
    if let Some(tower_id) = tower_id.as_deref()
        && payload_uses_header_tower(event_type)
    {
        let mut data: serde_json::Map<String, serde_json::Value> = serde_json::from_str(&data_json)
            .map_err(|e| {
                rusqlite::Error::FromSqlConversionFailure(
                    4,
                    rusqlite::types::Type::Text,
                    Box::new(e),
                )
            })?;
        data.insert("tower_id".into(), tower_id.into());
        data_json = serde_json::Value::Object(data).to_string();
    }
    let data = parse_server_event_data(event_type, &data_json).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(4, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(ServerEvent {
        id,
        event_type,
        tower_id,
        at,
        data,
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
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    event_type: EventType,
    tower_id: Option<String>,
    at: i64,
    data: ServerEventData,
) -> Result<ServerEvent, StoreError> {
    let data_json = serde_json::to_string(&data).map_err(internal)?;
    tx.execute(
        "INSERT INTO events (event_type, tower_id, at, data_json)
         VALUES (?1, ?2, ?3, CASE WHEN ?5 THEN json_remove(?4, '$.tower_id') ELSE ?4 END)",
        params![
            event_type.as_str(),
            tower_id,
            at,
            data_json,
            payload_uses_header_tower(event_type)
        ],
    )
    .map_err(internal)?;
    let id = tx.last_insert_rowid();
    prune_events_tx(tx, cfg, at)?;
    Ok(ServerEvent {
        id,
        event_type,
        tower_id,
        at,
        data,
    })
}

pub(crate) fn prune_events_tx(
    tx: &Transaction<'_>,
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
