use crate::contract::{
    ArchiveWorkspaceChannelResponse, EventType, ServerEvent, ServerEventData,
    UpdateWorkspaceChannelRequest, WorkspaceAsk, WorkspaceAuthor, WorkspaceChannelSummary,
    WorkspaceChannelUpdatedData, WorkspaceChannelView, WorkspaceLastMessage, WorkspaceMessage,
    WorkspaceMessageEventData, WorkspaceMovedFrom, WorkspaceMovedOut, WorkspaceShowFilter,
    WorkspaceUnreadEventData, WorkspaceUnreadResponse, WorkspaceUnseenItem,
};
use crate::store::{Store, StoreConfig, StoreError, insert_event_tx, internal, now_ms};
use crate::workspace::text::{
    MAX_TEXT, clean_message_text, clean_subject, scrub_output, validate_labels, validate_word,
};
use rusqlite::{Connection, OptionalExtension, Params, Row, Transaction, params};
use serde_json::{Value, json};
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

pub const WORKSPACE_ACTIONS_DDL: &str = "
CREATE TABLE workspace_moves (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    message_id INTEGER NOT NULL REFERENCES workspace_messages(id) ON DELETE CASCADE,
    from_channel_id INTEGER NOT NULL REFERENCES workspace_channels(id) ON DELETE CASCADE,
    to_channel_id INTEGER NOT NULL REFERENCES workspace_channels(id) ON DELETE CASCADE,
    by_author TEXT NOT NULL CHECK (by_author IN ('human', 'controller')),
    at INTEGER NOT NULL
);
CREATE INDEX idx_workspace_moves_message ON workspace_moves (message_id);
CREATE INDEX idx_workspace_moves_from ON workspace_moves (from_channel_id);
CREATE TABLE workspace_labels (
    channel_id INTEGER NOT NULL REFERENCES workspace_channels(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    PRIMARY KEY (channel_id, label)
);
";

pub struct SendNowPlan {
    pub terminal_key: String,
    pub payload: Value,
    pub message_ids: Vec<i64>,
}

struct ChannelRow {
    id: i64,
    subject: String,
    ticket_id: Option<i64>,
    archived_through: i64,
    count: i64,
    newest: i64,
    waits: bool,
    unread_for_human: i64,
    unread_for_controller: i64,
}

fn author_str(a: WorkspaceAuthor) -> &'static str {
    match a {
        WorkspaceAuthor::Human => "human",
        WorkspaceAuthor::Controller => "controller",
    }
}

fn parse_author(s: &str) -> WorkspaceAuthor {
    if s == "controller" {
        WorkspaceAuthor::Controller
    } else {
        WorkspaceAuthor::Human
    }
}

fn parse_ask(s: &str) -> WorkspaceAsk {
    match s {
        "waits" => WorkspaceAsk::Waits,
        "answered" => WorkspaceAsk::Answered,
        _ => WorkspaceAsk::None,
    }
}

fn is_archived(r: &ChannelRow, caller: WorkspaceAuthor) -> bool {
    let pending = match caller {
        WorkspaceAuthor::Controller => r.unread_for_controller,
        WorkspaceAuthor::Human => r.unread_for_human + i64::from(r.waits),
    };
    r.newest <= r.archived_through && pending == 0
}

fn qvec<T, P: Params>(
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

fn require_tower(conn: &Connection, tower_id: &str) -> Result<(), StoreError> {
    conn.query_row("SELECT 1 FROM towers WHERE id = ?1", [tower_id], |r| {
        r.get::<_, i64>(0)
    })
    .optional()
    .map_err(internal)?
    .ok_or_else(|| StoreError::NotFound(format!("tower '{tower_id}' not found")))?;
    Ok(())
}

fn require_channel(conn: &Connection, tower_id: &str, cid: i64) -> Result<(), StoreError> {
    conn.query_row(
        "SELECT 1 FROM workspace_channels WHERE tower_id = ?1 AND id = ?2",
        params![tower_id, cid],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .map_err(internal)?
    .ok_or_else(|| StoreError::NotFound(format!("no channel {cid}")))?;
    Ok(())
}

fn waiting_channels(conn: &Connection, tower_id: &str) -> Result<i64, StoreError> {
    conn.query_row(
        "SELECT COUNT(DISTINCT m.channel_id) FROM workspace_messages m
         JOIN workspace_channels c ON c.id = m.channel_id
         WHERE c.tower_id = ?1 AND m.ask = 'waits'",
        [tower_id],
        |r| r.get(0),
    )
    .map_err(internal)
}

fn channel_rows(
    conn: &Connection,
    tower_id: &str,
    cid: Option<i64>,
) -> Result<Vec<ChannelRow>, StoreError> {
    qvec(
        conn,
        "SELECT c.id, c.subject, c.ticket_id, c.archived_through, COUNT(m.id), MAX(m.id),
                COALESCE(MAX(m.ask = 'waits'), 0),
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
                archived_through: r.get(3)?,
                count: r.get(4)?,
                newest: r.get(5)?,
                waits: r.get::<_, i64>(6)? != 0,
                unread_for_human: r.get(7)?,
                unread_for_controller: r.get(8)?,
            })
        },
    )
}

