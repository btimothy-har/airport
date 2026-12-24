use crate::auth::TokenRole;
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::events::insert_event_tx;
use crate::store::{Store, StoreError, internal, now_ms};
pub(crate) use crate::tickets::actors::{
    ActorRef, StoredTicket, TICKET_FROM, TICKET_SELECT, UPDATE_FROM, UPDATE_SELECT,
    holder_belongs_to_other_tower, row_to_stored_ticket,
};
pub use crate::tickets::actors::{CallerScope, resolve_caller};
use crate::tickets::contract::{
    CloseReason, CreateTicketRequest, LabelColour, LabelName, ListedTicket, Ticket,
    TicketCreatedEventData, TicketLabel, TicketPlace, TicketRef, TicketState, TicketUnderCount,
    TicketUpdate, TicketUpdateKind, TicketView, TicketWaitRef,
};
pub use crate::tickets::filters::{
    FiledByFilter, HolderFilter, parse_filed_by_filter, parse_holder_filter,
};
use crate::tickets::links::links_of;
pub use crate::tickets::metadata::{
    list_labels, record_assignment, rollback_assignment, update_label_colour,
    update_ticket_metadata, withdraw_assignment,
};
use crate::tickets::text::{
    ALL_COLOURS, MAX_BODY_LEN, close_to_str, colour_to_str, kind_to_str, normalize_labels,
    state_to_str, str_to_close, str_to_colour, str_to_kind, str_to_state, validate_body,
    validate_title,
};
pub use crate::tickets::updates::{post_ticket_update, release_all_tickets};
use rusqlite::{Connection, ErrorCode, OptionalExtension, TransactionBehavior, params};
use std::collections::BTreeSet;
use tokio::sync::broadcast;

pub const TICKETS_DDL: &str = "
CREATE TABLE IF NOT EXISTS tickets (
    id INTEGER PRIMARY KEY,
    place_key TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'new' CHECK (state IN ('new', 'ready', 'claimed', 'blocked', 'done', 'closed')),
    rank INTEGER,
    filed_by_kind TEXT NOT NULL CHECK (filed_by_kind IN ('agent', 'human', 'program')),
    filed_by_agent_id TEXT REFERENCES agents(id) ON DELETE RESTRICT,
    holder_kind TEXT CHECK (holder_kind IS NULL OR holder_kind IN ('flight', 'controller', 'human')),
    holding_flight_id TEXT REFERENCES flights(id) ON DELETE RESTRICT,
    holding_agent_id TEXT REFERENCES agents(id) ON DELETE RESTRICT,
    assigned_flight_id TEXT REFERENCES flights(id) ON DELETE RESTRICT,
    claimed_at INTEGER,
    closed_as TEXT CHECK (closed_as IN ('merged', 'dropped', 'completed')),
    parent INTEGER REFERENCES tickets(id),
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK (
        (filed_by_kind = 'agent' AND filed_by_agent_id IS NOT NULL)
        OR (filed_by_kind IN ('human', 'program') AND filed_by_agent_id IS NULL)
    ),
    CHECK (
        (holder_kind IS NULL AND holding_flight_id IS NULL AND holding_agent_id IS NULL)
        OR (holder_kind = 'flight' AND holding_flight_id IS NOT NULL AND holding_agent_id IS NOT NULL)
        OR (holder_kind = 'controller' AND holding_flight_id IS NULL AND holding_agent_id IS NOT NULL)
        OR (holder_kind = 'human' AND holding_flight_id IS NULL AND holding_agent_id IS NULL)
    )
);
CREATE INDEX IF NOT EXISTS idx_tickets_place_state_rank ON tickets (place_key, state, rank, id);
CREATE INDEX IF NOT EXISTS idx_tickets_parent ON tickets (parent);
CREATE INDEX IF NOT EXISTS idx_tickets_filed_by_agent
    ON tickets (filed_by_agent_id) WHERE filed_by_agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tickets_holding_flight
    ON tickets (holding_flight_id) WHERE holding_flight_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tickets_holding_agent
    ON tickets (holding_agent_id) WHERE holding_agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_tickets_assigned_flight
    ON tickets (assigned_flight_id) WHERE assigned_flight_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ticket_updates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id),
    state TEXT,
    author_kind TEXT NOT NULL CHECK (author_kind IN ('agent', 'human', 'program')),
    author_agent_id TEXT REFERENCES agents(id) ON DELETE RESTRICT,
    text TEXT NOT NULL,
    closed_as TEXT CHECK (closed_as IN ('merged', 'dropped', 'completed')),
    at INTEGER NOT NULL,
    kind TEXT NOT NULL DEFAULT 'note'
        CHECK (kind IN (
            'filed', 'note', 'promote', 'rerank', 'claim', 'takeover',
            'block', 'done', 'release', 'release_session_end', 'return', 'close'
        )),
    CHECK (
        (author_kind = 'agent' AND author_agent_id IS NOT NULL)
        OR (author_kind IN ('human', 'program') AND author_agent_id IS NULL)
    ),
    CHECK (
        (kind = 'note' AND state IS NULL)
        OR (kind != 'note' AND state IN ('new', 'ready', 'claimed', 'blocked', 'done', 'closed'))
    )
);
CREATE INDEX IF NOT EXISTS idx_ticket_updates_ticket ON ticket_updates (ticket_id, id);
CREATE INDEX IF NOT EXISTS idx_ticket_updates_author_agent
    ON ticket_updates (author_agent_id) WHERE author_agent_id IS NOT NULL;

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
    flight_id TEXT NOT NULL REFERENCES flights(id) ON DELETE RESTRICT,
    withdrawn_at INTEGER NOT NULL,
    PRIMARY KEY (ticket_id, flight_id)
);";

