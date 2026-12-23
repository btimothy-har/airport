use crate::agents::flights::{InboxCondition, InboxConditionEntry, store::list_flights_conn};
use crate::agents::identities::store::ensure_controller_agent_tx;
use crate::agents::sessions::{SessionActivity, SessionPresence};
use crate::agents::towers::contract::{
    ControllerInboxResponse, EndTowerResponse, FolderClaim, FolderClaimHolder,
    ScrubContextResponse, Tower, TowerStatusFlight, TowerStatusPlanSummary, TowerStatusQueue,
    TowerStatusResponse, TowerStatusTicketRef, UpdateTowerRequest,
};
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::store::{
    Store, StoreError, TOWER_SELECT, insert_event_tx, internal, now_ms, row_to_tower,
    validate_workspace_id, workspace_conflict,
};
use crate::tickets::news::open_ticket_titles;
use rusqlite::{Connection, OptionalExtension, TransactionBehavior, params};
use std::collections::HashSet;
use tokio::sync::broadcast;

pub use super::inbox_store::{get_controller_state, mark_inbox_read, update_controller_state};
pub(crate) use super::inbox_store::{read_inbox_conn, unread_conditions_conn};

#[derive(Debug, Clone, Copy)]
pub struct ClockConfig {
    pub idle_ms: i64,
    pub unregistered_ms: i64,
    pub clock_tick_ms: u64,
}

impl Default for ClockConfig {
    fn default() -> Self {
        Self {
            idle_ms: 600_000,
            unregistered_ms: 120_000,
            clock_tick_ms: 5_000,
        }
    }
}

impl ClockConfig {
    pub fn from_env() -> Self {
        let mut cfg = Self::default();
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
}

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
        "SELECT ended_at FROM tower_state WHERE tower_id = ?1",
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

pub fn create_tower(
    store: &Store,
    req: crate::agents::towers::CreateTowerRequest,
    events_tx: &broadcast::Sender<ServerEvent>,
) -> Result<Tower, StoreError> {
    let id = crate::store::mint_tower_id()?;
    let place_key = crate::identifiers::validate_place_key("place_key", &req.place_key)
        .map_err(StoreError::BadRequest)?;
    let folder = match req.folder {
        Some(raw) => {
            let t = raw.trim().to_string();
            if t.is_empty() {
                return Err(StoreError::BadRequest("folder must be non-empty".into()));
            }
            t
        }
        None => place_key.clone(),
    };
    let label = match req.label {
        Some(raw) => {
            let t = raw.trim().to_string();
            if t.is_empty() {
                return Err(StoreError::BadRequest("label must be non-empty".into()));
            }
            t
        }
        None => std::path::Path::new(&place_key)
            .file_name()
            .and_then(|n| n.to_str())
            .filter(|s| !s.is_empty())
            .unwrap_or("/")
            .to_string(),
    };
    let workspace_id = req
        .workspace_id
        .as_deref()
        .map(validate_workspace_id)
        .transpose()?
        .map(str::to_owned);
    let repo_json = req
        .repo
        .as_ref()
        .map(serde_json::to_string)
        .transpose()
        .map_err(internal)?;
    let reports_enabled = req.reports_enabled.unwrap_or(false);
    let at = now_ms();
    let (ctrl_term, ctrl_tab, ctrl_since, ctrl_launched) = match &req.controller {
        Some(ctrl) => (
            Some(ctrl.terminal.clone()),
            Some(ctrl.tab.clone()),
            ctrl.since,
            Some(ctrl.launched),
        ),
        None => (req.controller_terminal_key.clone(), None, at, None),
    };
    let cfg = store.cfg();
    let select_sql = format!("{TOWER_SELECT} WHERE t.id = ?1");
    store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        let active_exists: bool = tx
            .query_row(
                "SELECT EXISTS(
                     SELECT 1 FROM towers t
                     JOIN tower_state ts ON ts.tower_id = t.id
                     WHERE t.place_key = ?1 AND ts.ended_at IS NULL
                 )",
                params![&place_key],
                |r| r.get(0),
            )
            .map_err(internal)?;
        if active_exists {
            return Err(StoreError::Conflict(format!(
                "an active tower already exists for place '{place_key}'"
            )));
        }
        let newest = crate::tickets::news::newest_update_id(&tx)?;
        tx.execute(
            "INSERT INTO towers (id, place_key, folder, label, created_log_cursor, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![&id, &place_key, &folder, &label, newest, at],
        )
        .map_err(internal)?;
        if let Err(err) = tx.execute(
            "INSERT INTO tower_state (tower_id, workspace_id, space_folder, repo_json, reports_enabled, ended_at)
             VALUES (?1, ?2, ?3, ?4, ?5, NULL)",
            params![
                &id,
                &workspace_id,
                &req.space_folder,
                &repo_json,
                i64::from(reports_enabled),
            ],
        ) {
            if let Some(conflict) = workspace_conflict(&err, workspace_id.as_deref()) {
                return Err(conflict);
            }
            return Err(internal(err));
        }
        let ctrl_agent_id = ensure_controller_agent_tx(
            &tx,
            &id,
            ctrl_term.as_deref(),
            ctrl_tab.as_deref(),
            ctrl_since,
        )?;
        if let Some(launched) = ctrl_launched {
            tx.execute(
                "UPDATE agent_state SET launched = ?2 WHERE agent_id = ?1",
                params![ctrl_agent_id.as_str(), launched],
            )
            .map_err(internal)?;
        }
        let tower = tx
            .query_row(&select_sql, params![&id], row_to_tower)
            .map_err(internal)?;
        let event = insert_event_tx(
            &tx,
            cfg,
            EventType::TowerCreated,
            Some(tower.id.clone()),
            at,
            ServerEventData::TowerCreated(tower.clone()),
        )?;
        tx.commit().map_err(internal)?;
        let _ = events_tx.send(event);
        Ok(tower)
    })
}

