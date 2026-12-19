use crate::agents::flights::{ConditionEntry, FlightCondition, store::list_flights_conn};
use crate::agents::towers::contract::{
    ControllerNewsResponse, ControllerState, FolderClaim, MarkControllerReadRequest,
    ScrubContextResponse, Tower, UpdateControllerStateRequest, UpdateTowerRequest,
};
use crate::message_board::store::unread_pilot_posts;
use crate::store::{Store, StoreError, TOWER_COLS, internal, now_ms, row_to_tower};
use crate::tickets::news::{controller_news, newest_update_id, open_ticket_titles};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashSet;

const DEFAULT_WATCH_SECONDS: i64 = 30;
const MAX_WATCH_SECONDS: i64 = 86_400;

pub(crate) fn require_tower(conn: &Connection, tower_id: &str) -> Result<(), StoreError> {
    conn.query_row("SELECT 1 FROM towers WHERE id = ?1", [tower_id], |r| {
        r.get::<_, i64>(0)
    })
    .optional()
    .map_err(internal)?
    .ok_or_else(|| StoreError::NotFound(format!("tower '{tower_id}' not found")))?;
    Ok(())
}

fn tower_place_key(conn: &Connection, tower_id: &str) -> Result<String, StoreError> {
    conn.query_row(
        "SELECT place_key FROM towers WHERE id = ?1",
        params![tower_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(internal)?
    .ok_or_else(|| StoreError::NotFound(format!("tower '{tower_id}' not found")))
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

fn validate_condition_entry(entry: &ConditionEntry) -> Result<(), StoreError> {
    if entry.flight_terminal.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "flight_terminal must be non-empty".into(),
        ));
    }
    if let Some(n) = entry.hold_number {
        if entry.condition != FlightCondition::Held {
            return Err(StoreError::BadRequest(
                "hold_number is only allowed when condition is 'held'".into(),
            ));
        }
        if n < 1 {
            return Err(StoreError::BadRequest(
                "hold_number must be 1 or greater".into(),
            ));
        }
    }
    Ok(())
}

fn read_conditions(
    conn: &rusqlite::Connection,
    tower_id: &str,
) -> Result<Vec<ConditionEntry>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT flight_terminal, condition, hold_number FROM flight_conditions
             WHERE tower_id = ?1 ORDER BY flight_terminal ASC",
        )
        .map_err(internal)?;
    stmt.query_map(params![tower_id], |r| {
        Ok(ConditionEntry {
            flight_terminal: r.get(0)?,
            condition: str_to_condition(&r.get::<_, String>(1)?)?,
            hold_number: r.get(2)?,
        })
    })
    .map_err(internal)?
    .collect::<Result<Vec<_>, _>>()
    .map_err(internal)
}

