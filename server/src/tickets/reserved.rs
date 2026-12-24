//! Single source of truth for open-ticket actor reservations and `done_by` lookup.

use std::collections::HashSet;

use rusqlite::{Connection, OptionalExtension, params};

use crate::store::{Store, StoreError, internal};

/// SQL returning the latest `kind = 'done'` update author (the flight's callsign for pilots,
/// else `"human"`, `"program"`, or `"controller:<tower>"`).
pub(crate) const DONE_BY_SQL: &str = "
    SELECT CASE u.author_kind
        WHEN 'human' THEN 'human'
        WHEN 'program' THEN 'program'
        ELSE CASE ua.kind
            WHEN 'controller' THEN 'controller:' || ua.tower_id
            ELSE uf.callsign
        END
    END
    FROM ticket_updates u
    LEFT JOIN agents ua ON ua.id = u.author_agent_id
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
    let row: Option<(Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT ua.tower_id, ua.flight_id
             FROM ticket_updates u
             LEFT JOIN agents ua ON ua.id = u.author_agent_id AND u.author_kind = 'agent' AND ua.kind = 'pilot'
             WHERE u.ticket_id = ?1 AND u.kind = 'done'
             ORDER BY u.id DESC LIMIT 1",
            params![ticket_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(internal)?;
    Ok(match row {
        Some((Some(tower), Some(fid))) => Some((tower, airport_protocol::FlightId::new(fid))),
        _ => None,
    })
}
/// Returns the callsigns of pilots of `tower_id` who either hold an open ticket or authored the
/// latest `done` update on an open ticket without a holder.
pub fn reserved_callsigns_in_tower(
    store: &Store,
    tower_id: &str,
) -> Result<HashSet<String>, StoreError> {
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT hf.callsign
                 FROM tickets t
                 JOIN agents ha ON ha.id = t.holding_agent_id
                 JOIN flights hf ON hf.id = ha.flight_id
                 WHERE t.state IN ('new', 'ready', 'claimed', 'blocked', 'done')
                   AND t.holder_kind = 'flight'
                   AND ha.kind = 'pilot'
                   AND hf.tower_id = ?1
                 UNION
                 SELECT uf.callsign
                 FROM tickets t
                 JOIN ticket_updates u ON u.id = (
                     SELECT u2.id
                     FROM ticket_updates u2
                     WHERE u2.ticket_id = t.id AND u2.kind = 'done'
                     ORDER BY u2.id DESC
                     LIMIT 1
                 )
                 JOIN agents ua ON ua.id = u.author_agent_id
                 JOIN flights uf ON uf.id = ua.flight_id
                 WHERE t.state = 'done'
                   AND t.holder_kind IS NULL
                   AND u.author_kind = 'agent'
                   AND ua.kind = 'pilot'
                   AND uf.tower_id = ?1",
            )
            .map_err(internal)?;
        stmt.query_map(params![tower_id], |r| r.get(0))
            .map_err(internal)?
            .collect::<Result<HashSet<String>, _>>()
            .map_err(internal)
    })
}