fn emit_channel_updated(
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

fn emit_unread(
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
    let waiting = waiting_channels(tx, tower_id)?;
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
            waiting_channels: waiting,
        }),
    )?);
    Ok(())
}

fn read_view(
    conn: &Connection,
    tower_id: &str,
    cid: i64,
    caller: WorkspaceAuthor,
) -> Result<WorkspaceChannelView, StoreError> {
    let row = channel_rows(conn, tower_id, Some(cid))?
        .into_iter()
        .next()
        .ok_or_else(|| StoreError::NotFound(format!("no channel {cid}")))?;
    let mut origins: HashMap<i64, WorkspaceMovedFrom> = qvec(
        conn,
        "SELECT mv.message_id, mv.from_channel_id, c.subject, mv.by_author
         FROM workspace_moves mv JOIN workspace_channels c ON c.id = mv.from_channel_id
         WHERE mv.message_id IN (SELECT id FROM workspace_messages WHERE channel_id = ?1)
           AND mv.id = (SELECT MAX(id) FROM workspace_moves l WHERE l.message_id = mv.message_id)",
        [cid],
        |r| {
            Ok((
                r.get::<_, i64>(0)?,
                WorkspaceMovedFrom {
                    channel_id: r.get(1)?,
                    subject: scrub_output(&r.get::<_, String>(2)?),
                    by: parse_author(&r.get::<_, String>(3)?),
                },
            ))
        },
    )?
    .into_iter()
    .collect();
    let messages = qvec(
        conn,
        "SELECT id, channel_id, author_kind, text, at, ask, sent_now, seen
         FROM workspace_messages WHERE channel_id = ?1 ORDER BY id ASC",
        [cid],
        |r| {
            let id: i64 = r.get(0)?;
            Ok(WorkspaceMessage {
                id,
                channel_id: r.get(1)?,
                author_kind: parse_author(&r.get::<_, String>(2)?),
                text: scrub_output(&r.get::<_, String>(3)?),
                at: r.get(4)?,
                ask: parse_ask(&r.get::<_, String>(5)?),
                sent_now: r.get::<_, i64>(6)? != 0,
                seen: r.get::<_, i64>(7)? != 0,
                moved_from: origins.remove(&id),
            })
        },
    )?;
    let moved = qvec(
        conn,
        "SELECT mv.message_id, mv.to_channel_id, c.subject, mv.by_author, mv.at
         FROM workspace_moves mv JOIN workspace_channels c ON c.id = mv.to_channel_id
         WHERE mv.from_channel_id = ?1 ORDER BY mv.id ASC",
        [cid],
        |r| {
            Ok(WorkspaceMovedOut {
                message_id: r.get(0)?,
                to_channel_id: r.get(1)?,
                to_subject: scrub_output(&r.get::<_, String>(2)?),
                by: parse_author(&r.get::<_, String>(3)?),
                at: r.get(4)?,
            })
        },
    )?;
    let labels = qvec(
        conn,
        "SELECT label FROM workspace_labels WHERE channel_id = ?1 ORDER BY label ASC",
        [cid],
        |r| r.get(0),
    )?;
    Ok(WorkspaceChannelView {
        id: row.id,
        tower_id: tower_id.to_string(),
        subject: scrub_output(&row.subject),
        ticket_id: row.ticket_id,
        labels,
        waits: row.waits,
        archived: is_archived(&row, caller),
        messages,
        moved,
    })
}

