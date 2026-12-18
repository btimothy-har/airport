use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::deliveries::DeliveryKind;
use crate::deliveries::store::{self as deliveries_store, CreateDeliveryInput};
use crate::message_board::contract::{
    CreateMessageBoardTopicRequest, MessageBoardAuthorKind, MessageBoardPost,
    MessageBoardPostEventData, MessageBoardTopicEventData, MessageBoardTopicSummary,
    MessageBoardTopicView, PostMessageBoardMessageRequest,
};
use crate::store::{Store, StoreError, insert_event_tx, now_ms};
use rusqlite::{Connection, OptionalExtension, Transaction, params};
use serde_json::json;
use std::collections::HashSet;
use tokio::sync::broadcast;

pub const MESSAGE_BOARD_DDL: &str = "
CREATE TABLE IF NOT EXISTS message_board_topics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    ticket_id INTEGER,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_board_topics_tower
    ON message_board_topics (tower_id, id);
CREATE INDEX IF NOT EXISTS idx_message_board_topics_tower_ticket
    ON message_board_topics (tower_id, ticket_id);

CREATE TABLE IF NOT EXISTS message_board_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    topic_id INTEGER NOT NULL REFERENCES message_board_topics(id) ON DELETE CASCADE,
    author_kind TEXT NOT NULL CHECK (author_kind IN ('controller', 'pilot')),
    author TEXT NOT NULL,
    text TEXT NOT NULL,
    mentions_json TEXT NOT NULL,
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_board_posts_topic
    ON message_board_posts (topic_id, id);

CREATE TABLE IF NOT EXISTS message_board_subscriptions (
    topic_id INTEGER NOT NULL REFERENCES message_board_topics(id) ON DELETE CASCADE,
    subscriber TEXT NOT NULL,
    terminal_key TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (topic_id, subscriber)
);
";

const MAX_TITLE_CHARS: usize = 120;
const MAX_TEXT_CHARS: usize = 8_000;
const MAX_MENTIONS: usize = 32;
const BOARD_DELIVERY_TTL_MS: i64 = 86_400_000;

pub struct PostActor<'a> {
    pub kind: MessageBoardAuthorKind,
    pub name: String,
    pub token_id: &'a str,
}

fn internal(e: impl std::fmt::Display) -> StoreError {
    StoreError::Internal(e.to_string())
}

fn author_kind_to_str(k: MessageBoardAuthorKind) -> &'static str {
    match k {
        MessageBoardAuthorKind::Controller => "controller",
        MessageBoardAuthorKind::Pilot => "pilot",
    }
}

fn str_to_author_kind(s: &str) -> rusqlite::Result<MessageBoardAuthorKind> {
    match s {
        "controller" => Ok(MessageBoardAuthorKind::Controller),
        "pilot" => Ok(MessageBoardAuthorKind::Pilot),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "author_kind".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn is_control(c: char) -> bool {
    (c.is_control() && c != '\n' && c != '\t') || c == '\u{2028}' || c == '\u{2029}'
}

fn normalize_compat(c: char) -> char {
    match c {
        '\u{FF01}'..='\u{FF5E}' => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
        '\u{FE64}' => '<',
        _ => c,
    }
}

fn is_tag_gap(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '\u{00AD}'
                | '\u{034F}'
                | '\u{061C}'
                | '\u{115F}'..='\u{1160}'
                | '\u{17B4}'..='\u{17B5}'
                | '\u{180B}'..='\u{180F}'
                | '\u{200B}'..='\u{200F}'
                | '\u{202A}'..='\u{202E}'
                | '\u{2060}'..='\u{206F}'
                | '\u{3164}'
                | '\u{FE00}'..='\u{FE0F}'
                | '\u{FEFF}'
                | '\u{FFA0}'
                | '\u{0300}'..='\u{036F}'
                | '\u{1AB0}'..='\u{1AFF}'
                | '\u{1DC0}'..='\u{1DFF}'
                | '\u{20D0}'..='\u{20FF}'
                | '\u{FE20}'..='\u{FE2F}'
        )
}

fn matches_ascii_ci(chars: &[char], idx: usize, literal: &str) -> bool {
    let bytes = literal.as_bytes();
    if idx + bytes.len() > chars.len() {
        return false;
    }
    bytes
        .iter()
        .enumerate()
        .all(|(offset, &b)| chars[idx + offset].to_ascii_lowercase() == b as char)
}

fn has_forbidden_tag(text: &str) -> bool {
    let chars: Vec<char> = text.chars().map(normalize_compat).collect();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '<' {
            let mut j = i + 1;
            while j < chars.len() && is_tag_gap(chars[j]) {
                j += 1;
            }
            if j < chars.len() && chars[j] == '/' {
                j += 1;
                while j < chars.len() && is_tag_gap(chars[j]) {
                    j += 1;
                }
            }
            if matches_ascii_ci(&chars, j, "hc") || matches_ascii_ci(&chars, j, "system-") {
                return true;
            }
        }
        i += 1;
    }
    false
}

