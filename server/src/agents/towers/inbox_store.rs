use crate::agents::flights::{
    ConditionEntry, FlightCondition, InboxCondition, InboxConditionEntry,
};
use crate::agents::identities::store::{controller_agent_id_conn, ensure_controller_agent_tx};
use crate::agents::towers::contract::{
    ControllerInboxResponse, ControllerState, InboxUnreadCounts, MarkInboxReadRequest,
    UpdateControllerStateRequest,
};
use crate::agents::towers::store::{ClockConfig, evaluate_flight_conditions, require_tower};
use crate::messages::store::{newest_message_id, unread_controller_messages};
use crate::store::{Store, StoreError, internal, now_ms};
use crate::tickets::news::{controller_news, newest_update_id};
use airport_protocol::AgentId;
use rusqlite::{Connection, OptionalExtension, params};

const DEFAULT_WATCH_SECONDS: i64 = 30;
const MAX_WATCH_SECONDS: i64 = 86_400;

const CONDITIONS: &[(&str, InboxCondition, FlightCondition)] = &[
    ("ended", InboxCondition::Ended, FlightCondition::Ended),
    ("blocked", InboxCondition::Blocked, FlightCondition::Blocked),
    ("error", InboxCondition::Error, FlightCondition::Error),
    (
        "unregistered",
        InboxCondition::Unregistered,
        FlightCondition::Unregistered,
    ),
    ("held", InboxCondition::Held, FlightCondition::Held),
    ("idle", InboxCondition::Idle, FlightCondition::Idle),
];

fn inbox_condition_to_str(c: InboxCondition) -> &'static str {
    CONDITIONS
        .iter()
        .find(|(_, ic, _)| *ic == c)
        .map_or("idle", |(s, _, _)| *s)
}

fn str_to_inbox_condition(s: &str) -> Option<InboxCondition> {
    CONDITIONS
        .iter()
        .find(|(k, _, _)| *k == s)
        .map(|(_, ic, _)| *ic)
}

fn inbox_to_flight_condition(c: InboxCondition) -> FlightCondition {
    CONDITIONS
        .iter()
        .find(|(_, ic, _)| *ic == c)
        .map_or(FlightCondition::Idle, |(_, _, fc)| *fc)
}

fn validate_inbox_condition_entry(entry: &InboxConditionEntry) -> Result<(), StoreError> {
    if entry.flight_terminal.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "flight_terminal must be non-empty".into(),
        ));
    }
    if let Some(n) = entry.hold_number {
        if entry.condition != InboxCondition::Held {
            return Err(StoreError::BadRequest(
                "hold_number is only allowed when condition is 'held'".into(),
            ));
        }
        if n < 1 {
            return Err(StoreError::BadRequest(
                "hold_number must be 1 or greater".into(),
            ));
        }
    }
    Ok(())
}

fn tower_inbox_meta(
    conn: &Connection,
    tower_id: &str,
) -> Result<(String, Option<i64>), StoreError> {
    conn.query_row(
        "SELECT place_key, created_log_cursor FROM towers WHERE id = ?1",
        params![tower_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )
    .optional()
    .map_err(internal)?
    .ok_or_else(|| StoreError::NotFound(format!("tower '{tower_id}' not found")))
}

fn read_inbox_row(
    conn: &Connection,
    agent_id: &AgentId,
) -> Result<(Option<i64>, i64, i64), StoreError> {
    Ok(conn
        .query_row(
            "SELECT watch_seconds, ticket_update_cursor, message_cursor
             FROM controller_inbox WHERE agent_id = ?1",
            params![agent_id.as_str()],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(internal)?
        .unwrap_or((None, 0, 0)))
}

fn resolve_flight_id_for_ft(
    conn: &Connection,
    tower_id: &str,
    flight_terminal: &str,
) -> Result<Option<String>, StoreError> {
    let Some((callsign, terminal)) = flight_terminal.split_once('@') else {
        return Ok(None);
    };
    conn.query_row(
        "SELECT f.id
         FROM flights f
         JOIN flight_state fs ON fs.flight_id = f.id AND fs.status = 'open'
         JOIN agents a ON a.flight_id = f.id AND a.kind = 'pilot'
         JOIN agent_state ast ON ast.agent_id = a.id
         WHERE f.tower_id = ?1 AND f.callsign = ?2 AND ast.terminal = ?3",
        params![tower_id, callsign, terminal],
        |r| r.get(0),
    )
    .optional()
    .map_err(internal)
}

type AckRow = (String, String, InboxCondition, Option<i64>);

fn read_ack_rows(
    conn: &Connection,
    controller_agent_id: &AgentId,
) -> Result<Vec<AckRow>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT cca.flight_id, f.callsign || '@' || COALESCE(ast.terminal, ''), cca.condition, cca.hold_number
             FROM controller_condition_acks cca
             JOIN flights f ON f.id = cca.flight_id
             JOIN agents pa ON pa.flight_id = f.id AND pa.kind = 'pilot'
             JOIN agent_state ast ON ast.agent_id = pa.id
             WHERE cca.agent_id = ?1
             ORDER BY f.callsign ASC, ast.terminal ASC, cca.condition ASC",
        )
        .map_err(internal)?;
    stmt.query_map(params![controller_agent_id.as_str()], |r| {
        let cond_s: String = r.get(2)?;
        let cond = str_to_inbox_condition(&cond_s).ok_or_else(|| {
            rusqlite::Error::InvalidColumnType(2, "condition".into(), rusqlite::types::Type::Text)
        })?;
        Ok((r.get(0)?, r.get(1)?, cond, r.get(3)?))
    })
    .map_err(internal)?
    .collect::<Result<Vec<_>, _>>()
    .map_err(internal)
}

