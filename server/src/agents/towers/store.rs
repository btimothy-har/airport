use crate::agents::flights::{
    ConditionEntry, FlightCondition, InboxCondition, InboxConditionEntry, store::list_flights_conn,
};
use crate::agents::sessions::{SessionActivity, SessionPresence};
use crate::agents::towers::contract::{
    ControllerInboxResponse, ControllerNewsResponse, ControllerState, EndTowerResponse,
    FolderClaim, FolderClaimHolder, InboxUnreadCounts, MarkControllerReadRequest,
    MarkInboxReadRequest, ScrubContextResponse, Tower, TowerStatusFlight, TowerStatusPlanSummary,
    TowerStatusQueue, TowerStatusResponse, TowerStatusTicketRef, UpdateControllerStateRequest,
    UpdateTowerRequest,
};
use crate::contract::ServerEvent;
use crate::message_board::store::unread_pilot_posts;
use crate::store::{
    Store, StoreError, TOWER_COLS, internal, now_ms, row_to_tower, validate_workspace_id,
    workspace_conflict,
};
use crate::tickets::news::{controller_news, newest_update_id, open_ticket_titles};
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::collections::HashSet;
use tokio::sync::broadcast;

#[derive(Debug, Clone, Copy)]
pub struct ClockConfig {
    pub idle_ms: i64,
    pub unregistered_ms: i64,
    pub clock_tick_ms: u64,
    pub disconnect_grace_ms: i64,
}

impl Default for ClockConfig {
    fn default() -> Self {
        Self {
            idle_ms: 600_000,
            unregistered_ms: 120_000,
            clock_tick_ms: 5_000,
            disconnect_grace_ms: crate::connections::DEFAULT_PRESENCE_GRACE_MS as i64,
        }
    }
}

impl ClockConfig {
    pub fn from_env_with_grace(disconnect_grace_ms: u64) -> Self {
        let mut cfg = Self {
            disconnect_grace_ms: i64::try_from(disconnect_grace_ms).unwrap_or(i64::MAX),
            ..Self::default()
        };
        if let Ok(v) = std::env::var("AIRPORT_IDLE_MS")
            && let Ok(ms) = v.trim().parse::<i64>()
            && ms > 0
        {
            cfg.idle_ms = ms;
        }
        if let Ok(v) = std::env::var("AIRPORT_UNREGISTERED_MS")
            && let Ok(ms) = v.trim().parse::<i64>()
            && ms > 0
        {
            cfg.unregistered_ms = ms;
        }
        if let Ok(v) = std::env::var("AIRPORT_CLOCK_TICK_MS")
            && let Ok(ms) = v.trim().parse::<u64>()
            && ms > 0
        {
            cfg.clock_tick_ms = ms;
        }
        cfg
    }

    pub fn from_env() -> Self {
        Self::from_env_with_grace(
            crate::connections::PresenceConfig::from_env().disconnect_grace_ms,
        )
    }
}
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

fn tower_ended_at(conn: &Connection, tower_id: &str) -> Result<Option<Option<i64>>, StoreError> {
    conn.query_row(
        "SELECT ended_at FROM towers WHERE id = ?1",
        [tower_id],
        |r| r.get(0),
    )
    .optional()
    .map_err(internal)
}

pub(crate) fn require_active_tower(conn: &Connection, tower_id: &str) -> Result<(), StoreError> {
    match tower_ended_at(conn, tower_id)? {
        None => Err(StoreError::NotFound(format!(
            "tower '{tower_id}' not found"
        ))),
        Some(Some(_)) => Err(StoreError::Conflict(format!(
            "tower '{tower_id}' has ended"
        ))),
        Some(None) => Ok(()),
    }
}

pub(crate) fn require_tower_not_ended(conn: &Connection, tower_id: &str) -> Result<(), StoreError> {
    if matches!(tower_ended_at(conn, tower_id)?, Some(Some(_))) {
        return Err(StoreError::Conflict(format!(
            "tower '{tower_id}' has ended"
        )));
    }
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
             WHERE tower_id = ?1 AND condition != 'out_of_contact' ORDER BY flight_terminal ASC",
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

fn inbox_condition_to_str(c: InboxCondition) -> &'static str {
    match c {
        InboxCondition::Ended => "ended",
        InboxCondition::OutOfContact => "out_of_contact",
        InboxCondition::Blocked => "blocked",
        InboxCondition::Error => "error",
        InboxCondition::Unregistered => "unregistered",
        InboxCondition::Held => "held",
        InboxCondition::Idle => "idle",
    }
}

fn str_to_inbox_condition(s: &str) -> Option<InboxCondition> {
    match s {
        "ended" => Some(InboxCondition::Ended),
        "out_of_contact" => Some(InboxCondition::OutOfContact),
        "blocked" => Some(InboxCondition::Blocked),
        "error" => Some(InboxCondition::Error),
        "unregistered" => Some(InboxCondition::Unregistered),
        "held" => Some(InboxCondition::Held),
        "idle" => Some(InboxCondition::Idle),
        _ => None,
    }
}

