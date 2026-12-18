use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::store::{Store, StoreConfig, StoreError, insert_event_tx, internal, now_ms};
use crate::text::{TextOrigin, clean_message_text, clean_subject, scrub_output, validate_word};
use crate::workspace::contract::{
    WorkspaceAsk, WorkspaceAuthor, WorkspaceChannelSummary, WorkspaceChannelUpdatedData,
    WorkspaceChannelView, WorkspaceLastMessage, WorkspaceMessage, WorkspaceMessageEventData,
    WorkspaceUnreadEventData, WorkspaceUnreadResponse, WorkspaceUnseenItem,
};
use rusqlite::{Connection, OptionalExtension, Params, Row, Transaction, params};
use std::collections::{BTreeSet, HashMap, HashSet};
use tokio::sync::broadcast;

pub const WORKSPACE_CORE_DDL: &str = "
CREATE TABLE workspace_channels (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    ticket_id INTEGER,
    archived_through INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_workspace_channels_tower ON workspace_channels (tower_id);
CREATE TABLE workspace_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    channel_id INTEGER NOT NULL REFERENCES workspace_channels(id) ON DELETE CASCADE,
    author_kind TEXT NOT NULL CHECK (author_kind IN ('human', 'controller')),
    text TEXT NOT NULL,
    at INTEGER NOT NULL,
    ask TEXT NOT NULL DEFAULT 'none' CHECK (ask IN ('none', 'waits', 'answered')),
    sent_now INTEGER NOT NULL DEFAULT 0,
    seen INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_workspace_messages_channel ON workspace_messages (channel_id);
";

struct ChannelRow {
    id: i64,
    subject: String,
    ticket_id: Option<i64>,
    count: i64,
    newest: i64,
    unread_for_human: i64,
    unread_for_controller: i64,
}

pub(crate) fn author_str(a: WorkspaceAuthor) -> &'static str {
    match a {
        WorkspaceAuthor::Human => "human",
        WorkspaceAuthor::Controller => "controller",
    }
}

pub(crate) fn parse_author(s: &str) -> WorkspaceAuthor {
    if s == "controller" {
        WorkspaceAuthor::Controller
    } else {
        WorkspaceAuthor::Human
    }
}

pub(crate) fn qvec<T, P: Params>(
    conn: &Connection,
    sql: &str,
    p: P,
    f: impl FnMut(&Row<'_>) -> rusqlite::Result<T>,
) -> Result<Vec<T>, StoreError> {
    let mut stmt = conn.prepare(sql).map_err(internal)?;
    stmt.query_map(p, f)
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)
}

pub(crate) fn require_tower(conn: &Connection, tower_id: &str) -> Result<(), StoreError> {
    conn.query_row("SELECT 1 FROM towers WHERE id = ?1", [tower_id], |r| {
        r.get::<_, i64>(0)
    })
    .optional()
    .map_err(internal)?
    .ok_or_else(|| StoreError::NotFound(format!("tower '{tower_id}' not found")))?;
    Ok(())
}

fn channel_rows(
    conn: &Connection,
    tower_id: &str,
    cid: Option<i64>,
) -> Result<Vec<ChannelRow>, StoreError> {
    qvec(
        conn,
        "SELECT c.id, c.subject, c.ticket_id, COUNT(m.id), MAX(m.id),
                COALESCE(SUM(m.author_kind = 'controller' AND m.seen = 0), 0),
                COALESCE(SUM(m.author_kind = 'human' AND m.seen = 0), 0)
         FROM workspace_channels c JOIN workspace_messages m ON m.channel_id = c.id
         WHERE c.tower_id = ?1 AND (?2 IS NULL OR c.id = ?2) GROUP BY c.id",
        params![tower_id, cid],
        |r| {
            Ok(ChannelRow {
                id: r.get(0)?,
                subject: r.get(1)?,
                ticket_id: r.get(2)?,
                count: r.get(3)?,
                newest: r.get(4)?,
                unread_for_human: r.get(5)?,
                unread_for_controller: r.get(6)?,
            })
        },
    )
}