fn read_controller_state(conn: &Connection, tower_id: &str) -> Result<ControllerState, StoreError> {
    let Some(agent_id) = controller_agent_id_conn(conn, tower_id)? else {
        return Ok(ControllerState {
            tower_id: tower_id.to_string(),
            watch_seconds: DEFAULT_WATCH_SECONDS,
            log_cursor: 0,
            message_cursor: 0,
            conditions: Vec::new(),
        });
    };
    let (watch, log_cursor, message_cursor) = read_inbox_row(conn, &agent_id)?;
    let conditions = read_ack_rows(conn, &agent_id)?
        .into_iter()
        .map(
            |(flight_id, flight_terminal, cond, hold_number)| ConditionEntry {
                flight_id: Some(airport_protocol::FlightId::new(flight_id)),
                flight_terminal,
                condition: inbox_to_flight_condition(cond),
                hold_number,
            },
        )
        .collect();
    Ok(ControllerState {
        tower_id: tower_id.to_string(),
        watch_seconds: watch.unwrap_or(DEFAULT_WATCH_SECONDS),
        log_cursor,
        message_cursor,
        conditions,
    })
}

pub fn get_controller_state(store: &Store, tower_id: &str) -> Result<ControllerState, StoreError> {
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        read_controller_state(conn, tower_id)
    })
}

pub fn update_controller_state(
    store: &Store,
    tower_id: &str,
    req: UpdateControllerStateRequest,
) -> Result<ControllerState, StoreError> {
    if let Some(secs) = req.watch_seconds
        && !(0..=MAX_WATCH_SECONDS).contains(&secs)
    {
        return Err(StoreError::BadRequest(format!(
            "watch_seconds must be between 0 and {MAX_WATCH_SECONDS}"
        )));
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        require_tower(&tx, tower_id)?;
        let agent_id = ensure_controller_agent_tx(&tx, tower_id, None, None, now_ms())?;
        if let Some(secs) = req.watch_seconds {
            tx.execute(
                "INSERT INTO controller_inbox (agent_id, watch_seconds) VALUES (?1, ?2)
                 ON CONFLICT (agent_id) DO UPDATE SET watch_seconds = excluded.watch_seconds",
                params![agent_id.as_str(), secs],
            )
            .map_err(internal)?;
        }
        let state = read_controller_state(&tx, tower_id)?;
        tx.commit().map_err(internal)?;
        Ok(state)
    })
}

/// Compute unread server-owned flight conditions for one tower without touching tickets or messages.
pub(crate) fn unread_conditions_conn(
    conn: &Connection,
    tower_id: &str,
    place_key: &str,
    clock: ClockConfig,
    herdr: &crate::machine::HerdrFeed,
) -> Result<Vec<InboxConditionEntry>, StoreError> {
    let acked: Vec<(String, InboxCondition, Option<i64>)> =
        match controller_agent_id_conn(conn, tower_id)? {
            Some(agent_id) => read_ack_rows(conn, &agent_id)?
                .into_iter()
                .map(|(flight_id, _, condition, hold_number)| (flight_id, condition, hold_number))
                .collect(),
            None => Vec::new(),
        };
    Ok(
        evaluate_flight_conditions(conn, tower_id, place_key, clock, herdr, now_ms())?
            .into_iter()
            .filter(|c| {
                let key = (
                    c.flight_id
                        .as_ref()
                        .map(|f| f.as_str().to_string())
                        .unwrap_or_default(),
                    c.condition,
                    c.hold_number,
                );
                !acked.contains(&key)
            })
            .collect(),
    )
}