pub fn update_tower(
    store: &Store,
    tower_id: &str,
    req: UpdateTowerRequest,
) -> Result<Tower, StoreError> {
    // Tower folder and label are immutable identity fields on `towers`.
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

    let select_sql = format!("{TOWER_SELECT} WHERE t.id = ?1");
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

        if let Some(next) = &req.repo
            && next.main != existing.folder
        {
            return Err(StoreError::BadRequest(
                "tower repo.main must match tower folder".into(),
            ));
        }
        if let (Some(prev), Some(next)) = (&existing.repo, &req.repo)
            && prev.key != next.key
        {
            return Err(StoreError::BadRequest(
                "tower repo cannot be changed to a different repository".into(),
            ));
        }

        let next_reports = req.reports_enabled.unwrap_or(existing.reports_enabled);
        let next_workspace = workspace_id.unwrap_or(existing.workspace_id.as_deref());

        tx.execute(
            "UPDATE tower_state
             SET reports_enabled = ?2,
                 space_folder = COALESCE(?3, space_folder),
                 repo_json = COALESCE(?4, repo_json),
                 workspace_id = ?5
             WHERE tower_id = ?1",
            params![
                tower_id,
                i64::from(next_reports),
                req.space_folder,
                repo_json,
                next_workspace,
            ],
        )
        .map_err(|err| workspace_conflict(&err, next_workspace).unwrap_or_else(|| internal(err)))?;
        if let Some(ctrl) = &req.controller {
            let ctrl_agent_id = ensure_controller_agent_tx(
                &tx,
                tower_id,
                Some(&ctrl.terminal),
                Some(&ctrl.tab),
                ctrl.since,
            )?;
            tx.execute(
                "UPDATE agent_state SET launched = ?2 WHERE agent_id = ?1",
                params![ctrl_agent_id.as_str(), ctrl.launched],
            )
            .map_err(internal)?;
        }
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
}

