use crate::agents::flights::contract::{
    FlightEffort, FlightEventData, FlightRecord, PlaceRef, WorkingCopyRecord,
};
use crate::agents::towers::store::require_tower;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::identifiers::validate_agent_identifier;
use crate::store::{Store, StoreError, insert_event_tx, internal, now_ms};
use rusqlite::params;
use tokio::sync::broadcast;

const PRODUCT_WORDS: &[&str] = &["tower", "airport", "flight", "controller", "ticket"];
const MAX_TITLE_CHARS: usize = 80;
const MAX_CHARTER_CHARS: usize = 8000;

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

pub(crate) fn list_flights_conn(
    conn: &rusqlite::Connection,
    tower_id: &str,
) -> Result<Vec<FlightRecord>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT id, title, charter, repo_json, effort, terminal, launched, copy_json
             FROM flights WHERE tower_id = ?1 ORDER BY launched ASC, id ASC",
        )
        .map_err(internal)?;
    stmt.query_map(params![tower_id], row_to_flight)
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)
}

pub fn list_flights(store: &Store, tower_id: &str) -> Result<Vec<FlightRecord>, StoreError> {
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        list_flights_conn(conn, tower_id)
    })
}

pub fn upsert_flight(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    flight_id: &str,
    req: FlightRecord,
) -> Result<FlightRecord, StoreError> {
    validate_agent_identifier("tower id", tower_id).map_err(StoreError::BadRequest)?;
    validate_agent_identifier("flight id", flight_id).map_err(StoreError::BadRequest)?;
    validate_agent_identifier("flight id", &req.id).map_err(StoreError::BadRequest)?;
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
    let title_trimmed = req.title.trim();
    if title_trimmed.is_empty()
        || title_trimmed.contains('\n')
        || title_trimmed.contains('\r')
        || title_trimmed.chars().count() > MAX_TITLE_CHARS
    {
        return Err(StoreError::BadRequest(format!(
            "flight title must be one line of 1 to {MAX_TITLE_CHARS} characters"
        )));
    }
    let charter_trimmed = req.charter.trim();
    if charter_trimmed.is_empty() || charter_trimmed.chars().count() > MAX_CHARTER_CHARS {
        return Err(StoreError::BadRequest(format!(
            "flight charter must be 1 to {MAX_CHARTER_CHARS} characters"
        )));
    }
    if req.repo.folder == Some(true) {
        return Err(StoreError::BadRequest(
            "flight repo cannot be a folder place".into(),
        ));
    }
    if req.terminal.trim().is_empty()
        || req.repo.key.trim().is_empty()
        || req.repo.label.trim().is_empty()
        || req.repo.main.trim().is_empty()
        || req.copy.path.trim().is_empty()
        || req.copy.branch.trim().is_empty()
        || req.copy.base.trim().is_empty()
    {
        return Err(StoreError::BadRequest(
            "flight terminal, repo, and copy fields must be non-empty".into(),
        ));
    }
    let repo_json = serde_json::to_string(&req.repo).map_err(internal)?;
    let copy_json = serde_json::to_string(&req.copy).map_err(internal)?;
    let effort_str = req.effort.map(effort_to_str);
    let cfg = store.cfg();
    let at = now_ms();

    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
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
        Ok(req)
    })
}

pub fn delete_flight(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    flight_id: &str,
) -> Result<(), StoreError> {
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
            return Err(StoreError::NotFound(format!(
                "flight '{flight_id}' not found in tower '{tower_id}'"
            )));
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
        Ok(())
    })
}