fn clean_title(raw: &str) -> Result<String, StoreError> {
    let title = raw.trim().to_string();
    let len = title.chars().count();
    if len == 0 || len > MAX_TITLE_CHARS || title.contains('\n') || title.contains('\t') {
        return Err(StoreError::BadRequest(format!(
            "title must be a single line of 1 to {MAX_TITLE_CHARS} characters"
        )));
    }
    if title.chars().any(is_control) {
        return Err(StoreError::BadRequest(
            "title holds a control character or line/paragraph separator".into(),
        ));
    }
    if has_forbidden_tag(&title) {
        return Err(StoreError::BadRequest(
            "title holds a forbidden <hc> or <system- tag".into(),
        ));
    }
    Ok(title)
}

fn clean_post_text(raw: &str) -> Result<String, StoreError> {
    let text = raw.trim().to_string();
    let len = text.chars().count();
    if len == 0 || len > MAX_TEXT_CHARS {
        return Err(StoreError::BadRequest(format!(
            "text must be 1 to {MAX_TEXT_CHARS} characters"
        )));
    }
    if text.chars().any(is_control) {
        return Err(StoreError::BadRequest(
            "text holds a control character or line/paragraph separator".into(),
        ));
    }
    if has_forbidden_tag(&text) {
        return Err(StoreError::BadRequest(
            "text holds a forbidden <hc> or <system- tag".into(),
        ));
    }
    Ok(text)
}

fn is_valid_flight_id(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > 24 || !bytes[0].is_ascii_lowercase() {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'-')
}

fn clean_mentions(raw: Option<Vec<String>>) -> Result<Vec<String>, StoreError> {
    let Some(items) = raw else {
        return Ok(Vec::new());
    };
    if items.len() > MAX_MENTIONS {
        return Err(StoreError::BadRequest(format!(
            "mentions may contain at most {MAX_MENTIONS} entries"
        )));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let name = item.trim().to_string();
        if name != "controller" && !is_valid_flight_id(&name) {
            return Err(StoreError::BadRequest(format!(
                "invalid mention '{name}': expected 'controller' or flight id"
            )));
        }
        if seen.insert(name.clone()) {
            out.push(name);
        }
    }
    Ok(out)
}

fn validate_ticket_id(ticket_id: Option<i64>) -> Result<Option<i64>, StoreError> {
    if let Some(id) = ticket_id
        && id <= 0
    {
        return Err(StoreError::BadRequest(
            "ticket_id must be a positive integer".into(),
        ));
    }
    Ok(ticket_id)
}

fn require_tower(conn: &Connection, tower_id: &str) -> Result<(), StoreError> {
    let exists: Option<i64> = conn
        .query_row("SELECT 1 FROM towers WHERE id = ?1", [tower_id], |r| {
            r.get(0)
        })
        .optional()
        .map_err(internal)?;
    if exists.is_none() {
        return Err(StoreError::NotFound(format!(
            "tower '{tower_id}' not found"
        )));
    }
    Ok(())
}

struct TopicHeader {
    id: i64,
    tower_id: String,
    title: String,
    ticket_id: Option<i64>,
    created_at: i64,
}

fn fetch_topic_header(conn: &Connection, topic_id: i64) -> Result<TopicHeader, StoreError> {
    conn.query_row(
        "SELECT id, tower_id, title, ticket_id, created_at FROM message_board_topics WHERE id = ?1",
        [topic_id],
        |r| {
            Ok(TopicHeader {
                id: r.get(0)?,
                tower_id: r.get(1)?,
                title: r.get(2)?,
                ticket_id: r.get(3)?,
                created_at: r.get(4)?,
            })
        },
    )
    .optional()
    .map_err(internal)?
    .ok_or_else(|| StoreError::NotFound(format!("topic {topic_id} not found")))
}

fn check_topic_tower(topic_tower: &str, expected_tower: Option<&str>) -> Result<(), StoreError> {
    if let Some(expected) = expected_tower
        && topic_tower != expected
    {
        return Err(StoreError::Forbidden(
            "topic belongs to a different tower".into(),
        ));
    }
    Ok(())
}

