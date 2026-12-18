use crate::store::{StoreError, internal};
use crate::tickets::contract::TicketUpdate;
use crate::tickets::store::row_to_update;
use rusqlite::{Connection, params};

// Shared legacy literal matching `WORKSPACE_GONE` in `core/store/tickets/names.ts`:
// written on `released` updates when closing flights of an earlier tower whose workspace is gone.
const WORKSPACE_GONE: &str = "its tower's workspace is gone";

// Callers pairing this with `controller_news` must run both inside the same SQLite transaction
// so the returned cursor and updates come from the same read snapshot.
pub(crate) fn newest_update_id(conn: &Connection) -> Result<i64, StoreError> {
    conn.query_row("SELECT COALESCE(MAX(id), 0) FROM ticket_updates", [], |r| {
        r.get(0)
    })
    .map_err(internal)
}

pub(crate) fn controller_filed_open_places(
    conn: &Connection,
    tower_id: &str,
) -> Result<Vec<String>, StoreError> {
    let controller_actor = format!("controller:{tower_id}");
    conn.prepare(
        "SELECT DISTINCT place_key
         FROM tickets
         WHERE state <> 'closed' AND filed_by = ?1
         ORDER BY place_key ASC",
    )
    .map_err(internal)?
    .query_map(params![controller_actor], |r| r.get(0))
    .map_err(internal)?
    .collect::<Result<Vec<String>, _>>()
    .map_err(internal)
}

// Only other pilots' initial filings are subject to known places and the place selector.
// Own-pilot reports (including blocked) and workspace-gone releases can be in any place.
pub(crate) fn controller_news(
    conn: &Connection,
    tower_id: &str,
    places: &[String],
    place: Option<&str>,
    after: i64,
) -> Result<Vec<TicketUpdate>, StoreError> {
    let place_filter = place.map(str::trim).filter(|s| !s.is_empty());
    let places_json = serde_json::to_string(places).map_err(internal)?;
    let own_pilot_prefix = format!("{tower_id}/");
    let controller_actor = format!("controller:{tower_id}");

    conn.prepare(
        "SELECT u.id, u.ticket_id, u.state, u.author, u.text, u.branch, u.pull, u.closed_as, u.at
         FROM ticket_updates u
         JOIN tickets t ON t.id = u.ticket_id
         WHERE u.id > ?1
           AND t.state <> 'closed'
           AND (
               (
                   instr(u.author, 'controller:') <> 1
                   AND instr(u.author, ?4) = 1
                   AND instr(substr(u.author, length(?4) + 1), '@') > 0
                   AND (
                       u.state IN ('blocked', 'done', 'ready')
                       OR (
                           u.state = 'new'
                           AND NOT EXISTS (
                               SELECT 1 FROM ticket_updates u2
                               WHERE u2.ticket_id = u.ticket_id AND u2.id < u.id
                           )
                       )
                   )
               )
               OR (
                   u.state = 'new'
                   AND instr(u.author, 'controller:') <> 1
                   AND u.author <> 'human'
                   AND instr(u.author, ?4) <> 1
                   AND instr(u.author, '/') > 1
                   AND instr(substr(u.author, instr(u.author, '/') + 1), '@') > 0
                   AND t.place_key IN (SELECT value FROM json_each(?2))
                   AND (?3 IS NULL OR t.place_key = ?3)
                   AND NOT EXISTS (
                       SELECT 1 FROM ticket_updates u2
                       WHERE u2.ticket_id = u.ticket_id AND u2.id < u.id
                   )
               )
               OR (
                   u.state = 'ready'
                   AND u.author = ?5
                   AND instr(u.text, ?6) = 1
               )
           )
         ORDER BY u.id ASC",
    )
    .map_err(internal)?
    .query_map(
        params![
            after,
            places_json,
            place_filter,
            own_pilot_prefix,
            controller_actor,
            WORKSPACE_GONE,
        ],
        row_to_update,
    )
    .map_err(internal)?
    .collect::<Result<Vec<_>, _>>()
    .map_err(internal)
}

pub(crate) fn open_ticket_titles(
    conn: &Connection,
    places: &[String],
) -> Result<Vec<String>, StoreError> {
    let places_json = serde_json::to_string(places).map_err(internal)?;
    conn.prepare(
        "SELECT t.title
         FROM tickets t
         WHERE t.state <> 'closed'
           AND t.place_key IN (SELECT value FROM json_each(?1))
         ORDER BY t.id ASC",
    )
    .map_err(internal)?
    .query_map(params![places_json], |r| r.get(0))
    .map_err(internal)?
    .collect::<Result<Vec<String>, _>>()
    .map_err(internal)
}