pub fn end_tower(
    store: &Store,
    events_tx: &broadcast::Sender<ServerEvent>,
    tower_id: &str,
) -> Result<EndTowerResult, StoreError> {
    let select_sql = format!("{TOWER_SELECT} WHERE t.id = ?1");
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
            });
        }
        let flight_count: i64 = tx
            .query_row(
                "SELECT COUNT(*) FROM flights f JOIN flight_state fs ON fs.flight_id = f.id WHERE f.tower_id = ?1 AND fs.status = 'open'",
                params![tower_id],
                |r| r.get(0),
            )
            .map_err(internal)?;
        if flight_count > 0 {
            return Err(StoreError::Conflict(format!(
                "tower '{tower_id}' still has {flight_count} flight(s): close them before ending the tower"
            )));
        }

        let now = now_ms();
        tx.execute("UPDATE tower_state SET ended_at = ?2, workspace_id = NULL WHERE tower_id = ?1", params![tower_id, now])
            .map_err(internal)?;
        tx.execute("DELETE FROM folder_claims WHERE tower_id = ?1", params![tower_id]).map_err(internal)?;
        let revoked_tokens: Vec<(String, Option<String>)> = tx
            .prepare("UPDATE tokens SET revoked_at = ?2 WHERE tower_id = ?1 AND revoked_at IS NULL RETURNING token_id, token_file")
            .map_err(internal)?
            .query_map(params![tower_id, now], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        tx.execute(
            "UPDATE sessions
             SET ended_at = ?2, ended_reason = 'tower_ended'
             WHERE ended_at IS NULL
               AND agent_id IN (SELECT id FROM agents WHERE tower_id = ?1)",
            params![tower_id, now],
        )
        .map_err(internal)?;
        tx.execute(
            "UPDATE agent_state
             SET present = 0, current_session_id = NULL, tab = NULL,
                 since = CASE WHEN present = 1 THEN ?2 ELSE since END
             WHERE agent_id IN (SELECT id FROM agents WHERE tower_id = ?1)",
            params![tower_id, now],
        )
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
        })
    })
}

