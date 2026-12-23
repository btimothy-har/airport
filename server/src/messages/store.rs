use crate::agents::towers::store::require_tower;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::messages::contract::{DirectMessage, MessageEventData, MessageSenderKind};
use crate::events::insert_event_tx;
use crate::store::{Store, StoreConfig, StoreError, internal, now_ms};
use crate::text::{MAX_TEXT, scrub_output};
use rusqlite::{Connection, Transaction, params};
use tokio::sync::broadcast;

pub const MESSAGES_DDL: &str = "
CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE,
    sender_kind TEXT NOT NULL CHECK (sender_kind IN ('controller', 'pilot', 'program')),
    sender TEXT,
    recipient TEXT NOT NULL,
    text TEXT NOT NULL,
    at INTEGER NOT NULL,
    CHECK (
        (sender_kind = 'program' AND sender IS NULL)
        OR (sender_kind IN ('controller', 'pilot') AND sender IS NOT NULL)
    )
);
CREATE INDEX IF NOT EXISTS idx_messages_tower ON messages (tower_id, id);
CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages (tower_id, recipient, id);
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

fn row_to_message(r: &rusqlite::Row<'_>) -> rusqlite::Result<DirectMessage> {
    Ok(DirectMessage {
        id: r.get(0)?,
        tower_id: r.get(1)?,
        sender_kind: str_to_sender_kind(&r.get::<_, String>(2)?)?,
        sender: r.get(3)?,
        recipient: r.get(4)?,
        text: scrub_output(&r.get::<_, String>(5)?),
        at: r.get(6)?,
    })
}

pub struct NewMessage<'a> {
    pub tower_id: &'a str,
    pub sender_kind: MessageSenderKind,
    pub sender: Option<&'a str>,
    pub recipient: &'a str,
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
    if (msg.sender_kind == MessageSenderKind::Program) != msg.sender.is_none() {
        return Err(StoreError::BadRequest(
            "program messages must omit sender; controller and pilot messages must include sender"
                .into(),
        ));
    }
    if msg.sender.is_some_and(|s| s.trim().is_empty()) {
        return Err(StoreError::BadRequest("sender must be non-empty".into()));
    }
    if msg.recipient.trim().is_empty() {
        return Err(StoreError::BadRequest("recipient must be non-empty".into()));
    }
    require_tower(tx, msg.tower_id)?;
    tx.execute(
        "INSERT INTO messages (tower_id, sender_kind, sender, recipient, text, at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            msg.tower_id,
            sender_kind_to_str(msg.sender_kind),
            msg.sender,
            msg.recipient,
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
            sender: msg.sender.map(str::to_string),
            recipient: msg.recipient.to_string(),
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
    sender: Option<&str>,
    recipient: &str,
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
                sender,
                recipient,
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
    after_id: i64,
) -> Result<Vec<DirectMessage>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT id, tower_id, sender_kind, sender, recipient, text, at
             FROM messages
             WHERE tower_id = ?1
               AND recipient = 'controller'
               AND sender_kind IN ('pilot', 'program')
               AND id > ?2
             ORDER BY id ASC",
        )
        .map_err(internal)?;
    stmt.query_map(params![tower_id, after_id], row_to_message)
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)
}

pub(crate) fn newest_message_id(conn: &Connection, tower_id: &str) -> Result<i64, StoreError> {
    conn.query_row(
        "SELECT COALESCE(MAX(id), 0) FROM messages WHERE tower_id = ?1",
        params![tower_id],
        |r| r.get(0),
    )
    .map_err(internal)
}

#[cfg(test)]
#[path = "store_tests.rs"]
mod tests;
