use crate::agents::towers::store::require_tower;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::events::insert_event_tx;
use crate::messages::contract::{DirectMessage, MessageEventData, MessageSenderKind};
use crate::store::{Store, StoreConfig, StoreError, internal, now_ms};
use crate::text::{MAX_TEXT, scrub_output};
use airport_protocol::{AgentId, AgentKind, FlightId};
use rusqlite::{Connection, Transaction, params};
use tokio::sync::broadcast;

pub const MESSAGES_DDL: &str = "
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_kind TEXT NOT NULL CHECK (sender_kind IN ('controller', 'pilot', 'program')),
    sender_agent_id TEXT REFERENCES agents(id) ON DELETE RESTRICT,
    recipient_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
    text TEXT NOT NULL,
    at INTEGER NOT NULL,
    CHECK (
        (sender_kind = 'program' AND sender_agent_id IS NULL)
        OR (sender_kind IN ('controller', 'pilot') AND sender_agent_id IS NOT NULL)
    )
);
CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages (recipient_agent_id, id);
";

fn sender_kind_to_str(k: MessageSenderKind) -> &'static str {
    match k {
        MessageSenderKind::Controller => "controller",
        MessageSenderKind::Pilot => "pilot",
        MessageSenderKind::Program => "program",
    }
}

fn str_to_sender_kind(s: &str) -> rusqlite::Result<MessageSenderKind> {
    match s {
        "controller" => Ok(MessageSenderKind::Controller),
        "pilot" => Ok(MessageSenderKind::Pilot),
        "program" => Ok(MessageSenderKind::Program),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "sender_kind".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn project_sender(sender_kind: MessageSenderKind, callsign: Option<String>) -> Option<String> {
    use crate::agents::identities::store::project_agent_sender;
    match sender_kind {
        MessageSenderKind::Program => None,
        MessageSenderKind::Controller => project_agent_sender(AgentKind::Controller, None),
        MessageSenderKind::Pilot => project_agent_sender(AgentKind::Pilot, callsign),
    }
}

fn row_to_message(r: &rusqlite::Row<'_>) -> rusqlite::Result<DirectMessage> {
    let sender_kind = str_to_sender_kind(&r.get::<_, String>(2)?)?;
    let sender_agent_id = r.get::<_, Option<String>>(3)?.map(AgentId::new);
    let callsign: Option<String> = r.get(4)?;
    Ok(DirectMessage {
        id: r.get(0)?,
        tower_id: r.get(1)?,
        sender_kind,
        sender_agent_id,
        sender_flight_id: r.get::<_, Option<String>>(8)?.map(FlightId::new),
        sender: project_sender(sender_kind, callsign),
        recipient_agent_id: AgentId::new(r.get::<_, String>(5)?),
        text: scrub_output(&r.get::<_, String>(6)?),
        at: r.get(7)?,
    })
}

pub struct NewMessage<'a> {
    pub tower_id: &'a str,
    pub sender_kind: MessageSenderKind,
    pub sender_agent_id: Option<&'a AgentId>,
    pub recipient_agent_id: &'a AgentId,
    pub text: &'a str,
    pub at: i64,
}

pub(crate) fn insert_message_tx(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    msg: NewMessage<'_>,
) -> Result<(DirectMessage, ServerEvent), StoreError> {
    if msg.text.is_empty() {
        return Err(StoreError::BadRequest(
            if msg.sender_kind == MessageSenderKind::Controller {
                "a message needs a non-empty text".into()
            } else {
                format!("a message needs a text of 1 to {MAX_TEXT} characters")
            },
        ));
    }
    if msg.sender_kind != MessageSenderKind::Controller && msg.text.chars().count() > MAX_TEXT {
        return Err(StoreError::BadRequest(format!(
            "a message needs a text of 1 to {MAX_TEXT} characters"
        )));
    }
    if (msg.sender_kind == MessageSenderKind::Program) != msg.sender_agent_id.is_none() {
        return Err(StoreError::BadRequest(
            "program messages must omit sender_agent_id; controller and pilot messages must include sender_agent_id"
                .into(),
        ));
    }
    if msg
        .sender_agent_id
        .is_some_and(|id| id.as_str().trim().is_empty())
    {
        return Err(StoreError::BadRequest(
            "sender_agent_id must be non-empty".into(),
        ));
    }
    if msg.recipient_agent_id.as_str().trim().is_empty() {
        return Err(StoreError::BadRequest(
            "recipient_agent_id must be non-empty".into(),
        ));
    }
    require_tower(tx, msg.tower_id)?;
    let _ = crate::agents::identities::store::load_agent_in_tower_conn(
        tx,
        msg.tower_id,
        msg.recipient_agent_id,
        "recipient",
    )?;
    let (sender_display, sender_flight_id) = match msg.sender_agent_id {
        Some(sid) => {
            let agent = crate::agents::identities::store::load_agent_in_tower_conn(
                tx,
                msg.tower_id,
                sid,
                "sender",
            )?;
            let expected_kind = match msg.sender_kind {
                MessageSenderKind::Controller => AgentKind::Controller,
                MessageSenderKind::Pilot => AgentKind::Pilot,
                MessageSenderKind::Program => unreachable!(),
            };
            if agent.kind != expected_kind {
                return Err(StoreError::BadRequest(
                    "sender_agent_id kind does not match sender_kind".into(),
                ));
            }
            (
                project_sender(msg.sender_kind, agent.callsign),
                agent.flight_id,
            )
        }
        None => (None, None),
    };
    tx.execute(
        "INSERT INTO messages (sender_kind, sender_agent_id, recipient_agent_id, text, at)
         VALUES (?1, ?2, ?3, ?4, ?5)",
        params![
            sender_kind_to_str(msg.sender_kind),
            msg.sender_agent_id.map(AgentId::as_str),
            msg.recipient_agent_id.as_str(),
            msg.text,
            msg.at,
        ],
    )
    .map_err(internal)?;
    let id = tx.last_insert_rowid();
    let event = insert_event_tx(
        tx,
        cfg,
        EventType::MessageCreated,
        Some(msg.tower_id.to_string()),
        msg.at,
        ServerEventData::MessageCreated(MessageEventData {
            message_id: id,
            tower_id: msg.tower_id.to_string(),
            sender_kind: msg.sender_kind,
        }),
    )?;
    Ok((
        DirectMessage {
            id,
            tower_id: msg.tower_id.to_string(),
            sender_kind: msg.sender_kind,
            sender_agent_id: msg.sender_agent_id.cloned(),
            sender_flight_id,
            sender: sender_display,
            recipient_agent_id: msg.recipient_agent_id.clone(),
            text: scrub_output(msg.text),
            at: msg.at,
        },
        event,
    ))
}

pub fn insert_message(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    sender_kind: MessageSenderKind,
    sender_agent_id: Option<&AgentId>,
    recipient_agent_id: &AgentId,
    text: &str,
) -> Result<DirectMessage, StoreError> {
    let cfg = store.cfg();
    let (message, event) = store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let res = insert_message_tx(
            &tx,
            cfg,
            NewMessage {
                tower_id,
                sender_kind,
                sender_agent_id,
                recipient_agent_id,
                text,
                at: now_ms(),
            },
        )?;
        tx.commit().map_err(internal)?;
        Ok(res)
    })?;
    let _ = events_tx.send(event);
    Ok(message)
}

