use crate::auth::{AuthIdentity, TokenRole};
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::store::{Store, StoreError, insert_event_tx, internal, now_ms};
use crate::tickets::contract::{
    CloseReason, CreateTicketRequest, LabelColour, LabelName, ListedTicket, Ticket,
    TicketCreatedEventData, TicketLabel, TicketPlace, TicketRef, TicketState, TicketUnderCount,
    TicketUpdate, TicketView, TicketWaitRef,
};
pub use crate::tickets::metadata::{
    list_labels, record_assignment, rollback_assignment, update_label_colour,
    update_ticket_metadata, withdraw_assignment,
};
use crate::tickets::text::{
    ALL_COLOURS, MAX_BODY_LEN, close_to_str, colour_to_str, normalize_labels, state_to_str,
    str_to_close, str_to_colour, str_to_state, validate_body, validate_non_empty, validate_title,
};
pub use crate::tickets::updates::{post_ticket_update, release_all_tickets};
use rusqlite::{Connection, ErrorCode, OptionalExtension, TransactionBehavior, params};
use std::collections::{BTreeSet, HashSet};
use tokio::sync::broadcast;

pub const TICKETS_DDL: &str = "
CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY,
    place_key TEXT NOT NULL,
    place_label TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'ready', 'claimed', 'blocked', 'done', 'closed')),
    rank INTEGER,
    filed_by TEXT NOT NULL,
    holder TEXT,
    holder_flight TEXT,
    assigned_to TEXT,
    claimed_at INTEGER,
    branch TEXT,
    pull TEXT,
    closed_as TEXT CHECK (closed_as IN ('merged', 'dropped', 'completed')),
    parent INTEGER REFERENCES tickets(id),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_place_state_rank ON tickets (place_key, state, rank, id);
CREATE INDEX IF NOT EXISTS idx_tickets_parent ON tickets (parent);
CREATE INDEX IF NOT EXISTS idx_tickets_holder ON tickets (holder);

CREATE TABLE IF NOT EXISTS ticket_updates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id),
    state TEXT NOT NULL CHECK (state IN ('new', 'ready', 'claimed', 'blocked', 'done', 'closed')),
    author TEXT NOT NULL,
    text TEXT NOT NULL,
    branch TEXT,
    pull TEXT,
    closed_as TEXT CHECK (closed_as IN ('merged', 'dropped', 'completed')),
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ticket_updates_ticket ON ticket_updates (ticket_id, id);

CREATE TABLE IF NOT EXISTS ticket_waits (
    ticket_id INTEGER NOT NULL REFERENCES tickets(id),
    waits_for INTEGER NOT NULL REFERENCES tickets(id),
    PRIMARY KEY (ticket_id, waits_for)
);

CREATE TABLE IF NOT EXISTS labels (
    name TEXT PRIMARY KEY,
    colour TEXT NOT NULL CHECK (colour IN ('red', 'green', 'yellow', 'blue', 'magenta', 'cyan'))
);

CREATE TABLE IF NOT EXISTS ticket_labels (
    ticket_id INTEGER NOT NULL REFERENCES tickets(id),
    label TEXT NOT NULL REFERENCES labels(name),
    PRIMARY KEY (ticket_id, label)
);

CREATE TABLE IF NOT EXISTS ticket_withdrawals (
    ticket_id INTEGER NOT NULL REFERENCES tickets(id),
    terminal_key TEXT NOT NULL,
    withdrawn_at INTEGER NOT NULL,
    PRIMARY KEY (ticket_id, terminal_key)
);";

pub(crate) const TICKET_COLS: &str = "id, place_key, place_label, title, body, state, rank, filed_by, holder, holder_flight, assigned_to, claimed_at, branch, pull, closed_as, parent, created_at, updated_at";

#[derive(Debug, Clone)]
pub(crate) struct StoredTicket {
    pub ticket: Ticket,
    pub holder_flight: Option<String>,
}