pub(crate) fn emit_channel_updated(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    tower_id: &str,
    at: i64,
    channel_id: i64,
    events: &mut Vec<ServerEvent>,
) -> Result<(), StoreError> {
    events.push(insert_event_tx(
        tx,
        cfg,
        EventType::WorkspaceChannelUpdated,
        Some(tower_id.to_string()),
        at,
        ServerEventData::WorkspaceChannelUpdated(WorkspaceChannelUpdatedData { channel_id }),
    )?);
    Ok(())
}

pub(crate) fn emit_unread(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    tower_id: &str,
    at: i64,
    events: &mut Vec<ServerEvent>,
) -> Result<(), StoreError> {
    let (unread_messages, unread_channels): (i64, i64) = tx
        .query_row(
            "SELECT COUNT(*), COUNT(DISTINCT m.channel_id) FROM workspace_messages m
             JOIN workspace_channels c ON c.id = m.channel_id
             WHERE c.tower_id = ?1 AND m.author_kind = 'controller' AND m.seen = 0",
            [tower_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(internal)?;
    events.push(insert_event_tx(
        tx,
        cfg,
        EventType::WorkspaceUnread,
        Some(tower_id.to_string()),
        at,
        ServerEventData::WorkspaceUnread(WorkspaceUnreadEventData {
            tower_id: tower_id.to_string(),
            unread_messages,
            unread_channels,
            waiting_channels: 0,
        }),
    )?);
    Ok(())
}

impl Store {
    pub(crate) fn workspace_tx<T>(
        &self,
        tower_id: &str,
        events_tx: &broadcast::Sender<ServerEvent>,
        f: impl FnOnce(&Transaction<'_>, StoreConfig, &mut Vec<ServerEvent>) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let cfg = self.cfg();
        let (res, events) = self.with_conn(|conn| {
            let tx = conn.transaction().map_err(internal)?;
            require_tower(&tx, tower_id)?;
            let mut events = Vec::new();
            let res = f(&tx, cfg, &mut events)?;
            tx.commit().map_err(internal)?;
            Ok((res, events))
        })?;
        for ev in events {
            let _ = events_tx.send(ev);
        }
        Ok(res)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn workspace_write_at(
        &self,
        tower_id: &str,
        channel_id: Option<i64>,
        subject: Option<String>,
        ticket_id: Option<i64>,
        author: WorkspaceAuthor,
        text: String,
        now: i64,
        events_tx: &broadcast::Sender<ServerEvent>,
    ) -> Result<WorkspaceMessage, StoreError> {
        if ticket_id.is_some_and(|id| id < 1) {
            return Err(StoreError::BadRequest(
                "ticket_id must be a positive integer".into(),
            ));
        }
        let origin = match author {
            WorkspaceAuthor::Human => TextOrigin::Human,
            WorkspaceAuthor::Controller => TextOrigin::Agent,
        };
        let body = clean_message_text(origin, &text).map_err(StoreError::BadRequest)?;
        let title = subject
            .map(|s| clean_subject(origin, &s).map_err(StoreError::BadRequest))
            .transpose()?;

        self.workspace_tx(tower_id, events_tx, |tx, cfg, events| {
            let cid = match channel_id {
                Some(id) => {
                    tx.query_row(
                        "SELECT 1 FROM workspace_channels WHERE tower_id = ?1 AND id = ?2",
                        params![tower_id, id],
                        |r| r.get::<_, i64>(0),
                    )
                    .optional()
                    .map_err(internal)?
                    .ok_or_else(|| StoreError::NotFound(format!("no channel {id}")))?;
                    id
                }
                None => {
                    let s = title.ok_or_else(|| {
                        StoreError::BadRequest("a new channel needs a subject".into())
                    })?;
                    tx.execute(
                        "INSERT INTO workspace_channels (tower_id, subject, ticket_id) VALUES (?1, ?2, ?3)",
                        params![tower_id, s, ticket_id],
                    )
                    .map_err(internal)?;
                    tx.last_insert_rowid()
                }
            };
            let latest: Option<i64> = tx
                .query_row(
                    "SELECT MAX(at) FROM workspace_messages WHERE channel_id = ?1",
                    [cid],
                    |r| r.get(0),
                )
                .map_err(internal)?;
            let at = now.max(latest.unwrap_or(now));
            tx.execute(
                "INSERT INTO workspace_messages (channel_id, author_kind, text, at)
                 VALUES (?1, ?2, ?3, ?4)",
                params![cid, author_str(author), body, at],
            )
            .map_err(internal)?;
            let msg = WorkspaceMessage {
                id: tx.last_insert_rowid(),
                channel_id: cid,
                author_kind: author,
                text: scrub_output(&body),
                at,
                ask: WorkspaceAsk::None,
                sent_now: false,
                seen: false,
                moved_from: None,
            };
            events.push(insert_event_tx(
                tx,
                cfg,
                EventType::WorkspaceMessage,
                Some(tower_id.to_string()),
                at,
                ServerEventData::WorkspaceMessage(WorkspaceMessageEventData {
                    channel_id: cid,
                    message: msg.clone(),
                }),
            )?);
            emit_unread(tx, cfg, tower_id, at, events)?;
            Ok(msg)
        })
    }

    pub fn workspace_get_channel(
        &self,
        tower_id: &str,
        channel_id: i64,
    ) -> Result<WorkspaceChannelView, StoreError> {
        self.with_conn(|conn| {
            require_tower(conn, tower_id)?;
            let row = channel_rows(conn, tower_id, Some(channel_id))?
                .into_iter()
                .next()
                .ok_or_else(|| StoreError::NotFound(format!("no channel {channel_id}")))?;
            let messages = qvec(
                conn,
                "SELECT id, channel_id, author_kind, text, at, seen
             FROM workspace_messages WHERE channel_id = ?1 ORDER BY id ASC",
                [channel_id],
                |r| {
                    Ok(WorkspaceMessage {
                        id: r.get(0)?,
                        channel_id: r.get(1)?,
                        author_kind: parse_author(&r.get::<_, String>(2)?),
                        text: scrub_output(&r.get::<_, String>(3)?),
                        at: r.get(4)?,
                        ask: WorkspaceAsk::None,
                        sent_now: false,
                        seen: r.get::<_, i64>(5)? != 0,
                        moved_from: None,
                    })
                },
            )?;
            Ok(WorkspaceChannelView {
                id: row.id,
                tower_id: tower_id.to_string(),
                subject: scrub_output(&row.subject),
                ticket_id: row.ticket_id,
                labels: Vec::new(),
                waits: false,
                archived: false,
                messages,
                moved: Vec::new(),
            })
        })
    }

    pub fn workspace_list_channels(
        &self,
        tower_id: &str,
        word: Option<&str>,
    ) -> Result<Vec<WorkspaceChannelSummary>, StoreError> {
        let needle = word
            .map(|w| validate_word(w).map_err(StoreError::BadRequest))
            .transpose()?;
        self.with_conn(|conn| {
            require_tower(conn, tower_id)?;

            let holding: Option<HashSet<i64>> = needle
                .as_deref()
                .map(|w| {
                    qvec(
                        conn,
                        "SELECT id FROM workspace_channels c WHERE c.tower_id = ?1
                       AND (instr(lower(c.subject), lower(?2)) > 0
                            OR EXISTS (SELECT 1 FROM workspace_messages m
                                       WHERE m.channel_id = c.id
                                         AND instr(lower(m.text), lower(?2)) > 0))",
                        params![tower_id, w],
                        |r| r.get::<_, i64>(0),
                    )
                    .map(|v| v.into_iter().collect())
                })
                .transpose()?;

            let mut lasts: HashMap<i64, WorkspaceLastMessage> = qvec(
                conn,
                "SELECT m.id, m.author_kind, m.text, m.at FROM workspace_messages m
             JOIN workspace_channels c ON c.id = m.channel_id
             WHERE c.tower_id = ?1
               AND m.id = (SELECT MAX(id) FROM workspace_messages l WHERE l.channel_id = c.id)",
                [tower_id],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        WorkspaceLastMessage {
                            author_kind: parse_author(&r.get::<_, String>(1)?),
                            text: scrub_output(&r.get::<_, String>(2)?),
                            at: r.get(3)?,
                        },
                    ))
                },
            )?
            .into_iter()
            .collect();

            let mut rows: Vec<ChannelRow> = channel_rows(conn, tower_id, None)?
                .into_iter()
                .filter(|r| holding.as_ref().is_none_or(|s| s.contains(&r.id)))
                .collect();
            rows.sort_by_key(|a| std::cmp::Reverse(a.newest));

            rows.into_iter()
                .map(|r| {
                    let last_message = lasts.remove(&r.newest).ok_or_else(|| {
                        StoreError::Internal("channel missing newest message".into())
                    })?;
                    Ok(WorkspaceChannelSummary {
                        id: r.id,
                        tower_id: tower_id.to_string(),
                        subject: scrub_output(&r.subject),
                        ticket_id: r.ticket_id,
                        labels: Vec::new(),
                        count: r.count,
                        last_message,
                        waits: false,
                        unread_for_human: r.unread_for_human,
                        unread_for_controller: r.unread_for_controller,
                        archived: false,
                    })
                })
                .collect()
        })
    }

    pub fn workspace_mark_seen(
        &self,
        tower_id: &str,
        caller: WorkspaceAuthor,
        message_ids: &[i64],
        events_tx: &broadcast::Sender<ServerEvent>,
    ) -> Result<(), StoreError> {
        let unique: BTreeSet<i64> = message_ids.iter().copied().collect();
        let at = now_ms();
        self.workspace_tx(tower_id, events_tx, |tx, cfg, events| {
            let mut changed = BTreeSet::new();
            for id in unique {
                let (cid, author, seen): (i64, String, i64) = tx
                    .query_row(
                        "SELECT m.channel_id, m.author_kind, m.seen FROM workspace_messages m
                         JOIN workspace_channels c ON c.id = m.channel_id
                         WHERE c.tower_id = ?1 AND m.id = ?2",
                        params![tower_id, id],
                        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                    )
                    .optional()
                    .map_err(internal)?
                    .ok_or_else(|| StoreError::BadRequest(format!("no message {id}")))?;
                if parse_author(&author) != caller && seen == 0 {
                    tx.execute("UPDATE workspace_messages SET seen = 1 WHERE id = ?1", [id])
                        .map_err(internal)?;
                    changed.insert(cid);
                }
            }
            if !changed.is_empty() {
                for cid in changed {
                    emit_channel_updated(tx, cfg, tower_id, at, cid, events)?;
                }
                emit_unread(tx, cfg, tower_id, at, events)?;
            }
            Ok(())
        })
    }

    pub fn workspace_unread(
        &self,
        tower_id: &str,
        caller: WorkspaceAuthor,
    ) -> Result<WorkspaceUnreadResponse, StoreError> {
        self.with_conn(|conn| {
            require_tower(conn, tower_id)?;
            let items = qvec(
                conn,
                "SELECT m.id, m.channel_id, m.at, m.sent_now FROM workspace_messages m
             JOIN workspace_channels c ON c.id = m.channel_id
             WHERE c.tower_id = ?1 AND m.author_kind <> ?2 AND m.seen = 0 ORDER BY m.id ASC",
                params![tower_id, author_str(caller)],
                |r| {
                    Ok(WorkspaceUnseenItem {
                        id: r.get(0)?,
                        channel_id: r.get(1)?,
                        at: r.get(2)?,
                        sent_now: r.get::<_, i64>(3)? != 0,
                    })
                },
            )?;
            let unread_channels = items
                .iter()
                .map(|i| i.channel_id)
                .collect::<HashSet<_>>()
                .len() as i64;
            Ok(WorkspaceUnreadResponse {
                unread_messages: items.len() as i64,
                unread_channels,
                waiting_channels: 0,
                items,
            })
        })
    }
}
