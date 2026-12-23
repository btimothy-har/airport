use crate::store::{StoreError, internal};
use crate::tickets::actors::ActorRef;
use crate::tickets::contract::{TicketLink, TicketLinkKind};
use rusqlite::{Connection, params};

pub const TICKET_LINKS_DDL: &str = "
CREATE TABLE IF NOT EXISTS ticket_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id INTEGER NOT NULL REFERENCES tickets(id),
    kind TEXT NOT NULL CHECK (kind IN ('branch', 'pull')),
    value TEXT NOT NULL CHECK (length(trim(value)) > 0),
    author_kind TEXT NOT NULL CHECK (author_kind IN ('agent', 'human', 'program')),
    author_agent_id TEXT REFERENCES agents(id) ON DELETE RESTRICT,
    update_id INTEGER REFERENCES ticket_updates(id),
    at INTEGER NOT NULL,
    CHECK (
        (author_kind = 'agent' AND author_agent_id IS NOT NULL)
        OR (author_kind IN ('human', 'program') AND author_agent_id IS NULL)
    )
);
CREATE INDEX IF NOT EXISTS idx_ticket_links_ticket ON ticket_links (ticket_id, kind, id);";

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
    author: &ActorRef,
    update_id: Option<i64>,
    at: i64,
) -> Result<TicketLink, StoreError> {
    conn.execute(
        "INSERT INTO ticket_links (ticket_id, kind, value, author_kind, author_agent_id, update_id, at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            ticket_id,
            link_kind_to_str(kind),
            value,
            author.kind_str(),
            author.agent_id(),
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
        author: author.display().to_string(),
        update_id,
        at,
    })
}

pub(crate) fn links_of(conn: &Connection, ticket_id: i64) -> Result<Vec<TicketLink>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT l.id, l.ticket_id, l.kind, l.value,
                    CASE l.author_kind
                        WHEN 'human' THEN 'human'
                        WHEN 'program' THEN 'program'
                        ELSE CASE la.kind
                            WHEN 'controller' THEN 'controller:' || la.tower_id
                            ELSE la.tower_id || '/' || COALESCE(lf.callsign, '') || '@' || COALESCE(last.terminal, '')
                        END
                    END,
                    l.update_id, l.at
             FROM ticket_links l
             LEFT JOIN agents la ON la.id = l.author_agent_id
             LEFT JOIN agent_state last ON last.agent_id = la.id
             LEFT JOIN flights lf ON lf.id = la.flight_id
             WHERE l.ticket_id = ?1 ORDER BY l.id ASC",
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