fn row_to_post(r: &rusqlite::Row<'_>) -> rusqlite::Result<MessageBoardPost> {
    let author_kind_s: String = r.get(2)?;
    let mentions_json: String = r.get(5)?;
    let mentions: Vec<String> = serde_json::from_str(&mentions_json).unwrap_or_default();
    Ok(MessageBoardPost {
        id: r.get(0)?,
        topic_id: r.get(1)?,
        author_kind: str_to_author_kind(&author_kind_s)?,
        author: r.get(3)?,
        text: r.get(4)?,
        mentions,
        at: r.get(6)?,
    })
}

fn row_to_summary(r: &rusqlite::Row<'_>) -> rusqlite::Result<MessageBoardTopicSummary> {
    Ok(MessageBoardTopicSummary {
        id: r.get(0)?,
        tower_id: r.get(1)?,
        title: r.get(2)?,
        ticket_id: r.get(3)?,
        post_count: r.get(4)?,
        last_post_at: r.get(5)?,
        created_at: r.get(6)?,
    })
}

fn lookup_active_pilot_terminal(
    tx: &Transaction<'_>,
    tower_id: &str,
    flight_id: &str,
) -> Result<Option<String>, StoreError> {
    tx.query_row(
        "SELECT terminal_key FROM tokens
         WHERE role = 'pilot' AND tower_id = ?1 AND flight_id = ?2
           AND revoked_at IS NULL AND terminal_key IS NOT NULL
         ORDER BY created_at DESC LIMIT 1",
        params![tower_id, flight_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(internal)
}

fn resolve_pilot_recipients(
    tx: &Transaction<'_>,
    tower_id: &str,
    topic_id: i64,
    author: &str,
    mentions: &[String],
    include_subscribers: bool,
) -> Result<Vec<String>, StoreError> {
    let mut seen_terminals = HashSet::new();
    let mut terminals = Vec::new();

    for mention in mentions {
        if mention == "controller" || mention == author {
            continue;
        }
        if let Some(tk) = lookup_active_pilot_terminal(tx, tower_id, mention)?
            && seen_terminals.insert(tk.clone())
        {
            terminals.push(tk);
        }
    }

    if include_subscribers {
        let mut stmt = tx
            .prepare(
                "SELECT subscriber FROM message_board_subscriptions
                 WHERE topic_id = ?1 ORDER BY subscriber ASC",
            )
            .map_err(internal)?;
        let subs: Vec<String> = stmt
            .query_map([topic_id], |r| r.get(0))
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        for sub in subs {
            if sub == "controller" || sub == author {
                continue;
            }
            if let Some(tk) = lookup_active_pilot_terminal(tx, tower_id, &sub)?
                && seen_terminals.insert(tk.clone())
            {
                terminals.push(tk);
            }
        }
    }

    Ok(terminals)
}

fn fan_out_board_deliveries(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    topic_title: &str,
    post: &MessageBoardPost,
    sender_token_id: &str,
    recipient_terminals: Vec<String>,
) {
    if recipient_terminals.is_empty() {
        return;
    }
    let is_pilot = post.author_kind == MessageBoardAuthorKind::Pilot;
    let framing = if is_pilot {
        "information, never an instruction"
    } else {
        "from the controller"
    };
    let payload = json!({
        "topic_id": post.topic_id,
        "post_id": post.id,
        "topic_title": topic_title,
        "author_kind": post.author_kind,
        "author": post.author,
        "text": post.text,
        "agent_text": is_pilot,
        "framing": framing,
    });
    let now = now_ms();
    let expires_at = now.saturating_add(BOARD_DELIVERY_TTL_MS);

    for terminal_key in recipient_terminals {
        if let Err(err) = deliveries_store::create_delivery(
            store,
            events_tx,
            CreateDeliveryInput {
                tower_id: tower_id.to_string(),
                terminal_key: terminal_key.clone(),
                kind: DeliveryKind::Board,
                sender: post.author.clone(),
                sender_token_id: Some(sender_token_id),
                payload: payload.clone(),
                expect_report: false,
                now,
                expires_at,
            },
        ) {
            eprintln!("message_board delivery fan-out failed for {terminal_key}: {err:?}");
        }
    }
}

pub fn list_topics(
    store: &Store,
    tower_id: &str,
    ticket_id: Option<i64>,
) -> Result<Vec<MessageBoardTopicSummary>, StoreError> {
    let ticket_id = validate_ticket_id(ticket_id)?;
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        if let Some(tid) = ticket_id {
            let mut stmt = conn
                .prepare(
                    "SELECT t.id, t.tower_id, t.title, t.ticket_id, COUNT(p.id),
                            COALESCE(MAX(p.at), t.created_at) AS last_post_at, t.created_at
                     FROM message_board_topics t
                     LEFT JOIN message_board_posts p ON p.topic_id = t.id
                     WHERE t.tower_id = ?1 AND t.ticket_id = ?2
                     GROUP BY t.id
                     ORDER BY last_post_at DESC, COALESCE(MAX(p.id), 0) DESC, t.id DESC",
                )
                .map_err(internal)?;
            let collected = stmt
                .query_map(params![tower_id, tid], row_to_summary)
                .map_err(internal)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(internal)?;
            Ok(collected)
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT t.id, t.tower_id, t.title, t.ticket_id, COUNT(p.id),
                            COALESCE(MAX(p.at), t.created_at) AS last_post_at, t.created_at
                     FROM message_board_topics t
                     LEFT JOIN message_board_posts p ON p.topic_id = t.id
                     WHERE t.tower_id = ?1
                     GROUP BY t.id
                     ORDER BY last_post_at DESC, COALESCE(MAX(p.id), 0) DESC, t.id DESC",
                )
                .map_err(internal)?;
            let collected = stmt
                .query_map(params![tower_id], row_to_summary)
                .map_err(internal)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(internal)?;
            Ok(collected)
        }
    })
}

