use crate::store::{StoreError, internal};
use crate::tickets::contract::TicketUpdate;
use crate::tickets::store::row_to_update;
use rusqlite::{Connection, params};

// Shared legacy literal matching `WORKSPACE_GONE` in `core/store/tickets/names.ts`:
// written on `release_workspace_gone` updates when closing flights of an earlier tower whose workspace is gone.
pub(crate) const WORKSPACE_GONE: &str = "its tower's workspace is gone";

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
/// Away-repo flights are unsupported in server mode, so news is scoped strictly to `tower_place`.
/// Newly filed pilot tickets in `tower_place` surface for every tower sharing that place; pilot updates to
/// `blocked`, `done`, or `ready` surface only for `tower_id`'s own flights and only when they change state
/// (same-state pilot notes stay silent).
/// Session-ended / flight-closed `release-all` updates (authored by the tower's controller or `human`) are told
/// from a controller's deliberate return to `ready` (promote `new -> ready`, return `done -> ready`, or releasing
/// a self-claimed ticket) by requiring the immediately preceding state to be `claimed` or `blocked` with a pilot
/// of `tower_id` as the most recent claimant.
pub(crate) fn controller_news(
    conn: &Connection,
    tower_id: &str,
    tower_place: &str,
    place_param: Option<&str>,
    after: i64,
) -> Result<Vec<TicketUpdate>, StoreError> {
    if place_param
        .map(str::trim)
        .is_some_and(|key| !key.is_empty() && key != tower_place)
    {
        return Ok(Vec::new());
    }
    let controller_actor = format!("controller:{tower_id}");
    let tower_prefix = format!("{tower_id}/");

    conn.prepare(
        "SELECT u.id, u.ticket_id, u.state, u.kind, u.author, u.text, u.branch, u.pull, u.closed_as, u.at
         FROM ticket_updates u
         JOIN tickets t ON t.id = u.ticket_id
         WHERE u.id > ?1
           AND t.state <> 'closed'
           AND t.place_key = ?2
           AND (
               (
                   instr(u.author, 'controller:') <> 1
                   AND instr(u.author, '/') > 1
                   AND instr(substr(u.author, instr(u.author, '/') + 1), '@') > 0
                   AND (
                       u.kind = 'filed'
                       OR (
                           instr(u.author, ?4) = 1
                           AND u.kind IN ('block', 'done', 'release')
                       )
                   )
               )
               OR (
                   u.kind = 'release_workspace_gone'
                   AND u.author = ?3
               )
               OR (
                   u.kind = 'release_session_end'
                   AND instr(
                       COALESCE(
                           (
                               SELECT u3.author FROM ticket_updates u3
                               WHERE u3.ticket_id = u.ticket_id
                                 AND u3.id < u.id
                                 AND u3.kind IN ('claim', 'takeover')
                               ORDER BY u3.id DESC LIMIT 1
                           ),
                           ''
                       ),
                       ?4
                   ) = 1
               )
           )
         ORDER BY u.id ASC",
    )
    .map_err(internal)?
    .query_map(
        params![after, tower_place, controller_actor, tower_prefix],
        row_to_update,
    )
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
