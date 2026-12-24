use crate::agents::flights::{InboxCondition, InboxConditionEntry, store::list_flights_conn};
use crate::agents::sessions::{SessionActivity, SessionPresence};
use crate::agents::towers::contract::{
    ControllerInboxResponse, Tower, TowerStatusFlight, TowerStatusPlanSummary, TowerStatusQueue,
    TowerStatusResponse, TowerStatusTicketRef,
};
use crate::agents::towers::inbox_store::read_inbox_conn;
use crate::store::{Store, StoreError, TOWER_SELECT, internal, now_ms, row_to_tower};
use rusqlite::{Connection, OptionalExtension, params};
use std::collections::HashSet;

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
            "SELECT f.id, f.callsign, past.terminal, fs.launched,
                    CASE
                        WHEN EXISTS (SELECT 1 FROM sessions s WHERE s.agent_id = pa.id AND s.ended_at IS NULL) THEN 'live'
                        WHEN EXISTS (
                            SELECT 1 FROM sessions s
                            WHERE s.agent_id = pa.id AND s.terminal = past.terminal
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
                        LEFT JOIN agents ha ON ha.id = t.holding_agent_id
                        WHERE (t.state IN ('claimed', 'blocked')
                              AND ha.flight_id = f.id)
                           OR (t.place_key = ?2
                               AND t.state = 'ready'
                               AND t.holder_kind IS NULL
                               AND t.assigned_flight_id = f.id)
                    ) AS work_since
             FROM flights f
             JOIN flight_state fs ON fs.flight_id = f.id AND fs.status = 'open'
             JOIN agents pa ON pa.flight_id = f.id AND pa.kind = 'pilot'
             JOIN agent_state past ON past.agent_id = pa.id
             LEFT JOIN plans fp
               ON fp.id = (
                  SELECT fp2.id FROM plans fp2
                  WHERE fp2.state = 'held'
                    AND fp2.flight_id = f.id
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
                r.get::<_, String>(2)?,
                r.get::<_, i64>(3)?,
                r.get::<_, Option<String>>(4)?,
                r.get::<_, Option<String>>(5)?,
                r.get::<_, Option<i64>>(6)?,
                r.get::<_, Option<i64>>(7)?,
            ))
        })
        .map_err(internal)?;

    let mut out = Vec::new();
    for row in rows {
        let (flight_id, callsign, terminal, launched, presence, plan_state, plan_holds, work_since) =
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
                flight_id: airport_protocol::FlightId::new(flight_id),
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

fn parse_plan_state(s: &str) -> Option<crate::plans::PlanState> {
    match s {
        "active" => Some(crate::plans::PlanState::Active),
        "held" => Some(crate::plans::PlanState::Held),
        "complete" => Some(crate::plans::PlanState::Complete),
        "ended" => Some(crate::plans::PlanState::Ended),
        _ => None,
    }
}

/// Compute the complete read-only tower status from a single SQLite connection snapshot (zero writes).
pub(crate) fn read_tower_status_conn(
    conn: &Connection,
    tower_id: &str,
    clock: ClockConfig,
    herdr: &crate::machine::HerdrFeed,
    include_place: bool,
    pilot_flight_id: Option<&airport_protocol::FlightId>,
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
            "SELECT EXISTS(SELECT 1 FROM sessions s WHERE s.agent_id = ca.id AND s.ended_at IS NULL),
                    EXISTS(SELECT 1 FROM sessions s WHERE s.agent_id = ca.id)
             FROM agents ca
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

    let repo_folder = tower
        .repo
        .as_ref()
        .map(|r| r.main.as_str())
        .unwrap_or(tower.place_key.as_str());
    let place = if include_place {
        crate::places::store::resolve_place_conn(conn, repo_folder)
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

    struct StatusSessionRow {
        run_id: String,
        worktree: Option<String>,
        started_at: i64,
        ended_at: Option<i64>,
        omp_session_id: Option<String>,
    }

    let ticket_rows =
        crate::tickets::actors::load_tower_status_tickets(conn, &tower.place_key, tower_id)?;

    let flight_records = list_flights_conn(conn, tower_id)?;
    let mut flights = Vec::with_capacity(flight_records.len());
    for fr in flight_records {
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
        let can_see_plan = pilot_flight_id.is_none_or(|pfid| *pfid == fr.id);
        let plan = if can_see_plan {
            let row = conn
                .query_row(
                    "SELECT p.id, p.state, p.holds,
                            (SELECT s.id FROM steps s
                             WHERE s.plan_id = p.id
                               AND s.state NOT IN ('completed', 'dropped')
                             ORDER BY s.position ASC
                             LIMIT 1)
                    FROM plans p
                    WHERE p.flight_id = ?1
                    ORDER BY p.state IN ('active', 'held') DESC, p.id DESC
                    LIMIT 1",
                    params![fr.id.as_str()],
                    |r| {
                        Ok((
                            r.get::<_, i64>(0)?,
                            r.get::<_, String>(1)?,
                            r.get::<_, i64>(2)?,
                            r.get::<_, Option<String>>(3)?,
                        ))
                    },
                )
                .optional()
                .map_err(internal)?;
            row.and_then(|(id, st, holds, active_step)| {
                Some(TowerStatusPlanSummary {
                    id,
                    state: parse_plan_state(&st)?,
                    holds,
                    active_step,
                })
            })
        } else {
            None
        };

        let (condition, hold_number) = cond_map
            .get(&ft)
            .map(|&(c, h)| (Some(c), h))
            .unwrap_or((None, None));

        let mut holds = Vec::new();
        let mut assigned = Vec::new();
        for row in &ticket_rows {
            let st = row.state;
            if matches!(
                st,
                crate::tickets::TicketState::Claimed | crate::tickets::TicketState::Blocked
            ) && row.holding_flight_id.as_ref() == Some(&fr.id)
            {
                holds.push(TowerStatusTicketRef {
                    id: row.id,
                    title: row.title.clone(),
                    state: st,
                    assigned_to: row.assigned_to.clone(),
                    done_by: row.done_by.clone(),
                });
            }
            if row.place_key == tower.place_key && row.assigned_flight_id.as_ref() == Some(&fr.id) {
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
        let st = row.state;
        let item = TowerStatusTicketRef {
            id: row.id,
            title: row.title,
            state: st,
            assigned_to: row.assigned_to,
            done_by: row.done_by,
        };
        match st {
            crate::tickets::TicketState::Ready if !row.has_holder => ready.push(item),
            crate::tickets::TicketState::New => fresh.push(item),
            crate::tickets::TicketState::Done => done.push(item),
            _ => {}
        }
    }

    Ok(TowerStatusResponse {
        tower_id: tower.id,
        label: Some(tower.label),
        place_key: tower.place_key.clone(),
        place_path: tower
            .repo
            .as_ref()
            .map(|r| r.main.clone())
            .unwrap_or(tower.place_key),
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
    pilot_flight_id: Option<&airport_protocol::FlightId>,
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