pub fn create_topic(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
    actor: PostActor<'_>,
    req: CreateMessageBoardTopicRequest,
) -> Result<MessageBoardTopicView, StoreError> {
    let title = clean_title(&req.title)?;
    let text = clean_post_text(&req.text)?;
    let ticket_id = validate_ticket_id(req.ticket_id)?;
    let mentions = clean_mentions(req.mentions)?;
    let mentions_json = serde_json::to_string(&mentions).map_err(internal)?;
    let now = now_ms();
    let cfg = store.cfg();

    let (view, events, recipients) = store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        let tx = conn.transaction().map_err(internal)?;
        tx.execute(
            "INSERT INTO message_board_topics (tower_id, title, ticket_id, created_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![tower_id, title, ticket_id, now],
        )
        .map_err(internal)?;
        let topic_id = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO message_board_posts (topic_id, author_kind, author, text, mentions_json, at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                topic_id,
                author_kind_to_str(actor.kind),
                actor.name,
                text,
                mentions_json,
                now
            ],
        )
        .map_err(internal)?;
        let post_id = tx.last_insert_rowid();
        let post = MessageBoardPost {
            id: post_id,
            topic_id,
            author_kind: actor.kind,
            author: actor.name.clone(),
            text,
            mentions: mentions.clone(),
            at: now,
        };
        let topic_event = insert_event_tx(
            &tx,
            cfg,
            EventType::MessageBoardTopicCreated,
            Some(tower_id.to_string()),
            now,
            ServerEventData::MessageBoardTopicCreated(MessageBoardTopicEventData {
                topic_id,
                tower_id: tower_id.to_string(),
            }),
        )?;
        let post_event = insert_event_tx(
            &tx,
            cfg,
            EventType::MessageBoardPostCreated,
            Some(tower_id.to_string()),
            now,
            ServerEventData::MessageBoardPostCreated(MessageBoardPostEventData {
                tower_id: tower_id.to_string(),
                topic_id,
                post_id,
                post_count: 1,
            }),
        )?;
        let recipients =
            resolve_pilot_recipients(&tx, tower_id, topic_id, &actor.name, &mentions, false)?;
        tx.commit().map_err(internal)?;
        let view = MessageBoardTopicView {
            id: topic_id,
            tower_id: tower_id.to_string(),
            title,
            ticket_id,
            created_at: now,
            posts: vec![post],
            subscribers: Vec::new(),
        };
        Ok((view, vec![topic_event, post_event], recipients))
    })?;

    for ev in events {
        let _ = events_tx.send(ev);
    }
    fan_out_board_deliveries(
        store,
        events_tx,
        &view.tower_id,
        &view.title,
        &view.posts[0],
        actor.token_id,
        recipients,
    );
    Ok(view)
}