fn validate_inbox_condition_entry(entry: &InboxConditionEntry) -> Result<(), StoreError> {
    if entry.flight_terminal.trim().is_empty() {
        return Err(StoreError::BadRequest(
            "flight_terminal must be non-empty".into(),
        ));
    }
    if let Some(n) = entry.hold_number {
        if entry.condition != InboxCondition::Held {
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

fn read_acked_inbox_conditions(
    conn: &rusqlite::Connection,
    tower_id: &str,
) -> Result<Vec<InboxConditionEntry>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT flight_terminal, condition, hold_number FROM flight_conditions
             WHERE tower_id = ?1 ORDER BY flight_terminal ASC",
        )
        .map_err(internal)?;
    let rows = stmt
        .query_map(params![tower_id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, Option<i64>>(2)?,
            ))
        })
        .map_err(internal)?;
    let mut out = Vec::new();
    for row in rows {
        let (flight_terminal, cond_str, hold_number) = row.map_err(internal)?;
        if let Some(condition) = str_to_inbox_condition(&cond_str) {
            out.push(InboxConditionEntry {
                flight_terminal,
                condition,
                hold_number,
            });
        }
    }
    Ok(out)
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
    let workspace_id = req
        .workspace_id
        .as_ref()
        .map(|value| value.as_deref().map(validate_workspace_id).transpose())
        .transpose()?;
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
        if existing.ended_at.is_some() {
            return Err(StoreError::Conflict(format!(
                "tower '{tower_id}' has ended"
            )));
        }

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
        let next_workspace = workspace_id.unwrap_or(existing.workspace_id.as_deref());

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
                 controller_json = COALESCE(?10, controller_json),
                 workspace_id = ?11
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
                next_workspace,
            ],
        )
        .map_err(|err| workspace_conflict(&err, next_workspace).unwrap_or_else(|| internal(err)))?;

        let updated = tx
            .query_row(&select_sql, params![tower_id], row_to_tower)
            .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(updated)
    })
}

pub struct EndTowerResult {
    pub response: EndTowerResponse,
    pub revoked_tokens: Vec<(String, Option<String>)>,
    pub ended_session_keys: Vec<String>,
}