#[derive(Debug, Clone)]
pub struct CallerScope {
    pub role: TokenRole,
    pub actor: String,
    pub tower_id: Option<String>,
    pub place_key: Option<String>,
    pub flight_key: Option<String>,
    pub terminal_key: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct ListTicketsFilter {
    pub places: Vec<String>,
    pub tower_id: Option<String>,
    pub states: Vec<TicketState>,
    pub open: Option<bool>,
    pub holder: Option<String>,
    pub assigned_to: Option<String>,
    pub label: Option<String>,
}

fn random_colour() -> Result<LabelColour, StoreError> {
    let mut byte = [0u8; 1];
    getrandom::getrandom(&mut byte).map_err(internal)?;
    Ok(ALL_COLOURS[(byte[0] as usize) % ALL_COLOURS.len()])
}

pub fn tower_places(conn: &Connection, tower_id: &str) -> Result<Vec<String>, StoreError> {
    let mut out = Vec::new();
    let mut seen_places = HashSet::new();
    let mut push_place = |key: String| {
        if !key.is_empty() && seen_places.insert(key.clone()) {
            out.push(key);
        }
    };

    // Walk taken_from chain (cycle-guarded) to collect this tower and its predecessors.
    let mut tower_chain = Vec::new();
    let mut visited = HashSet::new();
    let mut cur = Some(tower_id.to_string());
    while let Some(tid) = cur {
        if !visited.insert(tid.clone()) {
            break;
        }
        let row: Option<(String, Option<String>)> = conn
            .query_row(
                "SELECT place_key, taken_from FROM towers WHERE id = ?1",
                params![tid],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(internal)?;
        let Some((place_key, taken_from)) = row else {
            break;
        };
        if tower_chain.is_empty() {
            push_place(place_key);
        }
        tower_chain.push(tid);
        cur = taken_from;
    }
    if tower_chain.is_empty() {
        return Ok(out);
    }

    // Each flight's recorded repository key, in launch order.
    let mut f_stmt = conn
        .prepare(
            "SELECT json_extract(repo_json, '$.key') FROM flights
             WHERE tower_id = ?1 ORDER BY launched ASC, id ASC",
        )
        .map_err(internal)?;
    let flight_keys: Vec<Option<String>> = f_stmt
        .query_map(params![tower_id], |r| r.get(0))
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)?;
    for key in flight_keys.into_iter().flatten() {
        push_place(key);
    }

    // Places where a controller of this tower or any taken_from predecessor filed a ticket.
    let mut t_stmt = conn
        .prepare(
            "SELECT place_key FROM tickets
             WHERE id IN (SELECT MIN(id) FROM tickets WHERE filed_by = ?1 GROUP BY place_key)
             ORDER BY id ASC",
        )
        .map_err(internal)?;
    for tid in &tower_chain {
        let author = format!("controller:{tid}");
        let filed_keys: Vec<String> = t_stmt
            .query_map(params![author], |r| r.get(0))
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        for key in filed_keys {
            push_place(key);
        }
    }

    Ok(out)
}

pub fn ticket_place_for_event(
    store: &Store,
    ev: &ServerEvent,
) -> Result<Option<String>, StoreError> {
    match &ev.data {
        ServerEventData::TicketCreated(d) => Ok(Some(d.place_key.clone())),
        ServerEventData::TicketUpdated(d) => {
            let ticket_id = d.ticket_id;
            store.with_conn(|conn| {
                conn.query_row(
                    "SELECT place_key FROM tickets WHERE id = ?1",
                    params![ticket_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(internal)
            })
        }
        ServerEventData::TicketMetadataUpdated(d) => {
            let ticket_id = d.ticket_id;
            store.with_conn(|conn| {
                conn.query_row(
                    "SELECT place_key FROM tickets WHERE id = ?1",
                    params![ticket_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(internal)
            })
        }
        ServerEventData::TicketAssigned(d) => {
            let ticket_id = d.ticket_id;
            store.with_conn(|conn| {
                conn.query_row(
                    "SELECT place_key FROM tickets WHERE id = ?1",
                    params![ticket_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(internal)
            })
        }
        _ => Ok(None),
    }
}

pub(crate) fn holder_belongs_to_other_tower(caller: &CallerScope, stored: &StoredTicket) -> bool {
    let Some(caller_tid) = &caller.tower_id else {
        return false;
    };
    if let Some(hf) = &stored.holder_flight
        && let Some((holder_tid, _)) = hf.split_once('\0')
    {
        return holder_tid != caller_tid;
    }
    let Some(holder) = &stored.ticket.holder else {
        return false;
    };
    if let Some((holder_tid, _)) = holder.split_once('/') {
        return holder_tid != caller_tid;
    }
    if let Some(holder_tid) = holder.strip_prefix("controller:") {
        return holder_tid != caller_tid;
    }
    false
}

pub fn resolve_caller(store: &Store, id: &AuthIdentity) -> Result<CallerScope, StoreError> {
    match id.role {
        TokenRole::Human => Ok(CallerScope {
            role: TokenRole::Human,
            actor: "human".to_string(),
            tower_id: None,
            place_key: None,
            flight_key: None,
            terminal_key: None,
        }),
        TokenRole::Controller | TokenRole::Pilot => {
            let tid = id
                .tower_id
                .as_deref()
                .ok_or_else(|| StoreError::Forbidden("token missing tower_id".into()))?;
            let tk = id
                .terminal_key
                .as_deref()
                .ok_or_else(|| StoreError::Forbidden("token missing terminal_key".into()))?;
            let (tower_place, flight_place): (Option<String>, Option<String>) =
                store.with_conn(|conn| {
                    let tp: Option<String> = conn
                        .query_row(
                            "SELECT place_key FROM towers WHERE id = ?1",
                            params![tid],
                            |r| r.get(0),
                        )
                        .optional()
                        .map_err(internal)?;
                    let fp: Option<String> = if id.role == TokenRole::Pilot
                        && let Some(fid) = id.flight_id.as_deref().filter(|f| !f.is_empty())
                    {
                        conn.query_row(
                            "SELECT json_extract(repo_json, '$.key') FROM flights
                             WHERE tower_id = ?1 AND id = ?2",
                            params![tid, fid],
                            |r| r.get::<_, Option<String>>(0),
                        )
                        .optional()
                        .map_err(internal)?
                        .flatten()
                        .filter(|s| !s.is_empty())
                    } else {
                        None
                    };
                    Ok((tp, fp))
                })?;
            let tower_place = tower_place
                .ok_or_else(|| StoreError::Forbidden(format!("unknown tower '{tid}'")))?;
            let (actor, flight_key, place_key) = match id.role {
                TokenRole::Controller => (format!("controller:{tid}"), None, None),
                TokenRole::Pilot => {
                    let fid = id.flight_id.as_deref().unwrap_or("");
                    let fk = id
                        .flight_id
                        .as_deref()
                        .filter(|f| !f.is_empty())
                        .map(|f| format!("{tid}\0{f}"));
                    (
                        format!("{tid}/{fid}@{tk}"),
                        fk,
                        Some(flight_place.unwrap_or(tower_place)),
                    )
                }
                TokenRole::Human => unreachable!(),
            };
            Ok(CallerScope {
                role: id.role,
                actor,
                tower_id: Some(tid.to_string()),
                place_key,
                flight_key,
                terminal_key: Some(tk.to_string()),
            })
        }
    }
}

pub(crate) fn check_place_access(caller: &CallerScope, place_key: &str) -> Result<(), StoreError> {
    if let Some(allowed) = &caller.place_key
        && allowed != place_key
    {
        return Err(StoreError::Forbidden(
            "ticket belongs to another place".into(),
        ));
    }
    Ok(())
}

pub(crate) fn event_tower_for_place(
    conn: &Connection,
    caller: &CallerScope,
    place_key: &str,
) -> Result<Option<String>, StoreError> {
    if let Some(tid) = &caller.tower_id {
        return Ok(Some(tid.clone()));
    }
    conn.query_row(
        "SELECT id FROM towers WHERE place_key = ?1 ORDER BY created_at DESC, id DESC LIMIT 1",
        params![place_key],
        |r| r.get(0),
    )
    .optional()
    .map_err(internal)
}

pub(crate) fn row_to_stored_ticket(r: &rusqlite::Row<'_>) -> rusqlite::Result<StoredTicket> {
    let closed_as = r
        .get::<_, Option<String>>(14)?
        .map(|s| str_to_close(&s))
        .transpose()?;
    Ok(StoredTicket {
        ticket: Ticket {
            id: r.get(0)?,
            place_key: r.get(1)?,
            place_label: r.get(2)?,
            title: r.get(3)?,
            body: r.get(4)?,
            state: str_to_state(&r.get::<_, String>(5)?)?,
            rank: r.get(6)?,
            filed_by: r.get(7)?,
            holder: r.get(8)?,
            assigned_to: r.get(10)?,
            claimed_at: r.get(11)?,
            branch: r.get(12)?,
            pull: r.get(13)?,
            closed_as,
            parent: r.get(15)?,
            created_at: r.get(16)?,
            updated_at: r.get(17)?,
        },
        holder_flight: r.get(9)?,
    })
}

fn row_to_update(r: &rusqlite::Row<'_>) -> rusqlite::Result<TicketUpdate> {
    let closed_as = r
        .get::<_, Option<String>>(7)?
        .map(|s| str_to_close(&s))
        .transpose()?;
    Ok(TicketUpdate {
        id: r.get(0)?,
        ticket_id: r.get(1)?,
        state: str_to_state(&r.get::<_, String>(2)?)?,
        author: r.get(3)?,
        text: r.get(4)?,
        branch: r.get(5)?,
        pull: r.get(6)?,
        closed_as,
        at: r.get(8)?,
    })
}

pub(crate) fn fetch_stored_ticket(
    conn: &Connection,
    id: i64,
) -> Result<Option<StoredTicket>, StoreError> {
    conn.query_row(
        &format!("SELECT {TICKET_COLS} FROM tickets WHERE id = ?1"),
        params![id],
        row_to_stored_ticket,
    )
    .optional()
    .map_err(internal)
}

pub(crate) fn require_ticket(conn: &Connection, id: i64) -> Result<StoredTicket, StoreError> {
    fetch_stored_ticket(conn, id)?.ok_or_else(|| StoreError::NotFound(format!("no ticket #{id}")))
}

pub(crate) fn labels_of(conn: &Connection, ticket_id: i64) -> Result<Vec<TicketLabel>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT l.name, l.colour FROM ticket_labels g
             JOIN labels l ON l.name = g.label
             WHERE g.ticket_id = ?1 ORDER BY l.name ASC",
        )
        .map_err(internal)?;
    stmt.query_map(params![ticket_id], |r| {
        Ok(TicketLabel {
            name: LabelName(r.get(0)?),
            colour: str_to_colour(&r.get::<_, String>(1)?)?,
        })
    })
    .map_err(internal)?
    .collect::<Result<Vec<_>, _>>()
    .map_err(internal)
}

pub(crate) fn set_labels_tx(
    conn: &Connection,
    ticket_id: i64,
    names: &[String],
) -> Result<(), StoreError> {
    conn.execute(
        "DELETE FROM ticket_labels WHERE ticket_id = ?1",
        params![ticket_id],
    )
    .map_err(internal)?;
    for name in names {
        let exists: Option<i64> = conn
            .query_row("SELECT 1 FROM labels WHERE name = ?1", params![name], |r| {
                r.get(0)
            })
            .optional()
            .map_err(internal)?;
        if exists.is_none() {
            let colour = random_colour()?;
            conn.execute(
                "INSERT INTO labels (name, colour) VALUES (?1, ?2)",
                params![name, colour_to_str(colour)],
            )
            .map_err(internal)?;
        }
        conn.execute(
            "INSERT INTO ticket_labels (ticket_id, label) VALUES (?1, ?2)",
            params![ticket_id, name],
        )
        .map_err(internal)?;
    }
    Ok(())
}

pub(crate) fn validate_waits_for(
    conn: &Connection,
    self_id: Option<i64>,
    raw_ids: &[i64],
) -> Result<Vec<i64>, StoreError> {
    let unique: Vec<i64> = raw_ids
        .iter()
        .copied()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    for other in &unique {
        if Some(*other) == self_id {
            return Err(StoreError::BadRequest(format!(
                "ticket #{other} cannot wait for itself"
            )));
        }
        if fetch_stored_ticket(conn, *other)?.is_none() {
            return Err(StoreError::BadRequest(format!(
                "waits_for ticket #{other} not found"
            )));
        }
    }
    Ok(unique)
}

pub(crate) fn set_waits_tx(
    conn: &Connection,
    ticket_id: i64,
    waits: &[i64],
) -> Result<(), StoreError> {
    conn.execute(
        "DELETE FROM ticket_waits WHERE ticket_id = ?1",
        params![ticket_id],
    )
    .map_err(internal)?;
    for other in waits {
        conn.execute(
            "INSERT INTO ticket_waits (ticket_id, waits_for) VALUES (?1, ?2)",
            params![ticket_id, other],
        )
        .map_err(internal)?;
    }
    Ok(())
}

pub(crate) struct NewUpdate<'a> {
    pub ticket_id: i64,
    pub state: TicketState,
    pub author: &'a str,
    pub text: &'a str,
    pub branch: Option<&'a str>,
    pub pull: Option<&'a str>,
    pub closed_as: Option<CloseReason>,
    pub at: i64,
}

pub(crate) fn insert_update_tx(
    conn: &Connection,
    u: NewUpdate<'_>,
) -> Result<TicketUpdate, StoreError> {
    conn.execute(
        "INSERT INTO ticket_updates (ticket_id, state, author, text, branch, pull, closed_as, at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            u.ticket_id,
            state_to_str(u.state),
            u.author,
            u.text,
            u.branch,
            u.pull,
            u.closed_as.map(close_to_str),
            u.at
        ],
    )
    .map_err(internal)?;
    let id = conn.last_insert_rowid();
    Ok(TicketUpdate {
        id,
        ticket_id: u.ticket_id,
        state: u.state,
        author: u.author.to_string(),
        text: u.text.to_string(),
        branch: u.branch.map(str::to_string),
        pull: u.pull.map(str::to_string),
        closed_as: u.closed_as,
        at: u.at,
    })
}

pub(crate) fn build_ticket_view(
    conn: &Connection,
    ticket: Ticket,
) -> Result<TicketView, StoreError> {
    let updates = conn
        .prepare(
            "SELECT id, ticket_id, state, author, text, branch, pull, closed_as, at
             FROM ticket_updates WHERE ticket_id = ?1 ORDER BY id ASC",
        )
        .map_err(internal)?
        .query_map(params![ticket.id], row_to_update)
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)?;

    let children = conn
        .prepare("SELECT id, state, title FROM tickets WHERE parent = ?1 ORDER BY id ASC")
        .map_err(internal)?
        .query_map(params![ticket.id], |r| {
            Ok(TicketRef {
                id: r.get(0)?,
                state: str_to_state(&r.get::<_, String>(1)?)?,
                title: r.get(2)?,
            })
        })
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)?;

    let parent_ref = match ticket.parent {
        Some(pid) => conn
            .query_row(
                "SELECT id, state, title FROM tickets WHERE id = ?1",
                params![pid],
                |r| {
                    Ok(TicketRef {
                        id: r.get(0)?,
                        state: str_to_state(&r.get::<_, String>(1)?)?,
                        title: r.get(2)?,
                    })
                },
            )
            .optional()
            .map_err(internal)?,
        None => None,
    };

    let waits_for = conn
        .prepare(
            "SELECT t.id, t.state, t.title, t.closed_as
             FROM ticket_waits w JOIN tickets t ON t.id = w.waits_for
             WHERE w.ticket_id = ?1 ORDER BY t.id ASC",
        )
        .map_err(internal)?
        .query_map(params![ticket.id], |r| {
            let closed_as = r
                .get::<_, Option<String>>(3)?
                .map(|s| str_to_close(&s))
                .transpose()?;
            Ok(TicketWaitRef {
                id: r.get(0)?,
                state: str_to_state(&r.get::<_, String>(1)?)?,
                title: r.get(2)?,
                closed_as,
            })
        })
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)?;

