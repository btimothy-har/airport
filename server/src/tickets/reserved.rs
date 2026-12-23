//! Single source of truth for open-ticket actor reservations and `done_by` lookup.

use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension, params};

use crate::store::{Store, StoreError, internal};

/// SQL returning the latest `kind = 'done'` update author display text for a ticket.
pub(crate) const DONE_BY_SQL: &str = "
    SELECT CASE u.author_kind
        WHEN 'human' THEN 'human'
        WHEN 'program' THEN 'program'
        ELSE CASE ua.kind
            WHEN 'controller' THEN 'controller:' || ua.tower_id
            ELSE ua.tower_id || '/' || COALESCE(uf.callsign, '') || '@' || COALESCE(uast.terminal, '')
        END
    END
    FROM ticket_updates u
    LEFT JOIN agents ua ON ua.id = u.author_agent_id
    LEFT JOIN agent_state uast ON uast.agent_id = ua.id
    LEFT JOIN flights uf ON uf.id = ua.flight_id
    WHERE u.ticket_id = ?1 AND u.kind = 'done'
    ORDER BY u.id DESC LIMIT 1";

pub(crate) fn latest_done_author(
    conn: &Connection,
    ticket_id: i64,
) -> Result<Option<String>, StoreError> {
    conn.query_row(DONE_BY_SQL, params![ticket_id], |r| r.get(0))
        .optional()
        .map_err(internal)
}

pub(crate) fn latest_done_flight_id(
    conn: &Connection,
    ticket_id: i64,
) -> Result<Option<(String, airport_protocol::FlightId)>, StoreError> {
    conn.query_row(
        "SELECT ua.tower_id, ua.flight_id
         FROM ticket_updates u
         JOIN agents ua ON ua.id = u.author_agent_id
         WHERE u.ticket_id = ?1 AND u.kind = 'done' AND ua.flight_id IS NOT NULL
         ORDER BY u.id DESC LIMIT 1",
        params![ticket_id],
        |r| {
            Ok((
                r.get(0)?,
                airport_protocol::FlightId::new(r.get::<_, String>(1)?),
            ))
        },
    )
    .optional()
    .map_err(internal)
}
/// Returns every open ticket's active actor (`holder`, or `latest_done_author` when `state = 'done'`)
/// whose session key starts with `prefix`.
pub fn open_ticket_actors_with_prefix(
    store: &Store,
    prefix: &str,
) -> Result<HashSet<String>, StoreError> {
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT t.id, t.state,
                        CASE t.holder_kind
                            WHEN 'human' THEN 'human'
                            WHEN 'controller' THEN 'controller:' || ha.tower_id
                            WHEN 'flight' THEN hf.tower_id || '/' || hf.callsign || '@' || COALESCE(hast.terminal, '')
                            ELSE NULL
                        END
                 FROM tickets t
                 LEFT JOIN agents ha ON ha.id = t.holding_agent_id
                 LEFT JOIN agent_state hast ON hast.agent_id = ha.id
                 LEFT JOIN flights hf ON hf.id = t.holding_flight_id
                 WHERE t.state IN ('new', 'ready', 'claimed', 'blocked', 'done')",
            )
            .map_err(internal)?;
        let rows: Vec<(i64, String, Option<String>)> = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        drop(stmt);
        let mut out = HashSet::new();
        for (tid, state, holder) in rows {
            let actor = if let Some(h) = holder {
                Some(h)
            } else if state == "done" {
                latest_done_author(conn, tid)?
            } else {
                None
            };
            if let Some(a) = actor
                && a.starts_with(prefix)
            {
                out.insert(a);
            }
        }
        Ok(out)
    })
}
