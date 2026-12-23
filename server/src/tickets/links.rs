use crate::store::{StoreError, internal};
use crate::tickets::contract::{TicketLink, TicketLinkKind};
use rusqlite::{Connection, params};

pub const TICKET_LINKS_DDL: &str = "
CREATE TABLE IF NOT EXISTS ticket_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id),
    kind TEXT NOT NULL CHECK (kind IN ('branch', 'pull')),
    value TEXT NOT NULL CHECK (length(trim(value)) > 0),
    author TEXT NOT NULL,
    update_id INTEGER REFERENCES ticket_updates(id),
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ticket_links_ticket ON ticket_links (ticket_id, kind, id);";

pub(crate) const TICKET_SELECT: &str = "t.id, t.place_key, t.place_label, t.title, t.body, t.state, t.rank, t.filed_by, t.holder, t.holder_flight, t.assigned_to, t.claimed_at, (SELECT l.value FROM ticket_links l WHERE l.ticket_id = t.id AND l.kind = 'branch' ORDER BY l.id DESC LIMIT 1), (SELECT l.value FROM ticket_links l WHERE l.ticket_id = t.id AND l.kind = 'pull' ORDER BY l.id DESC LIMIT 1), t.closed_as, t.parent, t.created_at, t.updated_at";

pub fn link_kind_to_str(k: TicketLinkKind) -> &'static str {
    match k {
        TicketLinkKind::Branch => "branch",
        TicketLinkKind::Pull => "pull",
    }
}

pub fn str_to_link_kind(s: &str) -> rusqlite::Result<TicketLinkKind> {
    match s {
        "branch" => Ok(TicketLinkKind::Branch),
        "pull" => Ok(TicketLinkKind::Pull),
        other => Err(rusqlite::Error::FromSqlConversionFailure(
            0,
            rusqlite::types::Type::Text,
            format!("unknown ticket link kind {other:?}").into(),
        )),
    }
}

pub(crate) fn insert_link_tx(
    conn: &Connection,
    ticket_id: i64,
    kind: TicketLinkKind,
    value: &str,
    author: &str,
    update_id: Option<i64>,
    at: i64,
) -> Result<TicketLink, StoreError> {
    conn.execute(
        "INSERT INTO ticket_links (ticket_id, kind, value, author, update_id, at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            ticket_id,
            link_kind_to_str(kind),
            value,
            author,
            update_id,
            at
        ],
    )
    .map_err(internal)?;
    Ok(TicketLink {
        id: conn.last_insert_rowid(),
        ticket_id,
        kind,
        value: value.to_string(),
        author: author.to_string(),
        update_id,
        at,
    })
}

pub(crate) fn links_of(conn: &Connection, ticket_id: i64) -> Result<Vec<TicketLink>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT id, ticket_id, kind, value, author, update_id, at
             FROM ticket_links WHERE ticket_id = ?1 ORDER BY id ASC",
        )
        .map_err(internal)?;
    stmt.query_map(params![ticket_id], |r| {
        Ok(TicketLink {
            id: r.get(0)?,
            ticket_id: r.get(1)?,
            kind: str_to_link_kind(&r.get::<_, String>(2)?)?,
            value: r.get(3)?,
            author: r.get(4)?,
            update_id: r.get(5)?,
            at: r.get(6)?,
        })
    })
    .map_err(internal)?
    .collect::<Result<Vec<_>, _>>()
    .map_err(internal)
}