#[derive(Debug, Clone, Default)]
pub struct ListTicketsFilter {
    pub places: Vec<String>,
    pub tower_id: Option<String>,
    pub states: Vec<TicketState>,
    pub open: Option<bool>,
    pub holder: Option<HolderFilter>,
    pub assigned_flight_id: Option<airport_protocol::FlightId>,
    pub label: Option<String>,
}

fn random_colour() -> Result<LabelColour, StoreError> {
    let mut byte = [0u8; 1];
    getrandom::getrandom(&mut byte).map_err(internal)?;
    Ok(ALL_COLOURS[(byte[0] as usize) % ALL_COLOURS.len()])
}

pub fn tower_place(conn: &Connection, tower_id: &str) -> Result<Option<String>, StoreError> {
    conn.query_row(
        "SELECT place_key FROM towers WHERE id = ?1",
        params![tower_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(internal)
}

pub fn ticket_place_for_event(
    store: &Store,
    ev: &ServerEvent,
) -> Result<Option<String>, StoreError> {
    let ticket_id = match &ev.data {
        ServerEventData::TicketCreated(d) => return Ok(Some(d.place_key.clone())),
        ServerEventData::TicketUpdated(d) => d.ticket_id,
        ServerEventData::TicketMetadataUpdated(d) => d.ticket_id,
        ServerEventData::TicketAssigned(d) => d.ticket_id,
        _ => return Ok(None),
    };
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

pub(crate) fn event_tower_or_newest_for_place(
    conn: &Connection,
    event_tower_id: Option<&str>,
    place_key: &str,
) -> Result<Option<String>, StoreError> {
    if let Some(tid) = event_tower_id {
        return Ok(Some(tid.to_string()));
    }
    conn.query_row(
        "SELECT id FROM towers WHERE place_key = ?1 ORDER BY created_at DESC, rowid DESC LIMIT 1",
        params![place_key],
        |r| r.get(0),
    )
    .optional()
    .map_err(internal)
}

pub(crate) fn event_tower_for_place(
    conn: &Connection,
    caller: &CallerScope,
    place_key: &str,
) -> Result<Option<String>, StoreError> {
    event_tower_or_newest_for_place(conn, caller.tower_id.as_deref(), place_key)
}

pub(super) fn row_to_update(r: &rusqlite::Row<'_>) -> rusqlite::Result<TicketUpdate> {
    let state = r
        .get::<_, Option<String>>(2)?
        .map(|s| str_to_state(&s))
        .transpose()?;
    let closed_as = r
        .get::<_, Option<String>>(8)?
        .map(|s| str_to_close(&s))
        .transpose()?;
    Ok(TicketUpdate {
        id: r.get(0)?,
        ticket_id: r.get(1)?,
        state,
        kind: str_to_kind(&r.get::<_, String>(3)?)?,
        author: r.get(4)?,
        author_flight_id: r
            .get::<_, Option<String>>(5)?
            .map(airport_protocol::FlightId::new),
        author_tower_id: r.get(6)?,
        text: r.get(7)?,
        closed_as,
        at: r.get(9)?,
    })
}

pub(crate) fn fetch_stored_ticket(
    conn: &Connection,
    id: i64,
) -> Result<Option<StoredTicket>, StoreError> {
    conn.query_row(
        &format!("SELECT {TICKET_SELECT} {TICKET_FROM} WHERE t.id = ?1"),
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
    pub state: Option<TicketState>,
    pub kind: TicketUpdateKind,
    pub author: &'a ActorRef,
    pub text: &'a str,
    pub closed_as: Option<CloseReason>,
    pub at: i64,
}

pub(crate) fn insert_update_tx(
    conn: &Connection,
    u: NewUpdate<'_>,
) -> Result<TicketUpdate, StoreError> {
    conn.execute(
        "INSERT INTO ticket_updates (ticket_id, state, kind, author_kind, author_agent_id, text, closed_as, at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
        params![
            u.ticket_id,
            u.state.map(state_to_str),
            kind_to_str(u.kind),
            u.author.kind_str(),
            u.author.agent_id(),
            u.text,
            u.closed_as.map(close_to_str),
            u.at
        ],
    )
    .map_err(internal)?;
    let id = conn.last_insert_rowid();
    conn.query_row(
        &format!("SELECT {UPDATE_SELECT} {UPDATE_FROM} WHERE u.id = ?1"),
        params![id],
        row_to_update,
    )
    .map_err(internal)
}

pub(crate) fn build_ticket_view(
    conn: &Connection,
    ticket: Ticket,
) -> Result<TicketView, StoreError> {
    let updates = conn
        .prepare(&format!(
            "SELECT {UPDATE_SELECT} {UPDATE_FROM} WHERE u.ticket_id = ?1 ORDER BY u.id ASC"
        ))
        .map_err(internal)?
        .query_map(params![ticket.id], row_to_update)
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)?;
    let links = links_of(conn, ticket.id)?;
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
        links,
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
    let place_key = crate::identifiers::validate_place_key("place_key", &req.place_key)
        .map_err(StoreError::BadRequest)?;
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

        let actor_ref = ActorRef::from_caller(caller);
        let insert_res = match req.id {
            Some(explicit_id) => tx.execute(
                "INSERT INTO tickets (id, place_key, title, body, state, filed_by_kind, filed_by_agent_id, parent, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, 'new', ?5, ?6, ?7, ?8, ?9)",
                params![explicit_id, place_key, title, body, actor_ref.kind_str(), actor_ref.agent_id(), new_parent, now, now],
            ),
            None => tx.execute(
                "INSERT INTO tickets (place_key, title, body, state, filed_by_kind, filed_by_agent_id, parent, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'new', ?4, ?5, ?6, ?7, ?8)",
                params![place_key, title, body, actor_ref.kind_str(), actor_ref.agent_id(), new_parent, now, now],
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
                state: Some(TicketState::New),
                kind: TicketUpdateKind::Filed,
                author: &actor_ref,
                text: "filed",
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

pub fn get_ticket(store: &Store, id: i64) -> Result<TicketView, StoreError> {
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
    let mut places_param: Vec<String> = Vec::new();
    for raw in filter.places {
        if raw.trim().is_empty() {
            continue;
        }
        let place = crate::identifiers::validate_place_key("place", &raw)
            .map_err(StoreError::BadRequest)?;
        places_param.push(place);
    }
    let tower_param = filter
        .tower_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let (holder_mode, holder_val): (&str, Option<String>) = match filter.holder {
        None => ("none", None),
        Some(HolderFilter::Flight(fid)) => ("flight", Some(fid.into_inner())),
        Some(HolderFilter::Agent(aid)) => ("agent", Some(aid.into_inner())),
        Some(HolderFilter::Human) => ("human", None),
    };
    let assigned_param = filter
        .assigned_flight_id
        .as_ref()
        .map(|fid| fid.as_str().to_string());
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
                    Some(tower_place(conn, tid)?.into_iter().collect())
                }
            }
            TokenRole::Human => match &tower_param {
                Some(tid) => {
                    let Some(tp) = tower_place(conn, tid)? else {
                        return Ok(Vec::new());
                    };
                    if !places_param.is_empty() && !places_param.iter().any(|p| p == &tp) {
                        return Ok(Vec::new());
                    }
                    Some(vec![tp])
                }
                None if !places_param.is_empty() => Some(places_param),
                None => None,
            },
        };

        let tickets: Vec<StoredTicket> = conn
            .prepare(&format!(
                "SELECT {TICKET_SELECT} {TICKET_FROM}
                 WHERE (?1 = 0 OR t.state <> 'closed')
                   AND (
                       ?2 = 'none'
                       OR (?2 = 'flight' AND t.holder_kind = 'flight' AND ha.flight_id = ?3)
                       OR (?2 = 'agent' AND t.holding_agent_id = ?3)
                       OR (?2 = 'human' AND t.holder_kind = 'human')
                   )
                   AND (?4 IS NULL OR t.assigned_flight_id = ?4)
                   AND (?5 IS NULL OR EXISTS (
                       SELECT 1 FROM ticket_labels g WHERE g.ticket_id = t.id AND g.label = ?5
                   ))
                 ORDER BY (t.state <> 'ready') ASC,
                          CASE t.state WHEN 'ready' THEN t.rank END ASC,
                          t.id ASC"
            ))
            .map_err(internal)?
            .query_map(
                params![
                    i64::from(open_only),
                    holder_mode,
                    holder_val,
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
                    &format!("SELECT {UPDATE_SELECT} {UPDATE_FROM} WHERE u.ticket_id = ?1 ORDER BY u.id DESC LIMIT 1"),
                    params![tid],
                    row_to_update,
                )
                .optional()
                .map_err(internal)?;
            let done_by: Option<String> = if stored.ticket.state == TicketState::Done {
                crate::tickets::reserved::latest_done_author(conn, tid)?
            } else {
                None
            };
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
                latest_update,
                done_by,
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
    filed_by: Option<FiledByFilter>,
) -> Result<Vec<TicketPlace>, StoreError> {
    store.with_conn(|conn| {
        let mut places = if let Some(filter) = filed_by {
            let (mode, val): (&str, Option<String>) = match filter {
                FiledByFilter::Agent(aid) => ("agent", Some(aid.into_inner())),
                FiledByFilter::Flight(fid) => ("flight", Some(fid.into_inner())),
                FiledByFilter::Human => ("human", None),
                FiledByFilter::Program => ("program", None),
            };
            conn.prepare(
                "SELECT t.place_key,
                        (SELECT tw.label FROM towers tw WHERE tw.place_key = t.place_key ORDER BY tw.created_at DESC, tw.rowid DESC LIMIT 1)
                 FROM tickets t
                 WHERE t.id IN (
                     SELECT MIN(t2.id) FROM tickets t2
                     LEFT JOIN agents fa ON fa.id = t2.filed_by_agent_id
                     WHERE (?1 = 'agent' AND t2.filed_by_agent_id = ?2)
                        OR (?1 = 'flight' AND fa.flight_id = ?2)
                        OR (?1 = 'human' AND t2.filed_by_kind = 'human')
                        OR (?1 = 'program' AND t2.filed_by_kind = 'program')
                     GROUP BY t2.place_key
                 )
                 ORDER BY t.id ASC",
            )
            .map_err(internal)?
            .query_map(params![mode, val], |r| {
                let key: String = r.get(0)?;
                let tower_label: Option<String> = r.get(1)?;
                let label = crate::identifiers::derive_place_label(&key, tower_label.as_deref());
                Ok(TicketPlace { key, label })
            })
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?
        } else {
            let mut list = conn
                .prepare(
                    "SELECT p.place_key,
                            (SELECT tw.label FROM towers tw WHERE tw.place_key = p.place_key ORDER BY tw.created_at DESC, tw.rowid DESC LIMIT 1)
                     FROM (SELECT DISTINCT place_key FROM tickets) p",
                )
                .map_err(internal)?
                .query_map([], |r| {
                    let key: String = r.get(0)?;
                    let tower_label: Option<String> = r.get(1)?;
                    let label = crate::identifiers::derive_place_label(&key, tower_label.as_deref());
                    Ok(TicketPlace { key, label })
                })
                .map_err(internal)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(internal)?;
            list.sort_by(|a, b| a.label.cmp(&b.label).then_with(|| a.key.cmp(&b.key)));
            list
        };
        match caller.role {
            TokenRole::Pilot => {
                if let Some(allowed) = &caller.place_key {
                    places.retain(|p| p.key == *allowed);
                }
            }
            TokenRole::Controller => {
                let tid = caller.tower_id.as_deref().expect("controller has tower_id");
                let own = tower_place(conn, tid)?;
                places.retain(|p| own.as_deref() == Some(p.key.as_str()));
            }
            TokenRole::Human => {}
        }
        Ok(places)
    })
}