/// Evaluate server-owned flight conditions for a tower from current SQLite state (pure read).
pub(crate) fn evaluate_flight_conditions(
    conn: &Connection,
    tower_id: &str,
    place_key: &str,
    clock: ClockConfig,
    herdr: &crate::machine::HerdrFeed,
    now: i64,
) -> Result<Vec<InboxConditionEntry>, StoreError> {
    let mut stmt = conn
        .prepare(
            "SELECT f.callsign, COALESCE(past.terminal, ''), fs.launched,
                    CASE
                        WHEN past.present = 1 THEN 'live'
                        WHEN EXISTS (
                            SELECT 1 FROM sessions s
                            WHERE s.agent_id = pa.id AND s.terminal IS past.terminal
                        ) THEN 'ended'
                        ELSE NULL
                    END AS presence,
                    fp.state, fp.holds,
                    (
                        SELECT MIN(CASE
                            WHEN t.state IN ('claimed', 'blocked') THEN COALESCE(t.claimed_at, t.updated_at)
                            ELSE t.updated_at
                        END)
                        FROM tickets t
                        WHERE (t.state IN ('claimed', 'blocked')
                               AND t.holder = (f.tower_id || '/' || f.callsign || '@' || COALESCE(past.terminal, '')))
                           OR (t.place_key = ?2
                               AND t.state = 'ready'
                               AND t.holder IS NULL
                               AND t.assigned_to IN (COALESCE(past.terminal, ''), f.callsign, f.tower_id || '/' || f.callsign || '@' || COALESCE(past.terminal, '')))
                    ) AS work_since
             FROM flights f
             JOIN flight_state fs ON fs.flight_id = f.id AND fs.status = 'open'
             JOIN agents pa ON pa.flight_id = f.id AND pa.kind = 'pilot'
             JOIN agent_state past ON past.agent_id = pa.id
             LEFT JOIN flight_plans fp
               ON fp.id = (
                   SELECT fp2.id FROM flight_plans fp2
                   WHERE fp2.state = 'held'
                     AND fp2.tower_id = f.tower_id
                     AND fp2.flight_id = f.callsign
                   ORDER BY fp2.id DESC LIMIT 1
               )
             WHERE f.tower_id = ?1
             ORDER BY f.callsign ASC, past.terminal ASC",
        )
        .map_err(internal)?;
    let rows = stmt
        .query_map(params![tower_id, place_key], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, i64>(2)?,
                r.get::<_, Option<String>>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<i64>>(5)?,
                r.get::<_, Option<i64>>(6)?,
            ))
        })
        .map_err(internal)?;

    let mut out = Vec::new();
    for row in rows {
        let (callsign, terminal, launched, presence, plan_state, plan_holds, work_since) =
            row.map_err(internal)?;
        let (activity, activity_changed_at) = herdr.flight_terminal_activity(
            tower_id,
            &airport_protocol::Callsign::new(&callsign),
            &terminal,
        );
        let flight_terminal = format!("{callsign}@{terminal}");
        let entry = match presence.as_deref() {
            Some("ended") => Some((InboxCondition::Ended, None)),
            None if now.saturating_sub(launched) >= clock.unregistered_ms => {
                Some((InboxCondition::Unregistered, None))
            }
            Some("live") if activity == Some(SessionActivity::Blocked) => {
                Some((InboxCondition::Blocked, None))
            }
            Some("live") if activity == Some(SessionActivity::Error) => {
                Some((InboxCondition::Error, None))
            }
            Some("live") if plan_state.as_deref() == Some("held") => {
                Some((InboxCondition::Held, plan_holds.filter(|&h| h >= 1)))
            }
            Some("live")
                if activity == Some(SessionActivity::Idle)
                    && let Some(ws) = work_since
                    && activity_changed_at
                        .is_some_and(|t| now.saturating_sub(t.max(ws)) >= clock.idle_ms) =>
            {
                Some((InboxCondition::Idle, None))
            }
            _ => None,
        };
        if let Some((condition, hold_number)) = entry {
            out.push(InboxConditionEntry {
                flight_terminal,
                condition,
                hold_number,
            });
        }
    }
    Ok(out)
}