/// Compute the controller inbox from a connection without writing anything to SQLite.
pub(crate) fn read_inbox_conn(
    conn: &Connection,
    tower_id: &str,
    clock: ClockConfig,
    herdr: &crate::machine::HerdrFeed,
) -> Result<ControllerInboxResponse, StoreError> {
    let (tower_place, created_log_cursor) = tower_inbox_meta(conn, tower_id)?;
    let controller_agent_id = controller_agent_id_conn(conn, tower_id)?;
    let (_, existing_cursor, existing_msg) = match &controller_agent_id {
        Some(agent_id) => read_inbox_row(conn, agent_id)?,
        None => (None, 0, 0),
    };
    let newest = newest_update_id(conn)?;
    let effective_cursor = if existing_cursor > 0 {
        Some(existing_cursor.max(created_log_cursor.unwrap_or(0)))
    } else {
        created_log_cursor
    };
    let (updates, cursor) = match effective_cursor {
        None => (Vec::new(), newest),
        Some(after) => (
            controller_news(conn, tower_id, &tower_place, after)?,
            after.max(newest),
        ),
    };
    let messages = match &controller_agent_id {
        Some(agent_id) => unread_controller_messages(conn, tower_id, agent_id, existing_msg)?,
        None => Vec::new(),
    };
    let message_cursor = existing_msg.max(messages.last().map(|m| m.id).unwrap_or(0));
    let conditions = unread_conditions_conn(conn, tower_id, &tower_place, clock, herdr)?;
    let counts = InboxUnreadCounts {
        total: updates.len() + messages.len() + conditions.len(),
        updates: updates.len(),
        messages: messages.len(),
        conditions: conditions.len(),
    };
    Ok(ControllerInboxResponse {
        counts,
        updates,
        messages,
        conditions,
        cursor,
        message_cursor,
        status: None,
    })
}

pub fn mark_inbox_read(
    store: &Store,
    tower_id: &str,
    clock: ClockConfig,
    herdr: &crate::machine::HerdrFeed,
    req: MarkInboxReadRequest,
) -> Result<InboxUnreadCounts, StoreError> {
    if req.cursor.is_some_and(|c| c < 0) {
        return Err(StoreError::BadRequest("cursor must be 0 or greater".into()));
    }
    if req.message_cursor.is_some_and(|mc| mc < 0) {
        return Err(StoreError::BadRequest(
            "message_cursor must be 0 or greater".into(),
        ));
    }
    for entry in req.conditions.iter().chain(req.cleared_conditions.iter()) {
        validate_inbox_condition_entry(entry)?;
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let (tower_place, created_log_cursor) = tower_inbox_meta(&tx, tower_id)?;
        let agent_id = ensure_controller_agent_tx(&tx, tower_id, None, None, now_ms())?;
        let newest_update = newest_update_id(&tx)?;
        let clamped_cursor = req.cursor.map(|c| c.min(newest_update));
        let newest_message = newest_message_id(&tx, tower_id)?;
        let clamped_msg = req.message_cursor.map(|mc| mc.min(newest_message));
        if clamped_cursor.is_some() || clamped_msg.is_some() {
            let init_log = clamped_cursor.unwrap_or(0).max(created_log_cursor.unwrap_or(0));
            tx.execute(
                "INSERT INTO controller_inbox (agent_id, ticket_update_cursor, message_cursor)
                 VALUES (?1, ?2, ?3)
                 ON CONFLICT (agent_id) DO UPDATE SET
                     ticket_update_cursor = CASE WHEN ?4 IS NULL THEN ticket_update_cursor
                         ELSE MAX(ticket_update_cursor, COALESCE(?5, 0), ?4) END,
                     message_cursor = CASE WHEN ?6 IS NULL THEN message_cursor
                         ELSE MAX(message_cursor, ?6) END",
                params![agent_id.as_str(), init_log, clamped_msg.unwrap_or(0), clamped_cursor, created_log_cursor, clamped_msg],
            )
            .map_err(internal)?;
        }
        if !req.conditions.is_empty() {
            let current = evaluate_flight_conditions(&tx, tower_id, &tower_place, clock, herdr, now_ms())?;
            for entry in &req.conditions {
                let target_fid = match &entry.flight_id {
                    Some(fid) => Some(fid.as_str().to_string()),
                    None => resolve_flight_id_for_ft(&tx, tower_id, &entry.flight_terminal)?,
                };
                let Some(flight_id) = target_fid else {
                    continue;
                };
                let matches_current = current.iter().any(|c| {
                    c.flight_id.as_ref().map(|f| f.as_str()) == Some(flight_id.as_str())
                        && c.condition == entry.condition
                        && c.hold_number == entry.hold_number
                });
                if matches_current {
                    tx.execute(
                        "INSERT OR REPLACE INTO controller_condition_acks (agent_id, flight_id, condition, hold_number)
                         VALUES (?1, ?2, ?3, ?4)",
                        params![agent_id.as_str(), flight_id, inbox_condition_to_str(entry.condition), entry.hold_number],
                    )
                    .map_err(internal)?;
                }
            }
        }
        for entry in &req.cleared_conditions {
            let target_fid = match &entry.flight_id {
                Some(fid) => Some(fid.as_str().to_string()),
                None => resolve_flight_id_for_ft(&tx, tower_id, &entry.flight_terminal)?,
            };
            if let Some(flight_id) = target_fid {
                tx.execute(
                    "DELETE FROM controller_condition_acks
                     WHERE agent_id = ?1 AND flight_id = ?2 AND condition = ?3 AND hold_number IS ?4",
                    params![agent_id.as_str(), flight_id, inbox_condition_to_str(entry.condition), entry.hold_number],
                )
                .map_err(internal)?;
            }
        }
        let counts = read_inbox_conn(&tx, tower_id, clock, herdr)?.counts;
        tx.commit().map_err(internal)?;
        Ok(counts)
    })
}