fn read_controller_state(
    conn: &rusqlite::Connection,
    tower_id: &str,
) -> Result<ControllerState, StoreError> {
    let row: Option<(Option<i64>, Option<i64>, Option<i64>)> = conn
        .query_row(
            "SELECT watch_seconds, log_cursor, post_cursor FROM controller_state WHERE tower_id = ?1",
            params![tower_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()
        .map_err(internal)?;
    let (watch, cursor, post_cursor) = row.unwrap_or((None, None, None));
    let conditions = read_conditions(conn, tower_id)?;
    Ok(ControllerState {
        tower_id: tower_id.to_string(),
        watch_seconds: watch.unwrap_or(DEFAULT_WATCH_SECONDS),
        log_cursor: cursor.unwrap_or(0),
        post_cursor: post_cursor.unwrap_or(0),
        conditions,
    })
}

fn seed_log_cursor(
    tx: &rusqlite::Transaction<'_>,
    tower_id: &str,
    cursor: i64,
) -> Result<(), StoreError> {
    tx.execute(
        "INSERT INTO controller_state (tower_id, log_cursor) VALUES (?1, ?2)
         ON CONFLICT (tower_id) DO UPDATE SET log_cursor = COALESCE(log_cursor, excluded.log_cursor)",
        params![tower_id, cursor],
    )
    .map_err(internal)?;
    Ok(())
}

pub fn update_tower(
    store: &Store,
    tower_id: &str,
    req: UpdateTowerRequest,
) -> Result<Tower, StoreError> {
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
    if let Some(repo) = &req.repo {
        if repo.folder == Some(true) {
            return Err(StoreError::BadRequest(
                "tower repo cannot be a folder place".into(),
            ));
        }
        if repo.key.trim().is_empty() || repo.label.trim().is_empty() || repo.main.trim().is_empty()
        {
            return Err(StoreError::BadRequest(
                "repo key, label, and main must be non-empty".into(),
            ));
        }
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

    let select_sql = format!("SELECT {TOWER_COLS} FROM towers WHERE id = ?1");
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let Some(existing) = tx
            .query_row(&select_sql, params![tower_id], row_to_tower)
            .optional()
            .map_err(internal)?
        else {
            return Err(StoreError::NotFound(format!(
                "tower '{tower_id}' not found"
            )));
        };

        if let (Some(prev), Some(next)) = (&existing.repo, &req.repo)
            && prev.key != next.key
        {
            return Err(StoreError::BadRequest(
                "tower repo cannot be changed to a different repository".into(),
            ));
        }

        // Derive legacy columns from the merged state so concurrent PATCHes are order-independent,
        // and keep place_key immutable after creation.
        let merged_repo = req.repo.as_ref().or(existing.repo.as_ref());
        let merged_label = req.label.as_ref().or(existing.label.as_ref());
        let merged_folder = req.folder.as_ref().or(existing.folder.as_ref());

        let next_place_path = merged_repo
            .map(|r| r.main.clone())
            .or_else(|| merged_folder.cloned())
            .unwrap_or(existing.place_path);
        let next_repo_label = merged_repo
            .map(|r| r.label.clone())
            .or_else(|| merged_label.cloned())
            .or(existing.repo_label);
        let next_ctrl_term = req
            .controller
            .as_ref()
            .map(|c| c.terminal.clone())
            .or(existing.controller_terminal_key);
        let next_reports = req.reports_enabled.unwrap_or(existing.reports_enabled);

        tx.execute(
            "UPDATE towers
             SET place_path = ?2,
                 repo_label = ?3,
                 controller_terminal_key = ?4,
                 reports_enabled = ?5,
                 label = COALESCE(?6, label),
                 folder = COALESCE(?7, folder),
                 space_folder = COALESCE(?8, space_folder),
                 repo_json = COALESCE(?9, repo_json),
                 controller_json = COALESCE(?10, controller_json)
             WHERE id = ?1",
            params![
                tower_id,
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
            .query_row(&select_sql, params![tower_id], row_to_tower)
            .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(updated)
    })
}

pub fn get_controller_state(store: &Store, tower_id: &str) -> Result<ControllerState, StoreError> {
    store.with_conn(|conn| {
        require_tower(conn, tower_id)?;
        read_controller_state(conn, tower_id)
    })
}

pub fn update_controller_state(
    store: &Store,
    tower_id: &str,
    req: UpdateControllerStateRequest,
) -> Result<ControllerState, StoreError> {
    if let Some(secs) = req.watch_seconds
        && !(0..=MAX_WATCH_SECONDS).contains(&secs)
    {
        return Err(StoreError::BadRequest(format!(
            "watch_seconds must be between 0 and {MAX_WATCH_SECONDS}"
        )));
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        require_tower(&tx, tower_id)?;
        if let Some(secs) = req.watch_seconds {
            tx.execute(
                "INSERT INTO controller_state (tower_id, watch_seconds) VALUES (?1, ?2)
                 ON CONFLICT (tower_id) DO UPDATE SET watch_seconds = excluded.watch_seconds",
                params![tower_id, secs],
            )
            .map_err(internal)?;
        }
        if req.start_news == Some(true) {
            let newest = newest_update_id(&tx)?;
            seed_log_cursor(&tx, tower_id, newest)?;
        }
        let state = read_controller_state(&tx, tower_id)?;
        tx.commit().map_err(internal)?;
        Ok(state)
    })
}

pub fn get_controller_news(
    store: &Store,
    tower_id: &str,
    place: Option<&str>,
) -> Result<ControllerNewsResponse, StoreError> {
    let validated_place = match place {
        Some(raw) if !raw.trim().is_empty() => Some(
            crate::identifiers::validate_place_key("place", raw).map_err(StoreError::BadRequest)?,
        ),
        _ => None,
    };
    store.with_conn(|conn| {
        // Single transaction keeps `newest_update_id` and `controller_news` on the same
        // SQLite snapshot so the returned cursor matches the updates window.
        let tx = conn.transaction().map_err(internal)?;
        let tower_place = tower_place_key(&tx, tower_id)?;
        let conditions = read_conditions(&tx, tower_id)?;
        let existing: Option<(Option<i64>, Option<i64>)> = tx
            .query_row(
                "SELECT log_cursor, post_cursor FROM controller_state WHERE tower_id = ?1",
                params![tower_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(internal)?;
        let (existing_cursor, existing_post_cursor) = existing.unwrap_or((None, None));
        let newest = newest_update_id(&tx)?;
        let (updates, cursor) = match existing_cursor {
            None => {
                seed_log_cursor(&tx, tower_id, newest)?;
                (Vec::new(), newest)
            }
            Some(after) => {
                let updates = controller_news(
                    &tx,
                    tower_id,
                    &tower_place,
                    validated_place.as_deref(),
                    after,
                )?;
                (updates, after.max(newest))
            }
        };
        // Pilot posts are never seeded on read so posts written before the controller's
        // first poll stay unread until explicitly marked read.
        let after_post = existing_post_cursor.unwrap_or(0);
        let posts = unread_pilot_posts(&tx, tower_id, after_post)?;
        let post_cursor = after_post.max(posts.last().map(|p| p.id).unwrap_or(0));
        tx.commit().map_err(internal)?;
        Ok(ControllerNewsResponse {
            updates,
            cursor,
            posts,
            post_cursor,
            conditions,
        })
    })
}

pub fn mark_controller_read(
    store: &Store,
    tower_id: &str,
    req: MarkControllerReadRequest,
) -> Result<(), StoreError> {
    if req.cursor < 0 {
        return Err(StoreError::BadRequest("cursor must be 0 or greater".into()));
    }
    if let Some(pc) = req.post_cursor
        && pc < 0
    {
        return Err(StoreError::BadRequest(
            "post_cursor must be 0 or greater".into(),
        ));
    }
    for entry in req.conditions.iter().chain(req.cleared_conditions.iter()) {
        validate_condition_entry(entry)?;
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        require_tower(&tx, tower_id)?;
        tx.execute(
            "INSERT INTO controller_state (tower_id, log_cursor, post_cursor) VALUES (?1, ?2, ?3)
             ON CONFLICT (tower_id) DO UPDATE SET
                 log_cursor = MAX(COALESCE(log_cursor, 0), excluded.log_cursor),
                 post_cursor = CASE
                     WHEN excluded.post_cursor IS NULL THEN post_cursor
                     ELSE MAX(COALESCE(post_cursor, 0), excluded.post_cursor)
                 END",
            params![tower_id, req.cursor, req.post_cursor],
        )
        .map_err(internal)?;
        for entry in &req.conditions {
            tx.execute(
                "INSERT OR REPLACE INTO flight_conditions (tower_id, flight_terminal, condition, hold_number)
                 VALUES (?1, ?2, ?3, ?4)",
                params![
                    tower_id,
                    entry.flight_terminal,
                    condition_to_str(entry.condition),
                    entry.hold_number,
                ],
            )
            .map_err(internal)?;
        }
        for entry in &req.cleared_conditions {
            tx.execute(
                "DELETE FROM flight_conditions
                 WHERE tower_id = ?1
                   AND flight_terminal = ?2
                   AND condition = ?3
                   AND hold_number IS ?4",
                params![
                    tower_id,
                    entry.flight_terminal,
                    condition_to_str(entry.condition),
                    entry.hold_number,
                ],
            )
            .map_err(internal)?;
        }
        tx.commit().map_err(internal)?;
        Ok(())
    })
}

pub fn take_up_controller(
    store: &Store,
    tower_id: &str,
    from_tower_id: &str,
) -> Result<(), StoreError> {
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
        let src: Option<(String, i64)> = tx
            .query_row(
                "SELECT place_key, reports_enabled FROM towers WHERE id = ?1",
                params![from_tower_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(internal)?;
        let (Some((dest_place, dest_taken_from)), Some((src_place, src_reports))) = (dest, src)
        else {
            return Err(StoreError::Forbidden(
                "cannot take up controller from that tower".into(),
            ));
        };
        if dest_place != src_place {
            return Err(StoreError::Forbidden(
                "cannot take up controller from a tower in another place".into(),
            ));
        }
        if dest_taken_from
            .as_deref()
            .is_some_and(|existing| existing != from_tower_id)
        {
            return Err(StoreError::Forbidden(
                "tower already took up another controller".into(),
            ));
        }
        let already_taken_by_other: bool = tx
            .query_row(
                "SELECT 1 FROM towers WHERE taken_from = ?1 AND id <> ?2 LIMIT 1",
                params![from_tower_id, tower_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map_err(internal)?
            .is_some();
        if already_taken_by_other {
            return Err(StoreError::Forbidden(
                "source tower was already taken up by another tower".into(),
            ));
        }
        tx.execute(
            "UPDATE towers SET taken_from = ?2, reports_enabled = ?3 WHERE id = ?1",
            params![tower_id, from_tower_id, src_reports],
        )
        .map_err(internal)?;
        tx.execute(
            "INSERT OR REPLACE INTO controller_state (tower_id, watch_seconds, log_cursor, post_cursor)
             SELECT ?1, watch_seconds, log_cursor, post_cursor FROM controller_state WHERE tower_id = ?2",
            params![tower_id, from_tower_id],
        )
        .map_err(internal)?;
        tx.execute(
            "DELETE FROM controller_state WHERE tower_id = ?1",
            params![from_tower_id],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(())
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
) -> Result<ScrubContextResponse, StoreError> {
    let select_sql = format!("SELECT {TOWER_COLS} FROM towers WHERE id = ?1");
    store.with_conn(|conn| {
        let Some(tower) = conn
            .query_row(&select_sql, params![tower_id], row_to_tower)
            .optional()
            .map_err(internal)?
        else {
            return Err(StoreError::NotFound(format!(
                "tower '{tower_id}' not found"
            )));
        };

        let mut place_paths = Vec::new();
        let mut seen_paths = HashSet::new();
        push_unique(
            &mut place_paths,
            &mut seen_paths,
            Some(tower.place_key.clone()),
        );
        push_unique(&mut place_paths, &mut seen_paths, Some(tower.place_path));
        push_unique(&mut place_paths, &mut seen_paths, tower.folder);
        push_unique(&mut place_paths, &mut seen_paths, tower.space_folder);
        if let Some(repo) = &tower.repo {
            push_unique(&mut place_paths, &mut seen_paths, Some(repo.main.clone()));
        }

        let mut worktrees = Vec::new();
        let mut seen_worktrees = HashSet::new();
        let mut flight_titles = Vec::new();

        for flight in list_flights_conn(conn, tower_id)? {
            flight_titles.push(flight.title);
            push_unique(&mut place_paths, &mut seen_paths, Some(flight.repo.main));
            push_unique(&mut worktrees, &mut seen_worktrees, Some(flight.copy.path));
        }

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

        let ticket_titles = open_ticket_titles(conn, &tower.place_key)?;

        Ok(ScrubContextResponse {
            reports_enabled: tower.reports_enabled,
            place_paths,
            worktrees,
            flight_titles,
            ticket_titles,
        })
    })
}
