use crate::agents::towers::store::require_tower;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::messages::contract::{DirectMessage, MessageEventData, MessageSenderKind};
use crate::store::{Store, StoreConfig, StoreError, insert_event_tx, internal, now_ms};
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
mod tests {
    use super::*;
    use crate::agents::towers::contract::CreateTowerRequest;
    use crate::store::StoreConfig;
    use std::fs;

    fn test_store(
        label: &str,
    ) -> (
        std::path::PathBuf,
        Store,
        broadcast::Sender<ServerEvent>,
        String,
    ) {
        let home = std::env::temp_dir().join(format!(
            "airport-messages-{label}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        fs::create_dir_all(&home).unwrap();
        let store =
            Store::open_for_test(&home.join("airport.db"), &home, StoreConfig::default()).unwrap();
        let (events_tx, _) = broadcast::channel(32);
        let tower = store
            .create_tower(
                CreateTowerRequest {
                    place_key: "/tmp/repo".into(),
                    place_path: "/tmp/repo".into(),
                    repo_label: None,
                    controller_terminal_key: Some("controller:tw".into()),
                    workspace_id: None,
                },
                &events_tx,
            )
            .unwrap();
        (home, store, events_tx, tower.id)
    }

    #[test]
    fn schema_enforces_sender_kind_and_sender_nullability() {
        let (home, store, _tx, tower_id) = test_store("schema");
        store
            .with_conn(|conn| {
                assert!(
                    conn.execute(
                        "INSERT INTO messages (tower_id, sender_kind, sender, recipient, text, at)
                         VALUES (?1, 'program', 'airport', 'controller', 'hi', 1)",
                        params![tower_id],
                    )
                    .is_err()
                );
                assert!(
                    conn.execute(
                        "INSERT INTO messages (tower_id, sender_kind, sender, recipient, text, at)
                         VALUES (?1, 'pilot', NULL, 'controller', 'hi', 1)",
                        params![tower_id],
                    )
                    .is_err()
                );
                assert!(
                    conn.execute(
                        "INSERT INTO messages (tower_id, sender_kind, sender, recipient, text, at)
                         VALUES (?1, 'unknown', 'x', 'controller', 'hi', 1)",
                        params![tower_id],
                    )
                    .is_err()
                );
                Ok(())
            })
            .unwrap();
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn insert_unread_filtering_and_newest_message_id() {
        let (home, store, events_tx, tower_id) = test_store("crud");
        let mut rx = events_tx.subscribe();

        assert_eq!(
            store
                .with_conn(|conn| newest_message_id(conn, &tower_id))
                .unwrap(),
            0
        );

        // Validation guards
        assert!(matches!(
            insert_message(
                &store,
                &events_tx,
                &tower_id,
                MessageSenderKind::Pilot,
                Some("owl-1"),
                "controller",
                "",
            ),
            Err(StoreError::BadRequest(_))
        ));
        assert!(matches!(
            insert_message(
                &store,
                &events_tx,
                &tower_id,
                MessageSenderKind::Controller,
                Some("controller"),
                "owl-1",
                "",
            ),
            Err(StoreError::BadRequest(_))
        ));
        assert!(matches!(
            insert_message(
                &store,
                &events_tx,
                &tower_id,
                MessageSenderKind::Pilot,
                Some("owl-1"),
                "controller",
                &"a".repeat(MAX_TEXT + 1),
            ),
            Err(StoreError::BadRequest(_))
        ));
        assert!(matches!(
            insert_message(
                &store,
                &events_tx,
                &tower_id,
                MessageSenderKind::Program,
                None,
                "controller",
                &"a".repeat(MAX_TEXT + 1),
            ),
            Err(StoreError::BadRequest(_))
        ));
        assert!(matches!(
            insert_message(
                &store,
                &events_tx,
                &tower_id,
                MessageSenderKind::Program,
                Some("airport"),
                "controller",
                "notice",
            ),
            Err(StoreError::BadRequest(_))
        ));
        assert!(matches!(
            insert_message(
                &store,
                &events_tx,
                &tower_id,
                MessageSenderKind::Pilot,
                None,
                "controller",
                "hi",
            ),
            Err(StoreError::BadRequest(_))
        ));

        // 1. Pilot -> controller (appears in inbox)
        let m1 = insert_message(
            &store,
            &events_tx,
            &tower_id,
            MessageSenderKind::Pilot,
            Some("owl-1"),
            "controller",
            "hello\u{202E}world",
        )
        .unwrap();
        assert_eq!(m1.text, "hello\u{FFFD}world");

        // 2. Controller -> pilot with leading/trailing spaces preserved verbatim in DB (excluded from inbox)
        let m2 = insert_message(
            &store,
            &events_tx,
            &tower_id,
            MessageSenderKind::Controller,
            Some("controller"),
            "owl-1",
            "  ship it  ",
        )
        .unwrap();
        assert_eq!(m2.text, "  ship it  ");

        // 3. Pilot -> pilot (excluded from inbox)
        let m3 = insert_message(
            &store,
            &events_tx,
            &tower_id,
            MessageSenderKind::Pilot,
            Some("owl-1"),
            "hawk-2",
            "contract ready",
        )
        .unwrap();

        // 4. Program -> controller (appears in inbox with sender == None)
        let m4 = insert_message(
            &store,
            &events_tx,
            &tower_id,
            MessageSenderKind::Program,
            None,
            "controller",
            "Flight owl-1: size notice",
        )
        .unwrap();
        assert_eq!(m4.sender, None);

        // Verify stored raw text for m2 is untrimmed
        let raw_m2: String = store
            .with_conn(|conn| {
                conn.query_row("SELECT text FROM messages WHERE id = ?1", [m2.id], |r| {
                    r.get(0)
                })
                .map_err(internal)
            })
            .unwrap();
        assert_eq!(raw_m2, "  ship it  ");

        // Verify newest_message_id includes all tower messages
        assert_eq!(
            store
                .with_conn(|conn| newest_message_id(conn, &tower_id))
                .unwrap(),
            m4.id
        );

        // Verify unread_controller_messages filters and orders properly
        let unread_all = store
            .with_conn(|conn| unread_controller_messages(conn, &tower_id, 0))
            .unwrap();
        assert_eq!(unread_all.len(), 2);
        assert_eq!(unread_all[0].id, m1.id);
        assert_eq!(unread_all[0].sender_kind, MessageSenderKind::Pilot);
        assert_eq!(unread_all[0].sender.as_deref(), Some("owl-1"));
        assert_eq!(unread_all[0].text, "hello\u{FFFD}world");
        assert_eq!(unread_all[1].id, m4.id);
        assert_eq!(unread_all[1].sender_kind, MessageSenderKind::Program);
        assert_eq!(unread_all[1].sender, None);

        let unread_after_m1 = store
            .with_conn(|conn| unread_controller_messages(conn, &tower_id, m1.id))
            .unwrap();
        assert_eq!(unread_after_m1.len(), 1);
        assert_eq!(unread_after_m1[0].id, m4.id);

        // Verify broadcast events
        let mut received = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            if ev.event_type == EventType::MessageCreated {
                received.push(ev);
            }
        }
        assert_eq!(received.len(), 4);
        assert!(matches!(
            &received[0].data,
            ServerEventData::MessageCreated(d) if d.message_id == m1.id && d.sender_kind == MessageSenderKind::Pilot
        ));
        assert!(matches!(
            &received[1].data,
            ServerEventData::MessageCreated(d) if d.message_id == m2.id && d.sender_kind == MessageSenderKind::Controller
        ));
        assert!(matches!(
            &received[2].data,
            ServerEventData::MessageCreated(d) if d.message_id == m3.id && d.sender_kind == MessageSenderKind::Pilot
        ));
        assert!(matches!(
            &received[3].data,
            ServerEventData::MessageCreated(d) if d.message_id == m4.id && d.sender_kind == MessageSenderKind::Program
        ));

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn controller_messages_have_no_length_limit() {
        let (home, store, events_tx, tower_id) = test_store("controller-long");
        let long_text = "a".repeat(MAX_TEXT + 2_000);
        let msg = insert_message(
            &store,
            &events_tx,
            &tower_id,
            MessageSenderKind::Controller,
            Some("controller"),
            "owl-1",
            &long_text,
        )
        .unwrap();
        assert_eq!(msg.text, long_text);
        let stored: String = store
            .with_conn(|conn| {
                conn.query_row("SELECT text FROM messages WHERE id = ?1", [msg.id], |r| {
                    r.get(0)
                })
                .map_err(internal)
            })
            .unwrap();
        assert_eq!(stored, long_text);
        let _ = fs::remove_dir_all(&home);
    }
}