    let labels = labels_of(conn, ticket.id)?;
    Ok(TicketView {
        ticket,
        updates,
        children,
        parent_ref,
        waits_for,
        labels,
    })
}

pub fn create_ticket(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    caller: &CallerScope,
    req: CreateTicketRequest,
) -> Result<Ticket, StoreError> {
    if req.id.is_some() && caller.role != TokenRole::Human {
        return Err(StoreError::Forbidden(
            "only human tokens may set an explicit ticket id".into(),
        ));
    }
    if let Some(id) = req.id
        && !(1..=crate::scratchpad::store::MAX_IMPORT_ID).contains(&id)
    {
        return Err(StoreError::BadRequest(format!(
            "ticket id must be between 1 and {}",
            crate::scratchpad::store::MAX_IMPORT_ID
        )));
    }
    let place_key = validate_non_empty(&req.place_key, "place_key")?;
    let place_label = validate_non_empty(&req.place_label, "place_label")?;
    check_place_access(caller, &place_key)?;
    let title = validate_title(&req.title)?;
    let body = validate_body(
        &req.body,
        &format!("a ticket needs a text of 1 to {MAX_BODY_LEN} characters"),
    )?;
    let label_names = normalize_labels(req.labels.as_deref().unwrap_or(&[]))?;
    let now = now_ms();
    let cfg = store.cfg();

    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;

        let new_parent = match req.parent {
            Some(pid) => {
                let target = fetch_stored_ticket(&tx, pid)?.ok_or_else(|| {
                    StoreError::BadRequest(format!("parent ticket #{pid} not found"))
                })?;
                if target.ticket.place_key != place_key {
                    return Err(StoreError::BadRequest(format!(
                        "ticket #{pid} is in another place"
                    )));
                }
                let placing = match target.ticket.parent {
                    Some(gp) => require_ticket(&tx, gp)?,
                    None => target,
                };
                if placing.ticket.state == TicketState::Closed {
                    return Err(StoreError::BadRequest(format!(
                        "ticket #{} is closed",
                        placing.ticket.id
                    )));
                }
                Some(placing.ticket.id)
            }
            None => None,
        };

        let waits = validate_waits_for(&tx, req.id, req.waits_for.as_deref().unwrap_or(&[]))?;

        let insert_res = match req.id {
            Some(explicit_id) => tx.execute(
                "INSERT INTO tickets (id, place_key, place_label, title, body, state, filed_by, parent, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 'new', ?6, ?7, ?8, ?9)",
                params![explicit_id, place_key, place_label, title, body, caller.actor, new_parent, now, now],
            ),
            None => tx.execute(
                "INSERT INTO tickets (place_key, place_label, title, body, state, filed_by, parent, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 'new', ?5, ?6, ?7, ?8)",
                params![place_key, place_label, title, body, caller.actor, new_parent, now, now],
            ),
        };
        if let Err(err) = insert_res {
            if let rusqlite::Error::SqliteFailure(f, _) = &err
                && matches!(f.code, ErrorCode::ConstraintViolation)
                && let Some(explicit_id) = req.id
            {
                return Err(StoreError::Conflict(format!(
                    "ticket #{explicit_id} already exists"
                )));
            }
            return Err(internal(err));
        }
        let id = req.id.unwrap_or_else(|| tx.last_insert_rowid());
        set_waits_tx(&tx, id, &waits)?;
        set_labels_tx(&tx, id, &label_names)?;
        insert_update_tx(
            &tx,
            NewUpdate {
                ticket_id: id,
                state: TicketState::New,
                author: &caller.actor,
                text: "filed",
                branch: None,
                pull: None,
                closed_as: None,
                at: now,
            },
        )?;

        let created = require_ticket(&tx, id)?.ticket;
        let ev_tower = event_tower_for_place(&tx, caller, &created.place_key)?;
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::TicketCreated,
            ev_tower,
            now,
            ServerEventData::TicketCreated(TicketCreatedEventData {
                ticket_id: created.id,
                state: created.state,
                place_key: created.place_key.clone(),
            }),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(created)
    })
}

