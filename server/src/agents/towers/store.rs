use crate::agents::flights::{ConditionEntry, FlightCondition, PlaceRef, WorkingCopyRecord};
use crate::agents::tower_exists;
use crate::agents::towers::contract::{
    ControllerNewsResponse, ControllerState, MarkControllerReadRequest, ScrubContextResponse,
    Tower, UpdateControllerStateRequest, UpdateTowerRequest,
};
use crate::store::{Store, StoreError, internal, row_to_tower};
use crate::tickets::{CloseReason, TicketState, TicketUpdate};
use rusqlite::{OptionalExtension, params};
use std::collections::HashSet;

const DEFAULT_WATCH_SECONDS: i64 = 30;
const MAX_WATCH_SECONDS: i64 = 86_400;

const TOWER_SELECT: &str = "SELECT id, place_key, place_path, repo_label, controller_terminal_key, taken_from, reports_enabled, created_at, label, folder, space_folder, repo_json, controller_json FROM towers WHERE id = ?1";

pub enum TakeUpOutcome {
    Moved,
    Forbidden,
}

fn condition_to_str(c: FlightCondition) -> &'static str {
    match c {
        FlightCondition::Ended => "ended",
        FlightCondition::Blocked => "blocked",
        FlightCondition::Error => "error",
        FlightCondition::Unplaced => "unplaced",
        FlightCondition::Shared => "shared",
        FlightCondition::Unregistered => "unregistered",
        FlightCondition::Held => "held",
        FlightCondition::Idle => "idle",
    }
}