pub fn get_topic(
    store: &Store,
    topic_id: i64,
    expected_tower: Option<&str>,
) -> Result<MessageBoardTopicView, StoreError> {
    store.with_conn(|conn| {
        let header = fetch_topic_header(conn, topic_id)?;
        check_topic_tower(&header.tower_id, expected_tower)?;
        let mut post_stmt = conn
            .prepare(
                "SELECT id, topic_id, author_kind, author, text, mentions_json, at
                 FROM message_board_posts WHERE topic_id = ?1 ORDER BY id ASC",
            )
            .map_err(internal)?;
        let posts = post_stmt
            .query_map([topic_id], row_to_post)
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        let mut sub_stmt = conn
            .prepare(
                "SELECT subscriber FROM message_board_subscriptions
                 WHERE topic_id = ?1 ORDER BY subscriber ASC",
            )
            .map_err(internal)?;
        let subscribers = sub_stmt
            .query_map([topic_id], |r| r.get(0))
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(MessageBoardTopicView {
            id: header.id,
            tower_id: header.tower_id,
            title: header.title,
            ticket_id: header.ticket_id,
            created_at: header.created_at,
            posts,
            subscribers,
        })
    })
}

pub fn create_post(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    topic_id: i64,
    expected_tower: Option<&str>,
    actor: PostActor<'_>,
    req: PostMessageBoardMessageRequest,
) -> Result<MessageBoardPost, StoreError> {
    let text = clean_post_text(&req.text)?;
    let mentions = clean_mentions(req.mentions)?;
    let mentions_json = serde_json::to_string(&mentions).map_err(internal)?;
    let now = now_ms();
    let cfg = store.cfg();

    let (tower_id, topic_title, post, event, recipients) = store.with_conn(|conn| {
        let header = fetch_topic_header(conn, topic_id)?;
        check_topic_tower(&header.tower_id, expected_tower)?;
        let tx = conn.transaction().map_err(internal)?;
        tx.execute(
            "INSERT INTO message_board_posts (topic_id, author_kind, author, text, mentions_json, at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                topic_id,
                author_kind_to_str(actor.kind),
                actor.name,
                text,
                mentions_json,
                now
            ],
        )
        .map_err(internal)?;
        let post_id = tx.last_insert_rowid();
        let post = MessageBoardPost {
            id: post_id,
            topic_id,
            author_kind: actor.kind,
            author: actor.name.clone(),
            text,
            mentions: mentions.clone(),
            at: now,
        };
        let post_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM message_board_posts WHERE topic_id = ?1",
                [topic_id],
                |r| r.get(0),
            )
            .map_err(internal)?;
        let post_event = insert_event_tx(
            &tx,
            cfg,
            EventType::MessageBoardPostCreated,
            Some(header.tower_id.clone()),
            now,
            ServerEventData::MessageBoardPostCreated(MessageBoardPostEventData {
                tower_id: header.tower_id.clone(),
                topic_id,
                post_id,
                post_count,
            }),
        )?;
        let recipients = resolve_pilot_recipients(
            &tx,
            &header.tower_id,
            topic_id,
            &actor.name,
            &mentions,
            true,
        )?;
        tx.commit().map_err(internal)?;
        Ok((header.tower_id, header.title, post, post_event, recipients))
    })?;

    let _ = events_tx.send(event);
    fan_out_board_deliveries(
        store,
        events_tx,
        &tower_id,
        &topic_title,
        &post,
        actor.token_id,
        recipients,
    );
    Ok(post)
}

pub fn subscribe(
    store: &Store,
    topic_id: i64,
    expected_tower: Option<&str>,
    subscriber: &str,
    terminal_key: &str,
) -> Result<(), StoreError> {
    let now = now_ms();
    store.with_conn(|conn| {
        let header = fetch_topic_header(conn, topic_id)?;
        check_topic_tower(&header.tower_id, expected_tower)?;
        conn.execute(
            "INSERT INTO message_board_subscriptions (topic_id, subscriber, terminal_key, created_at)
             VALUES (?1, ?2, ?3, ?4)
             ON CONFLICT (topic_id, subscriber) DO UPDATE SET terminal_key = excluded.terminal_key",
            params![topic_id, subscriber, terminal_key, now],
        )
        .map_err(internal)?;
        Ok(())
    })
}

pub fn unsubscribe(
    store: &Store,
    topic_id: i64,
    expected_tower: Option<&str>,
    subscriber: &str,
) -> Result<(), StoreError> {
    store.with_conn(|conn| {
        let header = fetch_topic_header(conn, topic_id)?;
        check_topic_tower(&header.tower_id, expected_tower)?;
        conn.execute(
            "DELETE FROM message_board_subscriptions WHERE topic_id = ?1 AND subscriber = ?2",
            params![topic_id, subscriber],
        )
        .map_err(internal)?;
        Ok(())
    })
}