pub(crate) fn unread_controller_messages(
    conn: &Connection,
    tower_id: &str,
    controller_agent_id: &AgentId,
    after_id: i64,
) -> Result<Vec<DirectMessage>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT m.id, ra.tower_id, m.sender_kind, m.sender_agent_id, f.callsign,
                    m.recipient_agent_id, m.text, m.at, sa.flight_id
             FROM messages m
             JOIN agents ra ON ra.id = m.recipient_agent_id
             LEFT JOIN agents sa ON sa.id = m.sender_agent_id
             LEFT JOIN flights f ON f.id = sa.flight_id
             WHERE ra.tower_id = ?1
               AND m.recipient_agent_id = ?2
               AND m.sender_kind IN ('pilot', 'program')
               AND m.id > ?3
             ORDER BY m.id ASC",
        )
        .map_err(internal)?;
    stmt.query_map(
        params![tower_id, controller_agent_id.as_str(), after_id],
        row_to_message,
    )
    .map_err(internal)?
    .collect::<Result<Vec<_>, _>>()
    .map_err(internal)
}

pub(crate) fn newest_message_id(conn: &Connection, tower_id: &str) -> Result<i64, StoreError> {
    conn.query_row(
        "SELECT COALESCE(MAX(m.id), 0)
         FROM messages m
         JOIN agents ra ON ra.id = m.recipient_agent_id
         WHERE ra.tower_id = ?1",
        params![tower_id],
        |r| r.get(0),
    )
    .map_err(internal)
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;