pub fn get_ticket(store: &Store, _caller: &CallerScope, id: i64) -> Result<TicketView, StoreError> {
    store.with_conn(|conn| {
        let found = require_ticket(conn, id)?;
        build_ticket_view(conn, found.ticket)
    })
}

pub fn list_tickets(
    store: &Store,
    caller: &CallerScope,
    filter: ListTicketsFilter,
) -> Result<Vec<ListedTicket>, StoreError> {
    let places_param: Vec<String> = filter
        .places
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let tower_param = filter
        .tower_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let holder_param = filter
        .holder
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let assigned_param = filter
        .assigned_to
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let label_param = filter
        .label
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty());

    if let Some(caller_tid) = &caller.tower_id
        && let Some(req_tid) = &tower_param
        && req_tid != caller_tid
    {
        return Err(StoreError::Forbidden(
            "cannot list tickets for another tower".into(),
        ));
    }
    if let Some(caller_place) = &caller.place_key
        && places_param.iter().any(|p| p != caller_place)
    {
        return Err(StoreError::Forbidden(
            "cannot list tickets for another place".into(),
        ));
    }

    let open_only = filter.open.unwrap_or(false);
    let state_strs: Vec<&'static str> = filter.states.iter().copied().map(state_to_str).collect();

    store.with_conn(|conn| {
        let effective_places: Option<Vec<String>> = match caller.role {
            TokenRole::Pilot => caller.place_key.clone().map(|p| vec![p]),
            TokenRole::Controller => {
                if !places_param.is_empty() {
                    Some(places_param)
                } else {
                    let tid = caller.tower_id.as_deref().expect("controller has tower_id");
                    Some(tower_places(conn, tid)?)
                }
            }
            TokenRole::Human => match &tower_param {
                Some(tid) => {
                    let tp = tower_places(conn, tid)?;
                    if tp.is_empty() {
                        return Ok(Vec::new());
                    }
                    if !places_param.is_empty() {
                        let filtered: Vec<String> = places_param
                            .into_iter()
                            .filter(|p| tp.iter().any(|t| t == p))
                            .collect();
                        if filtered.is_empty() {
                            return Ok(Vec::new());
                        }
                        Some(filtered)
                    } else {
                        Some(tp)
                    }
                }
                None if !places_param.is_empty() => Some(places_param),
                None => None,
            },
        };

        let tickets: Vec<StoredTicket> = conn
            .prepare(&format!(
                "SELECT {TICKET_COLS} FROM tickets t
                 WHERE (?1 = 0 OR t.state <> 'closed')
                   AND (?2 IS NULL OR t.holder = ?2)
                   AND (?3 IS NULL OR t.assigned_to = ?3)
                   AND (?4 IS NULL OR EXISTS (
                       SELECT 1 FROM ticket_labels g WHERE g.ticket_id = t.id AND g.label = ?4
                   ))
                 ORDER BY (t.state <> 'ready') ASC,
                          CASE t.state WHEN 'ready' THEN t.rank END ASC,
                          t.id ASC"
            ))
            .map_err(internal)?
            .query_map(
                params![
                    i64::from(open_only),
                    holder_param,
                    assigned_param,
                    label_param
                ],
                row_to_stored_ticket,
            )
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?
            .into_iter()
            .filter(|s| {
                effective_places
                    .as_ref()
                    .is_none_or(|ps| ps.iter().any(|p| p == &s.ticket.place_key))
            })
            .filter(|s| state_strs.is_empty() || state_strs.contains(&state_to_str(s.ticket.state)))
            .collect();
        let mut out = Vec::with_capacity(tickets.len());
        for stored in tickets {
            let tid = stored.ticket.id;
            let latest_update = conn
                .query_row(
                    "SELECT id, ticket_id, state, author, text, branch, pull, closed_as, at
                     FROM ticket_updates WHERE ticket_id = ?1 ORDER BY id DESC LIMIT 1",
                    params![tid],
                    row_to_update,
                )
                .map_err(internal)?;
            let (under_all, under_closed): (i64, i64) = conn
                .query_row(
                    "SELECT COUNT(*), COALESCE(SUM(CASE WHEN state = 'closed' THEN 1 ELSE 0 END), 0)
                     FROM tickets WHERE parent = ?1",
                    params![tid],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .map_err(internal)?;
            let open_waits_for = conn
                .prepare(
                    "SELECT w.waits_for FROM ticket_waits w
                     JOIN tickets wt ON wt.id = w.waits_for
                     WHERE w.ticket_id = ?1 AND wt.state <> 'closed'
                     ORDER BY w.waits_for ASC",
                )
                .map_err(internal)?
                .query_map(params![tid], |r| r.get(0))
                .map_err(internal)?
                .collect::<Result<Vec<i64>, _>>()
                .map_err(internal)?;
            let labels = labels_of(conn, tid)?;
            out.push(ListedTicket {
                ticket: stored.ticket,
                latest_update: Some(latest_update),
                under: (under_all > 0).then_some(TicketUnderCount {
                    all: under_all,
                    closed: under_closed,
                }),
                open_waits_for,
                labels,
            });
        }
        Ok(out)
    })
}