fn build_send_now_plan(
    tx: &Transaction<'_>,
    tower_id: &str,
    cid: i64,
    subject: &str,
) -> Result<SendNowPlan, StoreError> {
    let terminal_key = tx
        .query_row(
            "SELECT controller_terminal_key FROM towers WHERE id = ?1",
            [tower_id],
            |r| r.get::<_, Option<String>>(0),
        )
        .map_err(internal)?
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("controller:{tower_id}"));
    let unread = qvec(
        tx,
        "SELECT id, at, text FROM workspace_messages
         WHERE channel_id = ?1 AND author_kind = 'human' AND seen = 0 ORDER BY id ASC",
        [cid],
        |r| {
            Ok((
                r.get::<_, i64>(0)?,
                r.get::<_, i64>(1)?,
                r.get::<_, String>(2)?,
            ))
        },
    )?;
    let (mut kept, mut chars) = (Vec::new(), 0usize);
    for item in unread.iter().rev() {
        let len = item.2.chars().count();
        if !kept.is_empty() && chars + len > MAX_TEXT {
            break;
        }
        chars += len;
        kept.push(item.clone());
    }
    kept.reverse();
    let earlier = (unread.len() - kept.len()) as i64;
    let message_ids: Vec<i64> = kept.iter().map(|(id, _, _)| *id).collect();
    let messages: Vec<Value> = kept
        .into_iter()
        .map(|(id, at, text)| json!({ "id": id, "at": at, "text": scrub_output(&text) }))
        .collect();
    Ok(SendNowPlan {
        terminal_key,
        payload: json!({
            "channel_id": cid, "subject": scrub_output(subject),
            "message_ids": message_ids, "earlier_unread_count": earlier, "messages": messages,
        }),
        message_ids,
    })
}