fn str_to_condition(s: &str) -> rusqlite::Result<FlightCondition> {
    match s {
        "ended" => Ok(FlightCondition::Ended),
        "blocked" => Ok(FlightCondition::Blocked),
        "error" => Ok(FlightCondition::Error),
        "unplaced" => Ok(FlightCondition::Unplaced),
        "shared" => Ok(FlightCondition::Shared),
        "unregistered" => Ok(FlightCondition::Unregistered),
        "held" => Ok(FlightCondition::Held),
        "idle" => Ok(FlightCondition::Idle),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "condition".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn table_exists(conn: &rusqlite::Connection, name: &str) -> Result<bool, StoreError> {
    conn.query_row(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1",
        params![name],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .map(|v| v.is_some())
    .map_err(internal)
}

fn read_conditions_tx(
    conn: &rusqlite::Connection,
    tower_id: &str,
) -> Result<Vec<ConditionEntry>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT flight_terminal, condition FROM flight_conditions
             WHERE tower_id = ?1 ORDER BY flight_terminal ASC",
        )
        .map_err(internal)?;
    stmt.query_map(params![tower_id], |r| {
        Ok(ConditionEntry {
            flight_terminal: r.get(0)?,
            condition: str_to_condition(&r.get::<_, String>(1)?)?,
        })
    })
    .map_err(internal)?
    .collect::<Result<Vec<_>, _>>()
    .map_err(internal)
}

fn read_controller_state_tx(
    conn: &rusqlite::Connection,
    tower_id: &str,
) -> Result<ControllerState, StoreError> {
    let row: Option<(Option<i64>, Option<i64>)> = conn
        .query_row(
            "SELECT watch_seconds, log_cursor FROM controller_state WHERE tower_id = ?1",
            params![tower_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(internal)?;
    let (watch, cursor) = row.unwrap_or((None, None));
    let conditions = read_conditions_tx(conn, tower_id)?;
    Ok(ControllerState {
        tower_id: tower_id.to_string(),
        watch_seconds: watch.unwrap_or(DEFAULT_WATCH_SECONDS),
        log_cursor: cursor.unwrap_or(0),
        conditions,
    })
}

fn newest_ticket_update_id(conn: &rusqlite::Connection) -> Result<i64, StoreError> {
    if !table_exists(conn, "ticket_updates")? {
        return Ok(0);
    }
    conn.query_row("SELECT COALESCE(MAX(id), 0) FROM ticket_updates", [], |r| {
        r.get(0)
    })
    .map_err(internal)
}

pub fn update_tower(
    store: &Store,
    tower_id: &str,
    req: UpdateTowerRequest,
) -> Result<Option<Tower>, StoreError> {
    if req.label.as_deref().is_some_and(|s| s.trim().is_empty()) {
        return Err(StoreError::BadRequest("label must be non-empty".into()));
    }
    if req.folder.as_deref().is_some_and(|s| s.trim().is_empty()) {
        return Err(StoreError::BadRequest("folder must be non-empty".into()));
    }
    if req
        .space_folder
        .as_deref()
        .is_some_and(|s| s.trim().is_empty())
    {
        return Err(StoreError::BadRequest(
            "space_folder must be non-empty".into(),
        ));
    }
    if let Some(repo) = &req.repo
        && (repo.key.trim().is_empty()
            || repo.label.trim().is_empty()
            || repo.main.trim().is_empty())
    {
        return Err(StoreError::BadRequest(
            "repo key, label, and main must be non-empty".into(),
        ));
    }
    if let Some(ctrl) = &req.controller
        && (ctrl.terminal.trim().is_empty() || ctrl.tab.trim().is_empty())
    {
        return Err(StoreError::BadRequest(
            "controller terminal and tab must be non-empty".into(),
        ));
    }
    let repo_json = req
        .repo
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(internal)?;
    let controller_json = req
        .controller
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(internal)?;

    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let Some(existing) = tx
            .query_row(TOWER_SELECT, params![tower_id], row_to_tower)
            .optional()
            .map_err(internal)?
        else {
            return Ok(None);
        };

        let next_place_key = req
            .repo
            .as_ref()
            .map(|r| r.key.clone())
            .unwrap_or(existing.place_key);
        let next_place_path = req
            .folder
            .clone()
            .or_else(|| req.repo.as_ref().map(|r| r.main.clone()))
            .unwrap_or(existing.place_path);
        let next_repo_label = req
            .label
            .clone()
            .or_else(|| req.repo.as_ref().map(|r| r.label.clone()))
            .or(existing.repo_label);
        let next_ctrl_term = req
            .controller
            .as_ref()
            .map(|c| c.terminal.clone())
            .or(existing.controller_terminal_key);
        let next_reports = req.reports_enabled.unwrap_or(existing.reports_enabled);

        tx.execute(
            "UPDATE towers
             SET place_key = ?2,
                 place_path = ?3,
                 repo_label = ?4,
                 controller_terminal_key = ?5,
                 reports_enabled = ?6,
                 label = COALESCE(?7, label),
                 folder = COALESCE(?8, folder),
                 space_folder = COALESCE(?9, space_folder),
                 repo_json = COALESCE(?10, repo_json),
                 controller_json = COALESCE(?11, controller_json)
             WHERE id = ?1",
            params![
                tower_id,
                next_place_key,
                next_place_path,
                next_repo_label,
                next_ctrl_term,
                i64::from(next_reports),
                req.label,
                req.folder,
                req.space_folder,
                repo_json,
                controller_json,
            ],
        )
        .map_err(internal)?;

        let updated = tx
            .query_row(TOWER_SELECT, params![tower_id], row_to_tower)
            .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(Some(updated))
    })
}

pub fn get_controller_state(
    store: &Store,
    tower_id: &str,
) -> Result<Option<ControllerState>, StoreError> {
    store.with_conn(|conn| {
        if !tower_exists(conn, tower_id)? {
            return Ok(None);
        }
        read_controller_state_tx(conn, tower_id).map(Some)
    })
}

pub fn update_controller_state(
    store: &Store,
    tower_id: &str,
    req: UpdateControllerStateRequest,
) -> Result<Option<ControllerState>, StoreError> {
    if let Some(secs) = req.watch_seconds
        && !(0..=MAX_WATCH_SECONDS).contains(&secs)
    {
        return Err(StoreError::BadRequest(format!(
            "watch_seconds must be between 0 and {MAX_WATCH_SECONDS}"
        )));
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        if !tower_exists(&tx, tower_id)? {
            return Ok(None);
        }
        if let Some(secs) = req.watch_seconds {
            tx.execute(
                "INSERT INTO controller_state (tower_id, watch_seconds) VALUES (?1, ?2)
                 ON CONFLICT (tower_id) DO UPDATE SET watch_seconds = excluded.watch_seconds",
                params![tower_id, secs],
            )
            .map_err(internal)?;
        }
        if req.start_news == Some(true) {
            let current: Option<i64> = tx
                .query_row(
                    "SELECT log_cursor FROM controller_state WHERE tower_id = ?1",
                    params![tower_id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(internal)?
                .flatten();
            if current.is_none() {
                let newest = newest_ticket_update_id(&tx)?;
                tx.execute(
                    "INSERT INTO controller_state (tower_id, log_cursor) VALUES (?1, ?2)
                     ON CONFLICT (tower_id) DO UPDATE SET log_cursor = MAX(COALESCE(log_cursor, 0), excluded.log_cursor)",
                    params![tower_id, newest],
                )
                .map_err(internal)?;
            }
        }
        let state = read_controller_state_tx(&tx, tower_id)?;
        tx.commit().map_err(internal)?;
        Ok(Some(state))
    })
}

fn str_to_ticket_state(s: &str) -> rusqlite::Result<TicketState> {
    match s {
        "new" => Ok(TicketState::New),
        "ready" => Ok(TicketState::Ready),
        "claimed" => Ok(TicketState::Claimed),
        "blocked" => Ok(TicketState::Blocked),
        "done" => Ok(TicketState::Done),
        "closed" => Ok(TicketState::Closed),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "state".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

fn str_to_close_reason(s: &str) -> rusqlite::Result<CloseReason> {
    match s {
        "merged" => Ok(CloseReason::Merged),
        "dropped" => Ok(CloseReason::Dropped),
        "completed" => Ok(CloseReason::Completed),
        _ => Err(rusqlite::Error::InvalidColumnType(
            0,
            "closed_as".into(),
            rusqlite::types::Type::Text,
        )),
    }
}

pub fn get_controller_news(
    store: &Store,
    tower_id: &str,
    place: Option<&str>,
) -> Result<Option<ControllerNewsResponse>, StoreError> {
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        if !tower_exists(&tx, tower_id)? {
            return Ok(None);
        }
        let conditions = read_conditions_tx(&tx, tower_id)?;
        let has_tickets =
            table_exists(&tx, "tickets")? && table_exists(&tx, "ticket_updates")?;
        let newest = if has_tickets {
            newest_ticket_update_id(&tx)?
        } else {
            0
        };
        let current_cursor: Option<i64> = tx
            .query_row(
                "SELECT log_cursor FROM controller_state WHERE tower_id = ?1",
                params![tower_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?
            .flatten();

        let updates = match current_cursor {
            None => {
                // First news read seeds log_cursor to newest so pre-existing history is skipped.
                tx.execute(
                    "INSERT INTO controller_state (tower_id, log_cursor) VALUES (?1, ?2)
                     ON CONFLICT (tower_id) DO UPDATE SET log_cursor = MAX(COALESCE(log_cursor, 0), excluded.log_cursor)",
                    params![tower_id, newest],
                )
                .map_err(internal)?;
                Vec::new()
            }
            Some(cursor) if has_tickets => {
                let prefix = format!("{tower_id}/");
                let mut stmt = tx
                    .prepare(
                        "SELECT u.id, u.ticket_id, u.state, u.author, u.text, u.branch, u.pull, u.closed_as, u.at
                         FROM ticket_updates u
                         JOIN tickets t ON t.id = u.ticket_id
                         WHERE u.id > ?1 AND t.state <> 'closed'
                           AND (instr(u.author, ?2) = 1 OR (?3 IS NOT NULL AND t.place_key = ?3))
                         ORDER BY u.id ASC",
                    )
                    .map_err(internal)?;
                stmt.query_map(params![cursor, prefix, place], |r| {
                    let closed_as = r
                        .get::<_, Option<String>>(7)?
                        .map(|s| str_to_close_reason(&s))
                        .transpose()?;
                    Ok(TicketUpdate {
                        id: r.get(0)?,
                        ticket_id: r.get(1)?,
                        state: str_to_ticket_state(&r.get::<_, String>(2)?)?,
                        author: r.get(3)?,
                        text: r.get(4)?,
                        branch: r.get(5)?,
                        pull: r.get(6)?,
                        closed_as,
                        at: r.get(8)?,
                    })
                })
                .map_err(internal)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(internal)?
            }
            Some(_) => Vec::new(),
        };

        let cursor = newest.max(current_cursor.unwrap_or(0));
        tx.commit().map_err(internal)?;
        Ok(Some(ControllerNewsResponse {
            updates,
            cursor,
            conditions,
        }))
    })
}

pub fn mark_controller_read(
    store: &Store,
    tower_id: &str,
    req: MarkControllerReadRequest,
) -> Result<bool, StoreError> {
    if req.cursor < 0 {
        return Err(StoreError::BadRequest("cursor must be 0 or greater".into()));
    }
    if req
        .conditions
        .iter()
        .chain(req.cleared_conditions.iter())
        .any(|c| c.flight_terminal.trim().is_empty())
    {
        return Err(StoreError::BadRequest(
            "flight_terminal must be non-empty".into(),
        ));
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        if !tower_exists(&tx, tower_id)? {
            return Ok(false);
        }
        tx.execute(
            "INSERT INTO controller_state (tower_id, log_cursor) VALUES (?1, ?2)
             ON CONFLICT (tower_id) DO UPDATE SET log_cursor = MAX(COALESCE(log_cursor, 0), excluded.log_cursor)",
            params![tower_id, req.cursor],
        )
        .map_err(internal)?;
        for entry in &req.conditions {
            tx.execute(
                "INSERT OR REPLACE INTO flight_conditions (tower_id, flight_terminal, condition)
                 VALUES (?1, ?2, ?3)",
                params![tower_id, entry.flight_terminal, condition_to_str(entry.condition)],
            )
            .map_err(internal)?;
        }
        for entry in &req.cleared_conditions {
            tx.execute(
                "DELETE FROM flight_conditions
                 WHERE tower_id = ?1 AND flight_terminal = ?2 AND condition = ?3",
                params![tower_id, entry.flight_terminal, condition_to_str(entry.condition)],
            )
            .map_err(internal)?;
        }
        tx.commit().map_err(internal)?;
        Ok(true)
    })
}

pub fn take_up_controller(
    store: &Store,
    tower_id: &str,
    from_tower_id: &str,
) -> Result<TakeUpOutcome, StoreError> {
    if from_tower_id.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "from_tower_id must be non-empty".into(),
        ));
    }
    if from_tower_id == tower_id {
        return Err(StoreError::BadRequest(
            "from_tower_id must differ from tower_id".into(),
        ));
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let dest: Option<(String, Option<String>)> = tx
            .query_row(
                "SELECT place_key, taken_from FROM towers WHERE id = ?1",
                params![tower_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(internal)?;
        let src_place: Option<String> = tx
            .query_row(
                "SELECT place_key FROM towers WHERE id = ?1",
                params![from_tower_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(internal)?;
        let (Some((dest_place, dest_taken_from)), Some(src_place)) = (dest, src_place) else {
            return Ok(TakeUpOutcome::Forbidden);
        };
        if dest_place != src_place {
            return Ok(TakeUpOutcome::Forbidden);
        }
        if dest_taken_from
            .as_deref()
            .is_some_and(|existing| existing != from_tower_id)
        {
            return Ok(TakeUpOutcome::Forbidden);
        }
        tx.execute(
            "UPDATE towers SET taken_from = ?2 WHERE id = ?1",
            params![tower_id, from_tower_id],
        )
        .map_err(internal)?;
        tx.execute(
            "INSERT OR REPLACE INTO controller_state (tower_id, watch_seconds, log_cursor)
             SELECT ?1, watch_seconds, log_cursor FROM controller_state WHERE tower_id = ?2",
            params![tower_id, from_tower_id],
        )
        .map_err(internal)?;
        tx.execute(
            "DELETE FROM controller_state WHERE tower_id = ?1",
            params![from_tower_id],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(TakeUpOutcome::Moved)
    })
}

fn push_unique(out: &mut Vec<String>, seen: &mut HashSet<String>, value: Option<String>) {
    if let Some(v) = value {
        let trimmed = v.trim();
        if !trimmed.is_empty() && seen.insert(trimmed.to_string()) {
            out.push(trimmed.to_string());
        }
    }
}

pub fn get_scrub_context(
    store: &Store,
    tower_id: &str,
) -> Result<Option<ScrubContextResponse>, StoreError> {
    store.with_conn(|conn| {
        let Some(tower) = conn
            .query_row(TOWER_SELECT, params![tower_id], row_to_tower)
            .optional()
            .map_err(internal)?
        else {
            return Ok(None);
        };

        let mut place_paths = Vec::new();
        let mut seen_paths = HashSet::new();
        let mut place_keys = HashSet::new();
        place_keys.insert(tower.place_key.clone());

        push_unique(&mut place_paths, &mut seen_paths, Some(tower.place_path));
        push_unique(&mut place_paths, &mut seen_paths, tower.folder);
        push_unique(&mut place_paths, &mut seen_paths, tower.space_folder);
        if let Some(repo) = &tower.repo {
            place_keys.insert(repo.key.clone());
            push_unique(&mut place_paths, &mut seen_paths, Some(repo.main.clone()));
        }

        let mut worktrees = Vec::new();
        let mut seen_worktrees = HashSet::new();
        let mut flight_titles = Vec::new();

        {
            let mut stmt = conn
                .prepare(
                    "SELECT title, repo_json, copy_json FROM flights
                     WHERE tower_id = ?1 ORDER BY launched ASC, id ASC",
                )
                .map_err(internal)?;
            let mut rows = stmt.query(params![tower_id]).map_err(internal)?;
            while let Some(row) = rows.next().map_err(internal)? {
                let title: String = row.get(0).map_err(internal)?;
                let repo_s: String = row.get(1).map_err(internal)?;
                let copy_s: String = row.get(2).map_err(internal)?;
                flight_titles.push(title);
                if let Ok(repo) = serde_json::from_str::<PlaceRef>(&repo_s) {
                    place_keys.insert(repo.key);
                    push_unique(&mut place_paths, &mut seen_paths, Some(repo.main));
                }
                if let Ok(copy) = serde_json::from_str::<WorkingCopyRecord>(&copy_s) {
                    push_unique(&mut worktrees, &mut seen_worktrees, Some(copy.path));
                }
            }
        }

        {
            let mut stmt = conn
                .prepare(
                    "SELECT worktree FROM sessions
                     WHERE tower_id = ?1 AND worktree IS NOT NULL ORDER BY rowid DESC",
                )
                .map_err(internal)?;
            let mut rows = stmt.query(params![tower_id]).map_err(internal)?;
            while let Some(row) = rows.next().map_err(internal)? {
                let wt: Option<String> = row.get(0).map_err(internal)?;
                push_unique(&mut worktrees, &mut seen_worktrees, wt);
            }
        }

        let mut ticket_titles = Vec::new();
        if table_exists(conn, "tickets")? {
            let mut seen_titles = HashSet::new();
            let mut stmt = conn
                .prepare("SELECT title FROM tickets WHERE place_key = ?1 ORDER BY id ASC")
                .map_err(internal)?;
            let mut sorted_keys: Vec<String> = place_keys.into_iter().collect();
            sorted_keys.sort();
            for key in sorted_keys {
                let mut rows = stmt.query(params![key]).map_err(internal)?;
                while let Some(row) = rows.next().map_err(internal)? {
                    let title: String = row.get(0).map_err(internal)?;
                    push_unique(&mut ticket_titles, &mut seen_titles, Some(title));
                }
            }
        }

        Ok(Some(ScrubContextResponse {
            reports_enabled: tower.reports_enabled,
            place_paths,
            worktrees,
            flight_titles,
            ticket_titles,
        }))
    })
}