pub fn end_tower(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
) -> Result<EndTowerResult, StoreError> {
    let select_sql = format!("SELECT {TOWER_COLS} FROM towers WHERE id = ?1");
    let cfg = store.cfg();
    store.with_conn(|conn| {
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(internal)?;
        let Some(existing) = tx
            .query_row(&select_sql, params![tower_id], row_to_tower)
            .optional()
            .map_err(internal)?
        else {
            return Err(StoreError::NotFound(format!("tower '{tower_id}' not found")));
        };
        if existing.ended_at.is_some() {
            return Ok(EndTowerResult {
                response: EndTowerResponse { tower: existing, ended: false, released_tickets: Vec::new() },
                revoked_tokens: Vec::new(),
                ended_session_keys: Vec::new(),
            });
        }
        let flight_count: i64 = tx
            .query_row("SELECT COUNT(*) FROM flights WHERE tower_id = ?1", params![tower_id], |r| r.get(0))
            .map_err(internal)?;
        if flight_count > 0 {
            return Err(StoreError::Conflict(format!(
                "tower '{tower_id}' still has {flight_count} flight(s): close them before ending the tower"
            )));
        }

        let now = now_ms();
        tx.execute("UPDATE towers SET ended_at = ?2, workspace_id = NULL, controller_json = NULL WHERE id = ?1", params![tower_id, now])
            .map_err(internal)?;
        tx.execute("DELETE FROM folder_claims WHERE tower_id = ?1", params![tower_id]).map_err(internal)?;
        let revoked_tokens: Vec<(String, Option<String>)> = tx
            .prepare("UPDATE tokens SET revoked_at = ?2 WHERE tower_id = ?1 AND revoked_at IS NULL RETURNING token_id, token_file")
            .map_err(internal)?
            .query_map(params![tower_id, now], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        let ended_session_keys: Vec<String> = tx
            .prepare("UPDATE sessions SET presence = 'ended', presence_changed_at = ?2, grace_until = NULL, ended_reason = 'process_gone' WHERE tower_id = ?1 AND presence <> 'ended' RETURNING key")
            .map_err(internal)?
            .query_map(params![tower_id, now], |r| r.get(0))
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;

        let (holder_prefix, ctrl_holder) =
            (format!("{tower_id}/"), format!("controller:{tower_id}"));
        let holders: Vec<String> = tx
            .prepare("SELECT DISTINCT holder FROM tickets WHERE state IN ('claimed', 'blocked') AND holder IS NOT NULL ORDER BY holder ASC")
            .map_err(internal)?
            .query_map([], |r| r.get(0))
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        let (mut released_tickets, mut events) = (Vec::new(), Vec::new());
        for holder in holders
            .into_iter()
            .filter(|h| h.starts_with(&holder_prefix) || h == &ctrl_holder)
        {
            let (tickets, evs) = crate::tickets::updates::release_tickets_for_holder_tx(
                &tx,
                cfg,
                &holder,
                "human",
                "tower ended",
                Some(tower_id),
                now,
            )?;
            released_tickets.extend(tickets.into_iter().map(|t| t.id));
            events.extend(evs);
        }
        released_tickets.sort_unstable();

        let updated = tx.query_row(&select_sql, params![tower_id], row_to_tower).map_err(internal)?;
        tx.commit().map_err(internal)?;
        for ev in events {
            let _ = events_tx.send(ev);
        }
        Ok(EndTowerResult {
            response: EndTowerResponse { tower: updated, ended: true, released_tickets },
            revoked_tokens,
            ended_session_keys,
        })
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
                "DELETE FROM flight_conditions
                 WHERE tower_id = ?1
                   AND flight_terminal = ?2
                   AND condition != 'out_of_contact'",
                params![tower_id, entry.flight_terminal],
            )
            .map_err(internal)?;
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

/// Evaluate server-owned flight conditions for a tower from current SQLite state (pure read).
/// Machine-only conditions (`unplaced`, `shared`) are never produced here.
pub(crate) fn evaluate_flight_conditions(
    conn: &Connection,
    tower_id: &str,
    place_key: &str,
    clock: ClockConfig,
    now: i64,
) -> Result<Vec<InboxConditionEntry>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT f.id, f.terminal, f.launched,
                    s.presence, s.presence_changed_at, s.grace_until, s.connected_once,
                    s.activity, s.activity_changed_at,
                    fp.state, fp.holds,
                    (
                        SELECT MIN(CASE
                            WHEN t.state IN ('claimed', 'blocked') THEN COALESCE(t.claimed_at, t.updated_at)
                            ELSE t.updated_at
                        END)
                        FROM tickets t
                        WHERE (t.state IN ('claimed', 'blocked')
                               AND t.holder = (f.tower_id || '/' || f.id || '@' || f.terminal))
                           OR (t.place_key = ?2
                               AND t.state = 'ready'
                               AND t.holder IS NULL
                               AND t.assigned_to IN (f.terminal, f.id, f.tower_id || '/' || f.id || '@' || f.terminal))
                    ) AS work_since
             FROM flights f
             LEFT JOIN sessions s
               ON s.tower_id = f.tower_id AND s.key = (f.tower_id || '/' || f.id || '@' || f.terminal)
             LEFT JOIN flight_plans fp
               ON s.omp_session_id IS NOT NULL
              AND fp.omp_session_id = s.omp_session_id
              AND fp.state = 'held'
             WHERE f.tower_id = ?1
             ORDER BY f.id ASC, f.terminal ASC",
        )
        .map_err(internal)?;
    let rows = stmt
        .query_map(params![tower_id, place_key], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<i64>>(4)?,
                r.get::<_, Option<i64>>(5)?,
                r.get::<_, Option<i64>>(6)?,
                r.get::<_, Option<String>>(7)?,
                r.get::<_, Option<i64>>(8)?,
                r.get::<_, Option<String>>(9)?,
                r.get::<_, Option<i64>>(10)?,
                r.get::<_, Option<i64>>(11)?,
            ))
        })
        .map_err(internal)?;

    let mut out = Vec::new();
    for row in rows {
        let (
            flight_id,
            terminal,
            launched,
            presence,
            presence_changed_at,
            grace_until,
            connected_once,
            activity,
            activity_changed_at,
            plan_state,
            plan_holds,
            work_since,
        ) = row.map_err(internal)?;
        let flight_terminal = format!("{flight_id}@{terminal}");
        let entry = match presence.as_deref() {
            Some("ended") => Some(InboxConditionEntry {
                flight_terminal,
                condition: InboxCondition::Ended,
                hold_number: None,
            }),
            Some("out_of_contact")
                if grace_until.is_none()
                    && (connected_once.unwrap_or(0) != 0
                        || presence_changed_at.is_some_and(|t| {
                            now.saturating_sub(t) >= clock.disconnect_grace_ms
                        })) =>
            {
                Some(InboxConditionEntry {
                    flight_terminal,
                    condition: InboxCondition::OutOfContact,
                    hold_number: None,
                })
            }
            None if now.saturating_sub(launched) >= clock.unregistered_ms => {
                Some(InboxConditionEntry {
                    flight_terminal,
                    condition: InboxCondition::Unregistered,
                    hold_number: None,
                })
            }
            Some("live") if activity.as_deref() == Some("blocked") => Some(InboxConditionEntry {
                flight_terminal,
                condition: InboxCondition::Blocked,
                hold_number: None,
            }),
            Some("live") if activity.as_deref() == Some("error") => Some(InboxConditionEntry {
                flight_terminal,
                condition: InboxCondition::Error,
                hold_number: None,
            }),
            Some("live") if plan_state.as_deref() == Some("held") => Some(InboxConditionEntry {
                flight_terminal,
                condition: InboxCondition::Held,
                hold_number: plan_holds.filter(|&h| h >= 1),
            }),
            Some("live")
                if activity.as_deref() == Some("idle")
                    && let Some(ws) = work_since
                    && activity_changed_at
                        .is_some_and(|t| now.saturating_sub(t.max(ws)) >= clock.idle_ms) =>
            {
                Some(InboxConditionEntry {
                    flight_terminal,
                    condition: InboxCondition::Idle,
                    hold_number: None,
                })
            }
            _ => None,
        };
        if let Some(entry) = entry {
            out.push(entry);
        }
    }
    Ok(out)
}