impl Store {
    fn workspace_tx<T>(
        &self,
        tower_id: &str,
        events_tx: &broadcast::Sender<ServerEvent>,
        f: impl FnOnce(&Transaction<'_>, StoreConfig, &mut Vec<ServerEvent>) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let cfg = self.config();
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
        ask: bool,
        sent_now: bool,
        now: i64,
        events_tx: &broadcast::Sender<ServerEvent>,
    ) -> Result<(WorkspaceMessage, Option<SendNowPlan>), StoreError> {
        if ask && author != WorkspaceAuthor::Controller {
            return Err(StoreError::BadRequest(
                "only the controller asks for the human's call".into(),
            ));
        }
        if sent_now && author != WorkspaceAuthor::Human {
            return Err(StoreError::BadRequest("only the human sends now".into()));
        }
        if ticket_id.is_some_and(|id| id < 1) {
            return Err(StoreError::BadRequest(
                "ticket_id must be a positive integer".into(),
            ));
        }
        let body = clean_message_text(author, &text).map_err(StoreError::BadRequest)?;
        let title = subject
            .map(|s| clean_subject(author, &s).map_err(StoreError::BadRequest))
            .transpose()?;

        self.workspace_tx(tower_id, events_tx, |tx, cfg, events| {
            let (cid, subj) = match channel_id {
                Some(id) => {
                    let s: String = tx
                        .query_row(
                            "SELECT subject FROM workspace_channels WHERE tower_id = ?1 AND id = ?2",
                            params![tower_id, id],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(internal)?
                        .ok_or_else(|| StoreError::NotFound(format!("no channel {id}")))?;
                    (id, s)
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
                    (tx.last_insert_rowid(), s)
                }
            };
            if author == WorkspaceAuthor::Human {
                tx.execute(
                    "UPDATE workspace_messages SET ask = 'answered' WHERE channel_id = ?1 AND ask = 'waits'",
                    [cid],
                )
                .map_err(internal)?;
            }
            let latest: Option<i64> = tx
                .query_row(
                    "SELECT MAX(at) FROM workspace_messages WHERE channel_id = ?1",
                    [cid],
                    |r| r.get(0),
                )
                .map_err(internal)?;
            let at = now.max(latest.unwrap_or(now));
            let ask_str = if ask { "waits" } else { "none" };
            tx.execute(
                "INSERT INTO workspace_messages (channel_id, author_kind, text, at, ask, sent_now, seen)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0)",
                params![cid, author_str(author), body, at, ask_str, i64::from(sent_now)],
            )
            .map_err(internal)?;
            let msg = WorkspaceMessage {
                id: tx.last_insert_rowid(),
                channel_id: cid,
                author_kind: author,
                text: scrub_output(&body),
                at,
                ask: if ask { WorkspaceAsk::Waits } else { WorkspaceAsk::None },
                sent_now,
                seen: false,
                moved_from: None,
            };
            let plan = if sent_now {
                Some(build_send_now_plan(tx, tower_id, cid, &subj)?)
            } else {
                None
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
            Ok((msg, plan))
        })
    }

    pub fn workspace_get_channel(
        &self,
        tower_id: &str,
        channel_id: i64,
        caller: WorkspaceAuthor,
    ) -> Result<WorkspaceChannelView, StoreError> {
        self.with_conn(|conn| {
            require_tower(conn, tower_id)?;
            read_view(conn, tower_id, channel_id, caller)
        })
    }

    pub fn workspace_list_channels(
        &self,
        tower_id: &str,
        caller: WorkspaceAuthor,
        show: WorkspaceShowFilter,
        word: Option<&str>,
        label: Option<&str>,
    ) -> Result<Vec<WorkspaceChannelSummary>, StoreError> {
        let needle = word
            .map(|w| validate_word(w).map_err(StoreError::BadRequest))
            .transpose()?;
        let tag = label
            .map(|l| {
                Ok(validate_labels(&[l.to_string()])
                    .map_err(StoreError::BadRequest)?
                    .remove(0))
            })
            .transpose()?;
        self.with_conn(|conn| {
            require_tower(conn, tower_id)?;

            let mut labels_map: HashMap<i64, Vec<String>> = HashMap::new();
            for (cid, lbl) in qvec(
                conn,
                "SELECT l.channel_id, l.label FROM workspace_labels l
             JOIN workspace_channels c ON c.id = l.channel_id
             WHERE c.tower_id = ?1 ORDER BY l.label ASC",
                [tower_id],
                |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)),
            )? {
                labels_map.entry(cid).or_default().push(lbl);
            }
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
                .filter(|r| match show {
                    WorkspaceShowFilter::All => true,
                    WorkspaceShowFilter::Archived => is_archived(r, caller),
                    WorkspaceShowFilter::Inbox => !is_archived(r, caller),
                })
                .filter(|r| {
                    holding.as_ref().is_none_or(|s| s.contains(&r.id))
                        && tag
                            .as_ref()
                            .is_none_or(|t| labels_map.get(&r.id).is_some_and(|v| v.contains(t)))
                })
                .collect();
            rows.sort_by(|a, b| b.waits.cmp(&a.waits).then_with(|| b.newest.cmp(&a.newest)));

            rows.into_iter()
                .map(|r| {
                    let archived = is_archived(&r, caller);
                    let last_message = lasts.remove(&r.newest).ok_or_else(|| {
                        StoreError::Internal("channel missing newest message".into())
                    })?;
                    Ok(WorkspaceChannelSummary {
                        id: r.id,
                        tower_id: tower_id.to_string(),
                        subject: scrub_output(&r.subject),
                        ticket_id: r.ticket_id,
                        labels: labels_map.remove(&r.id).unwrap_or_default(),
                        count: r.count,
                        last_message,
                        waits: r.waits,
                        unread_for_human: r.unread_for_human,
                        unread_for_controller: r.unread_for_controller,
                        archived,
                    })
                })
                .collect()
        })
    }

    pub fn workspace_update_channel(
        &self,
        tower_id: &str,
        cid: i64,
        caller: WorkspaceAuthor,
        req: UpdateWorkspaceChannelRequest,
        events_tx: &broadcast::Sender<ServerEvent>,
    ) -> Result<WorkspaceChannelView, StoreError> {
        let do_answer = req.answered == Some(true);
        if do_answer && caller != WorkspaceAuthor::Controller {
            return Err(StoreError::Forbidden(
                "only the controller marks asks answered".into(),
            ));
        }
        if req.labels.is_none() && req.archive_through.is_none() && !do_answer {
            return Err(StoreError::BadRequest(
                "update needs labels, archive_through, or answered".into(),
            ));
        }
        if caller == WorkspaceAuthor::Controller && req.archive_through.is_some_and(|v| v != 0) {
            return Err(StoreError::BadRequest(
                "controller archives through POST .../archive (only 0 unarchives)".into(),
            ));
        }
        let clean_labels = req
            .labels
            .as_deref()
            .map(|l| validate_labels(l).map_err(StoreError::BadRequest))
            .transpose()?;
        let at = now_ms();

        self.workspace_tx(tower_id, events_tx, |tx, cfg, events| {
            require_channel(tx, tower_id, cid)?;
            if let Some(archive) = req.archive_through {
                let newest: i64 = tx
                    .query_row(
                        "SELECT MAX(id) FROM workspace_messages WHERE channel_id = ?1",
                        [cid],
                        |r| r.get(0),
                    )
                    .map_err(internal)?;
                if archive < 0 || archive > newest {
                    return Err(StoreError::BadRequest(format!(
                        "archive takes the id of the newest message seen: 0 to {newest}"
                    )));
                }
                tx.execute(
                    "UPDATE workspace_channels
                     SET archived_through = IIF(?1 = 0, 0, MAX(archived_through, ?1))
                     WHERE id = ?2",
                    params![archive, cid],
                )
                .map_err(internal)?;
            }
            if let Some(names) = clean_labels {
                tx.execute("DELETE FROM workspace_labels WHERE channel_id = ?1", [cid])
                    .map_err(internal)?;
                for lbl in names {
                    tx.execute(
                        "INSERT INTO workspace_labels (channel_id, label) VALUES (?1, ?2)",
                        params![cid, lbl],
                    )
                    .map_err(internal)?;
                }
            }
            let changed = do_answer
                && tx
                    .execute(
                        "UPDATE workspace_messages SET ask = 'answered'
                         WHERE channel_id = ?1 AND ask = 'waits'",
                        [cid],
                    )
                    .map_err(internal)?
                    > 0;
            let view = read_view(tx, tower_id, cid, caller)?;
            emit_channel_updated(tx, cfg, tower_id, at, cid, events)?;
            if changed {
                emit_unread(tx, cfg, tower_id, at, events)?;
            }
            Ok(view)
        })
    }

    pub fn workspace_archive_channel(
        &self,
        tower_id: &str,
        cid: i64,
        caller: WorkspaceAuthor,
        events_tx: &broadcast::Sender<ServerEvent>,
    ) -> Result<ArchiveWorkspaceChannelResponse, StoreError> {
        let at = now_ms();
        self.workspace_tx(tower_id, events_tx, |tx, cfg, events| {
            require_channel(tx, tower_id, cid)?;
            let through: Option<i64> = tx
                .query_row(
                    "SELECT MAX(id) FROM workspace_messages
                     WHERE channel_id = ?1 AND (author_kind = ?2 OR seen = 1)",
                    params![cid, author_str(caller)],
                    |r| r.get(0),
                )
                .map_err(internal)?;
            let Some(through) = through else {
                return Err(StoreError::BadRequest(
                    "read the channel before you archive it: nothing in it is yours or read yet"
                        .into(),
                ));
            };
            let archived_through: i64 = tx
                .query_row(
                    "UPDATE workspace_channels
                     SET archived_through = MAX(archived_through, ?1)
                     WHERE id = ?2 RETURNING archived_through",
                    params![through, cid],
                    |r| r.get(0),
                )
                .map_err(internal)?;
            let row = channel_rows(tx, tower_id, Some(cid))?
                .into_iter()
                .next()
                .ok_or_else(|| StoreError::NotFound(format!("no channel {cid}")))?;
            emit_channel_updated(tx, cfg, tower_id, at, cid, events)?;
            Ok(ArchiveWorkspaceChannelResponse {
                through: archived_through,
                stays: !is_archived(&row, caller),
            })
        })
    }

    pub fn workspace_move_message(
        &self,
        tower_id: &str,
        message_id: i64,
        caller: WorkspaceAuthor,
        subject: &str,
        events_tx: &broadcast::Sender<ServerEvent>,
    ) -> Result<i64, StoreError> {
        let title = clean_subject(caller, subject).map_err(StoreError::BadRequest)?;
        let at = now_ms();
        self.workspace_tx(tower_id, events_tx, |tx, cfg, events| {
            let from: i64 = tx
                .query_row(
                    "SELECT m.channel_id FROM workspace_messages m
                     JOIN workspace_channels c ON c.id = m.channel_id
                     WHERE c.tower_id = ?1 AND m.id = ?2",
                    params![tower_id, message_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(internal)?
                .ok_or_else(|| StoreError::NotFound(format!("no message {message_id}")))?;
            let count: i64 = tx
                .query_row(
                    "SELECT COUNT(*) FROM workspace_messages WHERE channel_id = ?1",
                    [from],
                    |r| r.get(0),
                )
                .map_err(internal)?;
            if count < 2 {
                return Err(StoreError::BadRequest(
                    "a channel keeps at least one message: archive it instead".into(),
                ));
            }
            tx.execute(
                "INSERT INTO workspace_channels (tower_id, subject) VALUES (?1, ?2)",
                params![tower_id, title],
            )
            .map_err(internal)?;
            let to = tx.last_insert_rowid();
            tx.execute(
                "UPDATE workspace_messages SET channel_id = ?1 WHERE id = ?2",
                params![to, message_id],
            )
            .map_err(internal)?;
            tx.execute(
                "INSERT INTO workspace_moves (message_id, from_channel_id, to_channel_id, by_author, at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![message_id, from, to, author_str(caller), at],
            )
            .map_err(internal)?;
            for cid in [from, to] {
                emit_channel_updated(tx, cfg, tower_id, at, cid, events)?;
            }
            emit_unread(tx, cfg, tower_id, at, events)?;
            Ok(to)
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
            let waiting = waiting_channels(conn, tower_id)?;
            Ok(WorkspaceUnreadResponse {
                unread_messages: items.len() as i64,
                unread_channels,
                waiting_channels: waiting,
                items,
            })
        })
    }
}
