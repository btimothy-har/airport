use crate::store::{StoreError, internal};
use crate::tickets::actors::{UPDATE_FROM, UPDATE_SELECT};
use crate::tickets::contract::TicketUpdate;
use crate::tickets::store::row_to_update;
use rusqlite::{Connection, params};
// Callers pairing this with `controller_news` must run both inside the same SQLite transaction
// so the returned cursor and updates come from the same read snapshot.
pub(crate) fn newest_update_id(conn: &Connection) -> Result<i64, StoreError> {
    conn.query_row("SELECT COALESCE(MAX(id), 0) FROM ticket_updates", [], |r| {
        r.get(0)
    })
    .map_err(internal)
}

/// Returns unread ticket updates for `tower_id`'s controller in `tower_place`.
///
/// Away-repo flights are unsupported, so news is scoped strictly to `tower_place`.
/// Filters directly on `ticket_updates.kind`: pilot `filed` updates in `tower_place` surface for every
/// tower sharing that place; `block`, `done`, and `release` surface for `tower_id`'s own pilots;
/// `release_session_end` surfaces when the latest prior `claim`/`takeover` author belongs to `tower_id`.
pub(crate) fn controller_news(
    conn: &Connection,
    tower_id: &str,
    tower_place: &str,
    after: i64,
) -> Result<Vec<TicketUpdate>, StoreError> {
    conn.prepare(&format!(
        "SELECT {UPDATE_SELECT} {UPDATE_FROM}
         JOIN tickets t ON t.id = u.ticket_id
         WHERE u.id > ?1
           AND t.state <> 'closed'
           AND t.place_key = ?2
           AND (
               (
                   u.author_kind = 'agent'
                   AND ua.kind = 'pilot'
                   AND (
                       u.kind = 'filed'
                       OR (
                           ua.tower_id = ?3
                           AND u.kind IN ('block', 'done', 'release')
                       )
                   )
               )
               OR (
                   u.kind = 'release_session_end'
                   AND EXISTS (
                       SELECT 1 FROM ticket_updates u3
                       JOIN agents a3 ON a3.id = u3.author_agent_id
                       WHERE u3.id = (
                           SELECT MAX(u4.id) FROM ticket_updates u4
                           WHERE u4.ticket_id = u.ticket_id
                             AND u4.id < u.id
                             AND u4.kind IN ('claim', 'takeover')
                       )
                       AND a3.kind = 'pilot'
                       AND a3.tower_id = ?3
                   )
               )
           )
         ORDER BY u.id ASC"
    ))
    .map_err(internal)?
    .query_map(params![after, tower_place, tower_id], row_to_update)
    .map_err(internal)?
    .collect::<Result<Vec<_>, _>>()
    .map_err(internal)
}

pub(crate) fn open_ticket_titles(
    conn: &Connection,
    tower_place: &str,
) -> Result<Vec<String>, StoreError> {
    conn.prepare(
        "SELECT t.title
         FROM tickets t
         WHERE t.state <> 'closed'
           AND t.place_key = ?1
         ORDER BY t.id ASC",
    )
    .map_err(internal)?
    .query_map(params![tower_place], |r| r.get(0))
    .map_err(internal)?
    .collect::<Result<Vec<String>, _>>()
    .map_err(internal)
}