pub fn list_ticket_places(
    store: &Store,
    caller: &CallerScope,
    filed_by: Option<String>,
) -> Result<Vec<TicketPlace>, StoreError> {
    let filed_by = filed_by
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    store.with_conn(|conn| {
        let mut places = if let Some(author) = filed_by {
            conn.prepare(
                "SELECT place_key, place_label FROM tickets
                 WHERE id IN (SELECT MIN(id) FROM tickets WHERE filed_by = ?1 GROUP BY place_key)
                 ORDER BY id ASC",
            )
            .map_err(internal)?
            .query_map(params![author], |r| {
                Ok(TicketPlace {
                    key: r.get(0)?,
                    label: r.get(1)?,
                })
            })
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?
        } else {
            conn.prepare(
                "SELECT place_key, place_label FROM tickets
                 WHERE id IN (SELECT MAX(id) FROM tickets GROUP BY place_key)
                 ORDER BY place_label ASC, place_key ASC",
            )
            .map_err(internal)?
            .query_map([], |r| {
                Ok(TicketPlace {
                    key: r.get(0)?,
                    label: r.get(1)?,
                })
            })
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?
        };
        match caller.role {
            TokenRole::Pilot => {
                if let Some(allowed) = &caller.place_key {
                    places.retain(|p| p.key == *allowed);
                }
            }
            TokenRole::Controller => {
                let tid = caller.tower_id.as_deref().expect("controller has tower_id");
                let allowed = tower_places(conn, tid)?;
                places.retain(|p| allowed.iter().any(|a| a == &p.key));
            }
            TokenRole::Human => {}
        }
        Ok(places)
    })
}
