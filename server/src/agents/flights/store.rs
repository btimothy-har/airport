use crate::agents::flights::contract::{
    FlightEffort, FlightEventData, FlightRecord, PlaceRef, WorkingCopyRecord,
};
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::store::{Store, StoreError, insert_event_tx, now_ms};
use rusqlite::{OptionalExtension, params};
use tokio::sync::broadcast;

const PRODUCT_WORDS: &[&str] = &["tower", "airport", "flight", "controller", "ticket"];

fn internal(e: impl std::fmt::Display) -> StoreError {
    StoreError::Internal(e.to_string())
}

fn is_valid_flight_id(id: &str) -> bool {
    let bytes = id.as_bytes();
    if bytes.is_empty() || bytes.len() > 24 {
        return false;
    }
    if !bytes[0].is_ascii_lowercase() {
        return false;
    }
    if !bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
    {
        return false;
    }
    !PRODUCT_WORDS.contains(&id)
}

fn effort_to_str(e: FlightEffort) -> &'static str {
    match e {
        FlightEffort::Lo => "lo",
        FlightEffort::Med => "med",
        FlightEffort::Hi => "hi",
    }
}

fn str_to_effort(s: &str) -> rusqlite::Result<FlightEffort> {
    match s {
        "lo" => Ok(FlightEffort::Lo),
        "med" => Ok(FlightEffort::Med),
        "hi" => Ok(FlightEffort::Hi),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "effort".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn row_to_flight(r: &rusqlite::Row<'_>) -> rusqlite::Result<FlightRecord> {
    let repo_s: String = r.get(3)?;
    let repo: PlaceRef = serde_json::from_str(&repo_s).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(3, rusqlite::types::Type::Text, Box::new(e))
    })?;
    let effort = r
        .get::<_, Option<String>>(4)?
        .map(|s| str_to_effort(&s))
        .transpose()?;
    let copy_s: String = r.get(7)?;
    let copy: WorkingCopyRecord = serde_json::from_str(&copy_s).map_err(|e| {
        rusqlite::Error::FromSqlConversionFailure(7, rusqlite::types::Type::Text, Box::new(e))
    })?;
    Ok(FlightRecord {
        id: r.get(0)?,
        title: r.get(1)?,
        charter: r.get(2)?,
        repo,
        effort,
        terminal: r.get(5)?,
        launched: r.get(6)?,
        copy,
    })
}

fn tower_exists(conn: &rusqlite::Connection, tower_id: &str) -> Result<bool, StoreError> {
    conn.query_row(
        "SELECT 1 FROM towers WHERE id = ?1",
        params![tower_id],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .map(|v| v.is_some())
    .map_err(internal)
}

pub fn list_flights(
    store: &Store,
    tower_id: &str,
) -> Result<Option<Vec<FlightRecord>>, StoreError> {
    store.with_conn(|conn| {
        if !tower_exists(conn, tower_id)? {
            return Ok(None);
        }
        let mut stmt = conn
            .prepare(
                "SELECT id, title, charter, repo_json, effort, terminal, launched, copy_json
                 FROM flights WHERE tower_id = ?1 ORDER BY launched ASC, id ASC",
            )
            .map_err(internal)?;
        let rows = stmt
            .query_map(params![tower_id], row_to_flight)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(Some(rows))
    })
}

pub fn upsert_flight(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    flight_id: &str,
    req: FlightRecord,
) -> Result<Option<FlightRecord>, StoreError> {
    if req.id != flight_id {
        return Err(StoreError::BadRequest(
            "flight id in body must match path".into(),
        ));
    }
    if !is_valid_flight_id(flight_id) {
        return Err(StoreError::BadRequest(format!(
            "invalid flight id '{flight_id}'"
        )));
    }
    if req.title.trim().is_empty()
        || req.charter.trim().is_empty()
        || req.terminal.trim().is_empty()
        || req.repo.key.trim().is_empty()
        || req.repo.label.trim().is_empty()
        || req.repo.main.trim().is_empty()
        || req.copy.path.trim().is_empty()
        || req.copy.branch.trim().is_empty()
        || req.copy.base.trim().is_empty()
    {
        return Err(StoreError::BadRequest(
            "flight title, charter, terminal, repo, and copy fields must be non-empty".into(),
        ));
    }
    let repo_json = serde_json::to_string(&req.repo).map_err(internal)?;
    let copy_json = serde_json::to_string(&req.copy).map_err(internal)?;
    let effort_str = req.effort.map(effort_to_str);
    let cfg = store.cfg();
    let at = now_ms();

    store.with_conn(|conn| {
        if !tower_exists(conn, tower_id)? {
            return Ok(None);
        }
        let tx = conn.transaction().map_err(internal)?;
        tx.execute(
            "INSERT INTO flights (tower_id, id, title, charter, repo_json, effort, terminal, launched, copy_json)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT (tower_id, id) DO UPDATE SET
                 title = excluded.title,
                 charter = excluded.charter,
                 repo_json = excluded.repo_json,
                 effort = excluded.effort,
                 terminal = excluded.terminal,
                 launched = excluded.launched,
                 copy_json = excluded.copy_json",
            params![
                tower_id,
                req.id,
                req.title,
                req.charter,
                repo_json,
                effort_str,
                req.terminal,
                req.launched,
                copy_json,
            ],
        )
        .map_err(internal)?;
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::FlightUpdated,
            Some(tower_id.to_string()),
            at,
            ServerEventData::FlightUpdated(FlightEventData {
                tower_id: tower_id.to_string(),
                flight_id: flight_id.to_string(),
                removed: false,
            }),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(Some(req))
    })
}

pub fn delete_flight(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    flight_id: &str,
) -> Result<bool, StoreError> {
    let cfg = store.cfg();
    let at = now_ms();
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let changed = tx
            .execute(
                "DELETE FROM flights WHERE tower_id = ?1 AND id = ?2",
                params![tower_id, flight_id],
            )
            .map_err(internal)?;
        if changed == 0 {
            return Ok(false);
        }
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::FlightUpdated,
            Some(tower_id.to_string()),
            at,
            ServerEventData::FlightUpdated(FlightEventData {
                tower_id: tower_id.to_string(),
                flight_id: flight_id.to_string(),
                removed: true,
            }),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(true)
    })
}