/// Clears `idle`/`blocked`/`error` ack marks for active-tower flights on `terminals` and returns
/// the affected active tower IDs.
pub(crate) fn clear_terminal_activity_marks(
    store: &Store,
    terminals: &[String],
) -> Result<Vec<String>, StoreError> {
    store.with_conn(|conn| {
        let tx = conn.transaction().map_err(internal)?;
        let mut towers = Vec::new();
        let mut seen = HashSet::new();
        for terminal in terminals {
            let mut stmt = tx
                .prepare(
                    "SELECT f.tower_id, f.id
                     FROM flights f
                     JOIN flight_state fs ON fs.flight_id = f.id
                     JOIN tower_state ts ON ts.tower_id = f.tower_id
                     JOIN agents pa ON pa.flight_id = f.id AND pa.kind = 'pilot'
                     JOIN agent_state ast ON ast.agent_id = pa.id
                     WHERE ts.ended_at IS NULL AND fs.status = 'open' AND ast.terminal = ?1",
                )
                .map_err(internal)?;
            let flights: Vec<(String, String)> = stmt
                .query_map(params![terminal], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(internal)?
                .collect::<Result<Vec<_>, _>>()
                .map_err(internal)?;
            drop(stmt);
            for (tower_id, flight_id) in flights {
                tx.execute(
                    "DELETE FROM controller_condition_acks
                     WHERE flight_id = ?1
                       AND condition IN ('idle', 'blocked', 'error')",
                    params![flight_id],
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
    herdr: &crate::machine::HerdrFeed,
    include_place: bool,
    pilot_flight_id: Option<&str>,
) -> Result<TowerStatusResponse, StoreError> {
    let tower: Tower = conn
        .query_row(
            &format!("{TOWER_SELECT} WHERE t.id = ?1"),
            params![tower_id],
            row_to_tower,
        )
        .optional()
        .map_err(internal)?
        .ok_or_else(|| StoreError::NotFound(format!("tower '{tower_id}' not found")))?;

    let controller_presence = conn
        .query_row(
            "SELECT ast.present,
                    EXISTS(SELECT 1 FROM sessions s WHERE s.agent_id = ca.id)
             FROM agents ca
             JOIN agent_state ast ON ast.agent_id = ca.id
             WHERE ca.tower_id = ?1 AND ca.kind = 'controller'",
            params![tower_id],
            |r| Ok((r.get::<_, i64>(0)? != 0, r.get::<_, i64>(1)? != 0)),
        )
        .optional()
        .map_err(internal)?
        .and_then(|(present, has_session)| {
            if present {
                Some(SessionPresence::Live)
            } else if has_session {
                Some(SessionPresence::Ended)
            } else {
                None
            }
        });

    let place = if include_place {
        crate::places::store::resolve_place_conn(conn, &tower.folder)
            .ok()
            .flatten()
    } else {
        None
    };

    let eval_conditions =
        evaluate_flight_conditions(conn, tower_id, &tower.place_key, clock, herdr, now_ms())?;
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
        started_at: i64,
        ended_at: Option<i64>,
        omp_session_id: Option<String>,
    }

    let mut ticket_stmt = conn
        .prepare(
            "SELECT t.id, t.title, t.state, t.holder, t.assigned_to, t.place_key
             FROM tickets t
             WHERE t.state != 'closed'
              AND (t.place_key = ?1 OR substr(t.holder, 1, length(?2) + 1) = (?2 || '/'))
             ORDER BY t.id ASC",
        )
        .map_err(internal)?;
    let mut ticket_rows: Vec<StatusTicketRow> = ticket_stmt
        .query_map(params![tower.place_key, tower_id], |r| {
            Ok(StatusTicketRow {
                id: r.get(0)?,
                title: r.get(1)?,
                state: r.get(2)?,
                holder: r.get(3)?,
                assigned_to: r.get(4)?,
                place_key: r.get(5)?,
                done_by: None,
            })
        })
        .map_err(internal)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(internal)?;
    drop(ticket_stmt);
    for row in &mut ticket_rows {
        if row.state == "done" {
            row.done_by = crate::tickets::reserved::latest_done_author(conn, row.id)?;
        }
    }

    let flight_records = list_flights_conn(conn, tower_id)?;
    let mut flights = Vec::with_capacity(flight_records.len());
    for fr in flight_records {
        let sk = format!("{tower_id}/{}@{}", fr.callsign, fr.terminal);
        let ft = format!("{}@{}", fr.callsign, fr.terminal);
        let sess: Option<StatusSessionRow> = conn
            .query_row(
                "SELECT s.run_id, s.worktree, s.started_at, s.ended_at, s.omp_session_id
                 FROM sessions s
                 WHERE s.agent_id = ?1
                   AND (s.ended_at IS NULL OR s.terminal = ?2)
                 ORDER BY (s.ended_at IS NULL) DESC, s.started_at DESC, s.rowid DESC
                 LIMIT 1",
                params![fr.pilot_agent_id.as_str(), fr.terminal.as_str()],
                |r| {
                    Ok(StatusSessionRow {
                        run_id: r.get(0)?,
                        worktree: r.get(1)?,
                        started_at: r.get(2)?,
                        ended_at: r.get(3)?,
                        omp_session_id: r.get(4)?,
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
            activity,
            activity_changed_at,
            omp_id,
        ) = match sess {
            Some(s) => {
                let parsed_presence = if s.ended_at.is_none() {
                    Some(SessionPresence::Live)
                } else {
                    Some(SessionPresence::Ended)
                };
                let presence_changed_at = s.ended_at.or(Some(s.started_at));
                let (act, act_at) = if parsed_presence == Some(SessionPresence::Ended) {
                    (None, None)
                } else {
                    herdr.flight_terminal_activity(tower_id, &fr.callsign, &fr.terminal)
                };
                (
                    Some(s.run_id),
                    s.worktree,
                    parsed_presence,
                    presence_changed_at,
                    act,
                    act_at,
                    s.omp_session_id,
                )
            }
            None => (None, None, None, None, None, None, None),
        };
        let can_see_plan = pilot_flight_id.is_none_or(|pfid| pfid == fr.callsign.as_str());
        let plan = if can_see_plan {
            let row = conn
                .query_row(
                    "SELECT id, state, holds, doc FROM flight_plans
                     WHERE tower_id = ?1
                       AND flight_id = ?2
                     ORDER BY state IN ('active', 'held') DESC, id DESC
                     LIMIT 1",
                    params![tower_id, fr.callsign.as_str()],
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
                .map_err(internal)?;
            row.and_then(|(id, st, holds, doc)| {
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

        let flight_holder_prefix = format!("{tower_id}/{}@", fr.callsign);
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
                    a == fr.terminal.as_str() || a == fr.callsign.as_str() || a == sk.as_str()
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
            callsign: fr.callsign,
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
            session_file: None,
            presence_changed_at,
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
        label: Some(tower.label),
        place_key: tower.place_key,
        place_path: tower.folder,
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
    herdr: &crate::machine::HerdrFeed,
    include_place: bool,
    pilot_flight_id: Option<&str>,
) -> Result<TowerStatusResponse, StoreError> {
    store.with_conn(|conn| {
        read_tower_status_conn(conn, tower_id, clock, herdr, include_place, pilot_flight_id)
    })
}

pub fn get_controller_inbox(
    store: &Store,
    tower_id: &str,
    clock: ClockConfig,
    herdr: &crate::machine::HerdrFeed,
    include_status: bool,
) -> Result<ControllerInboxResponse, StoreError> {
    store.with_conn(|conn| {
        let mut inbox = read_inbox_conn(conn, tower_id, clock, herdr)?;
        if include_status {
            inbox.status = Some(read_tower_status_conn(
                conn, tower_id, clock, herdr, true, None,
            )?);
        }
        Ok(inbox)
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
    let select_sql = format!("{TOWER_SELECT} WHERE t.id = ?1");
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
        push_unique(&mut place_paths, &mut seen_paths, Some(tower.folder));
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
                "SELECT s.worktree FROM sessions s
                 JOIN agents a ON a.id = s.agent_id
                 WHERE a.tower_id = ?1 AND s.worktree IS NOT NULL
                 ORDER BY s.started_at DESC, s.rowid DESC",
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
                "SELECT c.place_key, c.tower_id, c.token_id, c.claimed_at, ts.workspace_id
                 FROM folder_claims c JOIN tower_state ts ON ts.tower_id = c.tower_id WHERE c.place_key = ?1",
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
                "UPDATE tower_state SET workspace_id = NULL WHERE tower_id = ?1",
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
        let tower = store
            .create_tower(
                CreateTowerRequest {
                    place_key: "/work/repo".into(),
                    folder: None,
                    label: None,
                    reports_enabled: None,
                    workspace_id: None,
                    space_folder: None,
                    repo: None,
                    controller_terminal_key: None,
                    controller: None,
                },
                &tx,
            )
            .unwrap();
        let minted = mint_token(
            &store,
            MintTokenRequest {
                role: TokenRole::Controller,
                tower_id: Some(tower.id.clone()),
                flight_id: None,
                terminal_key: Some(format!("controller:{}", tower.id)),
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
        let outcome = claim_folder(&store, &tower.id, &minted.token_id).unwrap();
        assert!(matches!(outcome, ClaimOutcome::TokenRevoked));
        assert!(list_folder_claims(&store, None).unwrap().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