/// Compute the controller inbox from a connection without writing anything to SQLite.
pub(crate) fn read_inbox_conn(
    conn: &Connection,
    tower_id: &str,
    clock: ClockConfig,
) -> Result<ControllerInboxResponse, StoreError> {
    let (tower_place, created_log_cursor): (String, Option<i64>) = conn
        .query_row(
            "SELECT place_key, created_log_cursor FROM towers WHERE id = ?1",
            params![tower_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(internal)?
        .ok_or_else(|| StoreError::NotFound(format!("tower '{tower_id}' not found")))?;
    let existing: Option<(Option<i64>, Option<i64>)> = conn
        .query_row(
            "SELECT log_cursor, post_cursor FROM controller_state WHERE tower_id = ?1",
            params![tower_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()
        .map_err(internal)?;
    let (existing_cursor, existing_post_cursor) = existing.unwrap_or((None, None));
    let newest = newest_update_id(conn)?;
    let effective_cursor = existing_cursor.or(created_log_cursor);
    let (updates, cursor) = match effective_cursor {
        None => (Vec::new(), newest),
        Some(after) => {
            let updates = controller_news(conn, tower_id, &tower_place, None, after)?;
            (updates, after.max(newest))
        }
    };
    let after_post = existing_post_cursor.unwrap_or(0);
    let messages = unread_pilot_posts(conn, tower_id, after_post)?;
    let post_cursor = after_post.max(messages.last().map(|p| p.id).unwrap_or(0));

    let conditions = unread_conditions_conn(conn, tower_id, &tower_place, clock)?;

    let counts = InboxUnreadCounts {
        total: updates.len() + messages.len() + conditions.len(),
        updates: updates.len(),
        messages: messages.len(),
        conditions: conditions.len(),
    };
    Ok(ControllerInboxResponse {
        counts,
        updates,
        messages,
        conditions,
        cursor,
        post_cursor,
        status: None,
    })
}

/// Compute unread server-owned flight conditions for one tower without touching tickets or posts.
pub(crate) fn unread_conditions_conn(
    conn: &Connection,
    tower_id: &str,
    place_key: &str,
    clock: ClockConfig,
) -> Result<Vec<InboxConditionEntry>, StoreError> {
    let acked = read_acked_inbox_conditions(conn, tower_id)?;
    Ok(
        evaluate_flight_conditions(conn, tower_id, place_key, clock, now_ms())?
            .into_iter()
            .filter(|c| {
                !acked.iter().any(|a| {
                    a.flight_terminal == c.flight_terminal
                        && a.condition == c.condition
                        && a.hold_number == c.hold_number
                })
            })
            .collect(),
    )
}

fn parse_status_presence(s: &str) -> Option<SessionPresence> {
    match s {
        "live" => Some(SessionPresence::Live),
        "out_of_contact" => Some(SessionPresence::OutOfContact),
        "ended" => Some(SessionPresence::Ended),
        _ => None,
    }
}

fn parse_status_activity(s: &str) -> Option<SessionActivity> {
    match s {
        "working" => Some(SessionActivity::Working),
        "idle" => Some(SessionActivity::Idle),
        "blocked" => Some(SessionActivity::Blocked),
        "error" => Some(SessionActivity::Error),
        _ => None,
    }
}

fn parse_ticket_state(s: &str) -> Option<crate::tickets::TicketState> {
    match s {
        "new" => Some(crate::tickets::TicketState::New),
        "ready" => Some(crate::tickets::TicketState::Ready),
        "claimed" => Some(crate::tickets::TicketState::Claimed),
        "blocked" => Some(crate::tickets::TicketState::Blocked),
        "done" => Some(crate::tickets::TicketState::Done),
        "closed" => Some(crate::tickets::TicketState::Closed),
        _ => None,
    }
}

fn parse_plan_state(s: &str) -> Option<crate::plans::PlanState> {
    match s {
        "active" => Some(crate::plans::PlanState::Active),
        "held" => Some(crate::plans::PlanState::Held),
        "complete" => Some(crate::plans::PlanState::Complete),
        "ended" => Some(crate::plans::PlanState::Ended),
        _ => None,
    }
}

fn active_step_from_plan_doc(doc_json: &str) -> Option<String> {
    let plan: crate::plans::Plan = serde_json::from_str(doc_json).ok()?;
    plan.steps
        .into_iter()
        .find(|s| {
            !matches!(
                s.state,
                crate::plans::PlanStepState::Completed | crate::plans::PlanStepState::Dropped
            )
        })
        .map(|s| s.id)
}

/// Compute the complete read-only tower status from a single SQLite connection snapshot (zero writes).
pub(crate) fn read_tower_status_conn(
    conn: &Connection,
    tower_id: &str,
    clock: ClockConfig,
    include_place: bool,
    pilot_flight_id: Option<&str>,
) -> Result<TowerStatusResponse, StoreError> {
    let tower: Tower = conn
        .query_row(
            &format!("SELECT {TOWER_COLS} FROM towers WHERE id = ?1"),
            params![tower_id],
            row_to_tower,
        )
        .optional()
        .map_err(internal)?
        .ok_or_else(|| StoreError::NotFound(format!("tower '{tower_id}' not found")))?;

    let ctrl_key = format!("controller:{tower_id}");
    let controller_presence = conn
        .query_row(
            "SELECT presence FROM sessions WHERE tower_id = ?1 AND key = ?2",
            params![tower_id, ctrl_key],
            |r| r.get::<_, String>(0),
        )
        .optional()
        .map_err(internal)?
        .and_then(|s| parse_status_presence(&s))
        .or_else(|| {
            tower.controller_terminal_key.as_deref().and_then(|k| {
                conn.query_row(
                    "SELECT presence FROM sessions WHERE tower_id = ?1 AND key = ?2",
                    params![tower_id, k],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .ok()
                .flatten()
                .and_then(|s| parse_status_presence(&s))
            })
        });

    let place = if include_place {
        crate::places::store::resolve_place_conn(conn, &tower.place_path)
            .ok()
            .flatten()
    } else {
        None
    };

    let eval_conditions =
        evaluate_flight_conditions(conn, tower_id, &tower.place_key, clock, now_ms())?;
    let mut cond_map = std::collections::HashMap::new();
    for c in eval_conditions {
        cond_map.insert(c.flight_terminal, (c.condition, c.hold_number));
    }

    struct StatusTicketRow {
        id: i64,
        title: String,
        state: String,
        holder: Option<String>,
        assigned_to: Option<String>,
        place_key: String,
        done_by: Option<String>,
    }
    struct StatusSessionRow {
        run_id: String,
        worktree: Option<String>,
        presence: String,
        presence_changed_at: Option<i64>,
        grace_until: Option<i64>,
        activity: Option<String>,
        activity_changed_at: Option<i64>,
        omp_session_id: Option<String>,
    }

    let mut ticket_stmt = conn
        .prepare(
            "SELECT t.id, t.title, t.state, t.holder, t.assigned_to, t.place_key,
                    (SELECT u.author FROM ticket_updates u
                     WHERE u.ticket_id = t.id AND u.state = 'done'
                     ORDER BY u.id DESC LIMIT 1) AS done_by
             FROM tickets t
             WHERE t.state != 'closed'
              AND (t.place_key = ?1 OR substr(t.holder, 1, length(?2) + 1) = (?2 || '/'))
             ORDER BY t.id ASC",
        )
        .map_err(internal)?;
    let ticket_rows: Vec<StatusTicketRow> = ticket_stmt
        .query_map(params![tower.place_key, tower_id], |r| {
            Ok(StatusTicketRow {
                id: r.get(0)?,
                title: r.get(1)?,
                state: r.get(2)?,
                holder: r.get(3)?,
                assigned_to: r.get(4)?,
                place_key: r.get(5)?,
                done_by: r.get(6)?,
            })
        })
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)?;
    drop(ticket_stmt);

    let flight_records = list_flights_conn(conn, tower_id)?;
    let mut flights = Vec::with_capacity(flight_records.len());
    for fr in flight_records {
        let sk = format!("{tower_id}/{}@{}", fr.id, fr.terminal);
        let ft = format!("{}@{}", fr.id, fr.terminal);
        let sess: Option<StatusSessionRow> = conn
            .query_row(
                "SELECT run_id, worktree, presence, presence_changed_at, grace_until, activity, activity_changed_at, omp_session_id
                 FROM sessions WHERE tower_id = ?1 AND key = ?2",
                params![tower_id, sk],
                |r| {
                    Ok(StatusSessionRow {
                        run_id: r.get(0)?,
                        worktree: r.get(1)?,
                        presence: r.get(2)?,
                        presence_changed_at: r.get(3)?,
                        grace_until: r.get(4)?,
                        activity: r.get(5)?,
                        activity_changed_at: r.get(6)?,
                        omp_session_id: r.get(7)?,
                    })
                },
            )
            .optional()
            .map_err(internal)?;
        let (
            run_id,
            worktree,
            presence,
            presence_changed_at,
            grace_until,
            activity,
            activity_changed_at,
            omp_id,
        ) = match sess {
            Some(s) => (
                Some(s.run_id),
                s.worktree,
                parse_status_presence(&s.presence),
                s.presence_changed_at,
                s.grace_until,
                s.activity.as_deref().and_then(parse_status_activity),
                s.activity_changed_at,
                s.omp_session_id,
            ),
            None => (None, None, None, None, None, None, None, None),
        };
        let can_see_plan = pilot_flight_id.is_none_or(|pfid| pfid == fr.id.as_str());
        let plan = if can_see_plan && let Some(omp) = omp_id.as_deref() {
            conn.query_row(
                "SELECT id, state, holds, doc FROM flight_plans
                 WHERE omp_session_id = ?1 AND tower_id = ?2
                 ORDER BY state IN ('active', 'held') DESC, id DESC LIMIT 1",
                params![omp, tower_id],
                |r| {
                    Ok((
                        r.get::<_, i64>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, i64>(2)?,
                        r.get::<_, String>(3)?,
                    ))
                },
            )
            .optional()
            .map_err(internal)?
            .and_then(|(id, st, holds, doc)| {
                Some(TowerStatusPlanSummary {
                    id,
                    state: parse_plan_state(&st)?,
                    holds,
                    active_step: active_step_from_plan_doc(&doc),
                })
            })
        } else {
            None
        };

        let (condition, hold_number) = cond_map
            .get(&ft)
            .map(|&(c, h)| (Some(c), h))
            .unwrap_or((None, None));

        let flight_holder_prefix = format!("{tower_id}/{}@", fr.id);
        let mut holds = Vec::new();
        let mut assigned = Vec::new();
        for row in &ticket_rows {
            let Some(st) = parse_ticket_state(&row.state) else {
                continue;
            };
            if matches!(
                st,
                crate::tickets::TicketState::Claimed | crate::tickets::TicketState::Blocked
            ) && row
                .holder
                .as_deref()
                .is_some_and(|h| h.starts_with(&flight_holder_prefix))
            {
                holds.push(TowerStatusTicketRef {
                    id: row.id,
                    title: row.title.clone(),
                    state: st,
                    assigned_to: row.assigned_to.clone(),
                    done_by: row.done_by.clone(),
                });
            }
            if row.place_key == tower.place_key
                && row.assigned_to.as_deref().is_some_and(|a| {
                    a == fr.terminal.as_str() || a == fr.id.as_str() || a == sk.as_str()
                })
            {
                assigned.push(TowerStatusTicketRef {
                    id: row.id,
                    title: row.title.clone(),
                    state: st,
                    assigned_to: row.assigned_to.clone(),
                    done_by: row.done_by.clone(),
                });
            }
        }

        flights.push(TowerStatusFlight {
            id: fr.id,
            title: fr.title,
            terminal: fr.terminal,
            effort: fr.effort,
            launched: fr.launched,
            repo: fr.repo,
            copy: fr.copy,
            presence,
            run_id,
            worktree,
            omp_session_id: omp_id,
            presence_changed_at,
            grace_until,
            activity,
            activity_changed_at,
            condition,
            hold_number,
            plan,
            holds,
            assigned,
        });
    }

    let mut ready = Vec::new();
    let mut fresh = Vec::new();
    let mut done = Vec::new();
    for row in ticket_rows {
        if row.place_key != tower.place_key {
            continue;
        }
        let Some(st) = parse_ticket_state(&row.state) else {
            continue;
        };
        let item = TowerStatusTicketRef {
            id: row.id,
            title: row.title,
            state: st,
            assigned_to: row.assigned_to,
            done_by: row.done_by,
        };
        match st {
            crate::tickets::TicketState::Ready if row.holder.is_none() => ready.push(item),
            crate::tickets::TicketState::New => fresh.push(item),
            crate::tickets::TicketState::Done => done.push(item),
            _ => {}
        }
    }

    Ok(TowerStatusResponse {
        tower_id: tower.id,
        label: tower.label,
        place_key: tower.place_key,
        place_path: tower.place_path,
        server_commit: env!("AIRPORT_SERVER_COMMIT").to_string(),
        controller_presence,
        place,
        flights,
        queue: TowerStatusQueue { ready, fresh, done },
    })
}

pub fn get_tower_status(
    store: &Store,
    tower_id: &str,
    clock: ClockConfig,
    include_place: bool,
    pilot_flight_id: Option<&str>,
) -> Result<TowerStatusResponse, StoreError> {
    store.with_conn(|conn| {
        read_tower_status_conn(conn, tower_id, clock, include_place, pilot_flight_id)
    })
}

pub fn get_controller_inbox(
    store: &Store,
    tower_id: &str,
    clock: ClockConfig,
    include_status: bool,
) -> Result<ControllerInboxResponse, StoreError> {
    store.with_conn(|conn| {
        let mut inbox = read_inbox_conn(conn, tower_id, clock)?;
        if include_status {
            inbox.status = Some(read_tower_status_conn(conn, tower_id, clock, true, None)?);
        }
        Ok(inbox)
    })
}

pub fn mark_inbox_read(
    store: &Store,
    tower_id: &str,
    clock: ClockConfig,
    req: MarkInboxReadRequest,
) -> Result<InboxUnreadCounts, StoreError> {
    if let Some(c) = req.cursor
        && c < 0
    {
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
        validate_inbox_condition_entry(entry)?;
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let (tower_place, created_log_cursor): (String, Option<i64>) = tx
            .query_row(
                "SELECT place_key, created_log_cursor FROM towers WHERE id = ?1",
                params![tower_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(internal)?
            .ok_or_else(|| StoreError::NotFound(format!("tower '{tower_id}' not found")))?;
        let newest_update = newest_update_id(&tx)?;
        let clamped_cursor = req.cursor.map(|c| c.min(newest_update));
        let newest_post: i64 = tx
            .query_row(
                "SELECT COALESCE(MAX(p.id), 0)
                 FROM message_board_posts p
                 JOIN message_board_topics t ON t.id = p.topic_id
                 WHERE t.tower_id = ?1",
                params![tower_id],
                |r| r.get(0),
            )
            .map_err(internal)?;
        let clamped_post_cursor = req.post_cursor.map(|pc| pc.min(newest_post));
        if clamped_cursor.is_some() || clamped_post_cursor.is_some() {
            let init_log_cursor = match (clamped_cursor, created_log_cursor) {
                (Some(c), Some(created)) => Some(c.max(created)),
                (Some(c), None) => Some(c),
                (None, Some(created)) => Some(created),
                (None, None) => None,
            };
            tx.execute(
                "INSERT INTO controller_state (tower_id, log_cursor, post_cursor) VALUES (?1, ?2, ?3)
                 ON CONFLICT (tower_id) DO UPDATE SET
                     log_cursor = CASE
                         WHEN ?4 IS NULL THEN log_cursor
                         ELSE MAX(COALESCE(log_cursor, ?5, 0), ?4)
                     END,
                     post_cursor = CASE
                         WHEN excluded.post_cursor IS NULL THEN post_cursor
                         ELSE MAX(COALESCE(post_cursor, 0), excluded.post_cursor)
                     END",
                params![
                    tower_id,
                    init_log_cursor,
                    clamped_post_cursor,
                    clamped_cursor,
                    created_log_cursor,
                ],
            )
            .map_err(internal)?;
        }
        if !req.conditions.is_empty() {
            let current = evaluate_flight_conditions(&tx, tower_id, &tower_place, clock, now_ms())?;
            for entry in &req.conditions {
                let still_active = current.iter().any(|c| {
                    c.flight_terminal == entry.flight_terminal
                        && c.condition == entry.condition
                        && c.hold_number == entry.hold_number
                });
                if !still_active {
                    continue;
                }
                tx.execute(
                    "INSERT OR REPLACE INTO flight_conditions (tower_id, flight_terminal, condition, hold_number)
                     VALUES (?1, ?2, ?3, ?4)",
                    params![
                        tower_id,
                        entry.flight_terminal,
                        inbox_condition_to_str(entry.condition),
                        entry.hold_number,
                    ],
                )
                .map_err(internal)?;
            }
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
                    inbox_condition_to_str(entry.condition),
                    entry.hold_number,
                ],
            )
            .map_err(internal)?;
        }
        let counts = read_inbox_conn(&tx, tower_id, clock)?.counts;
        tx.commit().map_err(internal)?;
        Ok(counts)
    })
}

/// Clears `idle`/`blocked`/`error` ack marks for active-tower flights on `terminals` and returns
/// the affected active tower IDs.
pub(crate) fn clear_terminal_activity_marks(
    store: &Store,
    terminals: &[String],
) -> Result<Vec<String>, StoreError> {
    if terminals.is_empty() {
        return Ok(Vec::new());
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let mut towers = Vec::new();
        let mut seen = HashSet::new();
        for terminal in terminals {
            let mut stmt = tx
                .prepare(
                    "SELECT f.tower_id, f.id FROM flights f
                     JOIN towers t ON t.id = f.tower_id
                     WHERE t.ended_at IS NULL AND f.terminal = ?1",
                )
                .map_err(internal)?;
            let flights: Vec<(String, String)> = stmt
                .query_map(params![terminal], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(internal)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(internal)?;
            drop(stmt);
            for (tower_id, flight_id) in flights {
                let ft = format!("{flight_id}@{terminal}");
                tx.execute(
                    "DELETE FROM flight_conditions
                     WHERE tower_id = ?1 AND flight_terminal = ?2
                       AND condition IN ('idle', 'blocked', 'error')",
                    params![tower_id, ft],
                )
                .map_err(internal)?;
                if seen.insert(tower_id.clone()) {
                    towers.push(tower_id);
                }
            }
        }
        tx.commit().map_err(internal)?;
        Ok(towers)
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

#[derive(Debug)]
pub enum ClaimOutcome {
    Claimed(FolderClaim),
    Held(FolderClaimHolder),
    TokenRevoked,
}

fn row_to_claim(r: &rusqlite::Row<'_>) -> rusqlite::Result<FolderClaim> {
    Ok(FolderClaim {
        place_key: r.get(0)?,
        tower_id: r.get(1)?,
        token_id: r.get(2)?,
        claimed_at: r.get(3)?,
    })
}

pub fn list_folder_claims(
    store: &Store,
    place_key: Option<&str>,
) -> Result<Vec<FolderClaim>, StoreError> {
    let validated = match place_key {
        Some(raw) => Some(
            crate::identifiers::validate_place_key("place_key", raw)
                .map_err(StoreError::BadRequest)?,
        ),
        None => None,
    };
    store.with_conn(|conn| match validated {
        Some(key) => {
            let found = conn
                .query_row(
                    "SELECT place_key, tower_id, token_id, claimed_at
                     FROM folder_claims WHERE place_key = ?1",
                    params![key],
                    row_to_claim,
                )
                .optional()
                .map_err(internal)?;
            Ok(found.into_iter().collect())
        }
        None => {
            let mut stmt = conn
                .prepare(
                    "SELECT place_key, tower_id, token_id, claimed_at
                     FROM folder_claims ORDER BY claimed_at ASC, place_key ASC",
                )
                .map_err(internal)?;
            stmt.query_map([], row_to_claim)
                .map_err(internal)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(internal)
        }
    })
}

pub fn claim_folder(
    store: &Store,
    tower_id: &str,
    token_id: &str,
) -> Result<ClaimOutcome, StoreError> {
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        // Re-check revocation inside the transaction so a token revoked right after auth cannot insert a phantom claim.
        let active: bool = tx
            .query_row(
                "SELECT 1 FROM tokens WHERE token_id = ?1 AND revoked_at IS NULL",
                params![token_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map_err(internal)?
            .is_some();
        if !active {
            return Ok(ClaimOutcome::TokenRevoked);
        }
        require_active_tower(&tx, tower_id)?;
        let place_key = tower_place_key(&tx, tower_id)?;
        let existing = tx
            .query_row(
                "SELECT c.place_key, c.tower_id, c.token_id, c.claimed_at, t.workspace_id
                 FROM folder_claims c JOIN towers t ON t.id = c.tower_id WHERE c.place_key = ?1",
                params![place_key],
                |r| Ok((row_to_claim(r)?, r.get(4)?)),
            )
            .optional()
            .map_err(internal)?;
        if let Some((claim, workspace_id)) = existing {
            if claim.tower_id == tower_id && claim.token_id == token_id {
                return Ok(ClaimOutcome::Claimed(claim));
            }
            return Ok(ClaimOutcome::Held(FolderClaimHolder {
                place_key: claim.place_key,
                tower_id: claim.tower_id,
                workspace_id,
            }));
        }
        let claim = FolderClaim {
            place_key,
            tower_id: tower_id.to_string(),
            token_id: token_id.to_string(),
            claimed_at: now_ms(),
        };
        tx.execute(
            "INSERT INTO folder_claims (place_key, tower_id, token_id, claimed_at)
             VALUES (?1, ?2, ?3, ?4)",
            params![
                claim.place_key,
                claim.tower_id,
                claim.token_id,
                claim.claimed_at
            ],
        )
        .map_err(internal)?;
        tx.commit().map_err(internal)?;
        Ok(ClaimOutcome::Claimed(claim))
    })
}

pub fn release_folder_claim(
    store: &Store,
    tower_id: &str,
    expected_token_id: Option<&str>,
) -> Result<(), StoreError> {
    if let Some(raw) = expected_token_id
        && raw.trim().is_empty()
    {
        return Err(StoreError::BadRequest(
            "expected_token_id must be non-empty".into(),
        ));
    }
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let removed = tx
            .execute(
                "DELETE FROM folder_claims WHERE tower_id = ?1 AND (?2 IS NULL OR token_id = ?2)",
                params![tower_id, expected_token_id.map(str::trim)],
            )
            .map_err(internal)?;
        if removed > 0 {
            tx.execute(
                "UPDATE towers SET workspace_id = NULL WHERE id = ?1",
                params![tower_id],
            )
            .map_err(internal)?;
        }
        tx.commit().map_err(internal)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::agents::towers::CreateTowerRequest;
    use crate::auth::store::{mint_token, revoke_token};
    use crate::auth::{MintTokenRequest, TokenRole};
    use crate::store::StoreConfig;
    use tokio::sync::broadcast;

    #[test]
    fn claim_folder_rejects_revoked_token_inside_transaction() {
        let dir =
            std::env::temp_dir().join(format!("airport-claim-revoked-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store =
            Store::open_for_test(&dir.join("server.db"), &dir, StoreConfig::default()).unwrap();
        let (tx, _) = broadcast::channel(8);
        store
            .create_tower(
                CreateTowerRequest {
                    id: Some("sp1".into()),
                    place_key: "/work/repo".into(),
                    place_path: "/work/repo".into(),
                    repo_label: None,
                    controller_terminal_key: None,
                    workspace_id: None,
                },
                &tx,
            )
            .unwrap();
        let minted = mint_token(
            &store,
            MintTokenRequest {
                role: TokenRole::Controller,
                tower_id: Some("sp1".into()),
                flight_id: None,
                terminal_key: Some("controller:sp1".into()),
            },
        )
        .unwrap();
        let human = crate::auth::AuthIdentity {
            role: TokenRole::Human,
            tower_id: None,
            flight_id: None,
            terminal_key: None,
        };
        revoke_token(&store, &minted.token_id, &human).unwrap();
        let outcome = claim_folder(&store, "sp1", &minted.token_id).unwrap();
        assert!(matches!(outcome, ClaimOutcome::TokenRevoked));
        assert!(list_folder_claims(&store, None).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
