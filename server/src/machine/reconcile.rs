//! Atomic Herdr-driven session-end and orphan ticket-release reconciliation.

use std::sync::Arc;

use airport_protocol::{AgentId, AgentKind};
use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};
use tokio::sync::broadcast;

use crate::agents::sessions::log_store::mark_terminal_sessions_ended;
use crate::agents::sessions::store::{insert_presence_event, project_session_key};
use crate::agents::towers::store::require_active_tower;
use crate::connections::ConnectionRegistry;
use crate::contract::ServerEvent;
use crate::machine::feed::HerdrFeed;
use crate::machine::runtime::MachineRuntime;
use crate::store::{Store, StoreConfig, StoreError, internal, now_ms};
use crate::tickets::release::{ReleaseTarget, release_target_for_agent_tx};
use crate::tickets::updates::release_tickets_for_target_tx;

const SESSION_ENDED_REASON: &str = "the flight's session ended";

#[derive(Clone)]
pub struct ReconcileDeps {
    pub store: Arc<Store>,
    pub events_tx: broadcast::Sender<ServerEvent>,
    pub connections: Arc<ConnectionRegistry>,
    pub feed: Arc<HerdrFeed>,
    pub machine: Arc<MachineRuntime>,
}

/// True iff `session_key` belongs to `tower_id` (`{tower_id}/...`) and ends with `@{terminal}`.
pub(crate) fn session_owns_holder(tower_id: &str, session_key: &str, terminal: &str) -> bool {
    session_key.starts_with(&format!("{tower_id}/"))
        && session_key.rsplit_once('@').map(|(_, t)| t) == Some(terminal)
}

fn tower_is_active(tx: &Transaction<'_>, tower_id: &str) -> Result<bool, StoreError> {
    match require_active_tower(tx, tower_id) {
        Ok(()) => Ok(true),
        Err(StoreError::NotFound(_) | StoreError::Conflict(_)) => Ok(false),
        Err(err) => Err(err),
    }
}

fn release_tx(
    tx: &Transaction<'_>,
    cfg: StoreConfig,
    target: &ReleaseTarget,
    tower_id: &str,
    now: i64,
) -> Result<(Vec<i64>, Vec<ServerEvent>), StoreError> {
    let (released, evs) = release_tickets_for_target_tx(
        tx,
        cfg,
        target,
        &crate::tickets::actors::ActorRef::Program,
        SESSION_ENDED_REASON,
        Some(tower_id),
        now,
    )?;
    Ok((released.into_iter().map(|t| t.id).collect(), evs))
}
struct SessionCandidate {
    key: String,
    terminal: String,
    run_id: String,
    started_at: i64,
}

/// Reconciles every non-ended session and orphaned ticket holder on `terminal` across all active
/// towers (`towers.ended_at IS NULL`) when Herdr emits `TerminalEnded` or `TerminalLost`.
pub fn reconcile_terminal_ended(deps: &ReconcileDeps, terminal: &str) -> Result<(), StoreError> {
    if deps.machine.is_settling_terminal(terminal) || !deps.feed.is_terminal_gone(terminal) {
        return Ok(());
    }
    reconcile_matching(deps, |_tower, _key, t| t == terminal)
}

/// Reconciles all active towers (`towers.ended_at IS NULL`) against the current connected
/// `TerminalTable` snapshot (`Connected`, `Reconnected`, `Missed`).
pub fn reconcile_snapshot(deps: &ReconcileDeps) -> Result<(), StoreError> {
    if !deps.feed.read_table(|t| t.is_connected()) {
        return Ok(());
    }
    reconcile_matching(deps, |tower_id, session_key, t| {
        !deps.machine.is_settling_terminal(t)
            && deps.feed.is_session_terminal_gone(tower_id, session_key, t)
    })
}

fn reconcile_matching(
    deps: &ReconcileDeps,
    matches_term: impl Fn(&str, &str, &str) -> bool,
) -> Result<(), StoreError> {
    let cutoff_ms = now_ms();
    let mut first_err: Option<StoreError> = None;
    for tower_id in active_tower_ids(&deps.store)? {
        let candidates = deps.store.with_conn(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT s.agent_id, a.kind, f.callsign, s.terminal, s.run_id, s.started_at
                     FROM sessions s
                     JOIN agents a ON a.id = s.agent_id
                     LEFT JOIN flights f ON f.id = a.flight_id
                     WHERE a.tower_id = ?1 AND a.kind != 'checker' AND s.ended_at IS NULL AND s.terminal IS NOT NULL
                     ORDER BY s.started_at ASC, s.rowid ASC",
                )
                .map_err(internal)?;
            stmt.query_map(params![&tower_id], |r| {
                let agent_id = AgentId::new(r.get::<_, String>(0)?);
                let kind_s: String = r.get(1)?;
                let kind = AgentKind::parse(&kind_s).ok_or_else(|| {
                    rusqlite::Error::InvalidColumnType(
                        1,
                        "kind".into(),
                        rusqlite::types::Type::Text,
                    )
                })?;
                let callsign: Option<String> = r.get(2)?;
                let terminal: String = r.get(3)?;
                let key = project_session_key(
                    &tower_id,
                    kind,
                    callsign.as_deref(),
                    &agent_id,
                    Some(&terminal),
                );
                Ok(SessionCandidate {
                    key,
                    terminal,
                    run_id: r.get(4)?,
                    started_at: r.get(5)?,
                })
            })
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)
        })?;
        for c in candidates {
            if !matches_term(&tower_id, &c.key, &c.terminal) || c.started_at > cutoff_ms {
                continue;
            }
            if let Err(e) = end_session_and_release(deps, &tower_id, &c.key, &c.terminal, &c.run_id)
                && first_err.is_none()
            {
                first_err = Some(e);
            }
        }
        for (flight_id, holder) in find_orphan_holders(&deps.store, &tower_id, &matches_term)? {
            if let Err(e) =
                release_orphan_holder(deps, &tower_id, &flight_id, &holder, Some(cutoff_ms))
                && first_err.is_none()
            {
                first_err = Some(e);
            }
        }
    }
    first_err.map_or(Ok(()), Err)
}

fn active_tower_ids(store: &Store) -> Result<Vec<String>, StoreError> {
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare("SELECT t.id FROM towers t JOIN tower_state ts ON ts.tower_id = t.id WHERE ts.ended_at IS NULL ORDER BY t.rowid ASC")
            .map_err(internal)?;
        stmt.query_map([], |r| r.get(0))
            .map_err(internal)?
            .collect::<Result<Vec<String>, _>>()
            .map_err(internal)
    })
}

fn find_orphan_holders(
    store: &Store,
    tower_id: &str,
    mut term_matches: impl FnMut(&str, &str, &str) -> bool,
) -> Result<Vec<(airport_protocol::FlightId, String)>, StoreError> {
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT t.holding_flight_id,
                        hf.tower_id || '/' || hf.callsign || '@' || COALESCE(hast.terminal, '')
                 FROM tickets t
                 JOIN flights hf ON hf.id = t.holding_flight_id
                 JOIN agents ha ON ha.id = t.holding_agent_id
                 JOIN agent_state hast ON hast.agent_id = ha.id
                 WHERE t.holder_kind = 'flight' AND t.state IN ('claimed', 'blocked')
                   AND hf.tower_id = ?1
                 ORDER BY 1 ASC",
            )
            .map_err(internal)?;
        let holders = stmt
            .query_map(params![tower_id], |r| {
                Ok((
                    airport_protocol::FlightId::new(r.get::<_, String>(0)?),
                    r.get::<_, String>(1)?,
                ))
            })
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(holders
            .into_iter()
            .filter(|(_, h)| {
                h.rsplit_once('@')
                    .is_some_and(|(_, t)| term_matches(tower_id, h, t))
            })
            .collect())
    })
}

/// Atomically ends `(tower_id, key, terminal, run_id)` and releases exact-holder tickets when
/// `session_owns_holder` holds, re-checking active tower and `is_session_terminal_gone` inside the tx.
pub(crate) fn end_session_and_release(
    deps: &ReconcileDeps,
    tower_id: &str,
    session_key: &str,
    terminal: &str,
    run_id: &str,
) -> Result<Option<Vec<i64>>, StoreError> {
    let cfg = deps.store.cfg();
    let now = now_ms();
    let outcome = deps.store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        if !tower_is_active(&tx, tower_id)?
            || deps.machine.is_settling_terminal(terminal)
            || !deps
                .feed
                .is_session_terminal_gone(tower_id, session_key, terminal)
        {
            return Ok(None);
        }
        let updated =
            mark_terminal_sessions_ended(&tx, tower_id, session_key, terminal, run_id, now)?;
        let Some(updated) = updated else {
            return Ok(None);
        };
        let mut events = vec![insert_presence_event(&tx, cfg, tower_id, &updated, now)?];
        let has_other_live: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sessions WHERE agent_id = ?1 AND ended_at IS NULL)",
                params![updated.agent_id.as_str()],
                |r| r.get(0),
            )
            .map_err(internal)?;
        let released_ids = if !has_other_live
            && let Some(target) = release_target_for_agent_tx(&tx, &updated.agent_id)?
        {
            let (ids, ticket_evs) = release_tx(&tx, cfg, &target, tower_id, now)?;
            events.extend(ticket_evs);
            ids
        } else {
            Vec::new()
        };
        tx.commit().map_err(internal)?;
        Ok(Some((released_ids, events)))
    })?;

    let Some((released_ids, events)) = outcome else {
        return Ok(None);
    };
    deps.connections
        .close_session_run(tower_id, session_key, run_id);
    for ev in events {
        let _ = deps.events_tx.send(ev);
    }
    Ok(Some(released_ids))
}

/// Releases `claimed`/`blocked` tickets for an own-tower holder (`{tower_id}/...@{terminal}`) whose
/// terminal is gone and which has no live or newer-than-snapshot non-ended session in `tower_id`.
pub(crate) fn release_orphan_holder(
    deps: &ReconcileDeps,
    tower_id: &str,
    flight_id: &airport_protocol::FlightId,
    holder: &str,
    snapshot_at: Option<i64>,
) -> Result<Vec<i64>, StoreError> {
    let Some((_, terminal)) = holder.rsplit_once('@') else {
        return Ok(Vec::new());
    };
    if !session_owns_holder(tower_id, holder, terminal) {
        return Ok(Vec::new());
    }
    let cfg = deps.store.cfg();
    let now = now_ms();
    let outcome = deps.store.with_conn(|conn| {
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(internal)?;
        if !tower_is_active(&tx, tower_id)?
            || deps.machine.is_settling_terminal(terminal)
            || !deps
                .feed
                .is_session_terminal_gone(tower_id, holder, terminal)
        {
            return Ok(None);
        }
        let live: Option<(Option<String>, i64)> = tx
            .query_row(
                "SELECT s.terminal, s.started_at
                 FROM sessions s
                 JOIN agents a ON a.id = s.agent_id
                 WHERE a.flight_id = ?1 AND a.kind = 'pilot' AND s.ended_at IS NULL
                 ORDER BY s.started_at DESC, s.rowid DESC
                 LIMIT 1",
                params![flight_id.as_str()],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(internal)?;
        if let Some((active_term, started_at)) = live {
            let term_live = active_term
                .as_deref()
                .is_none_or(|t| !deps.feed.is_session_terminal_gone(tower_id, holder, t));
            if term_live || snapshot_at.is_some_and(|snap| started_at > snap) {
                return Ok(None);
            }
        }
        let (released_ids, events) = release_tx(
            &tx,
            cfg,
            &ReleaseTarget::Flight(flight_id.clone()),
            tower_id,
            now,
        )?;
        if released_ids.is_empty() {
            return Ok(None);
        }
        tx.commit().map_err(internal)?;
        Ok(Some((released_ids, events)))
    })?;

    let Some((released_ids, events)) = outcome else {
        return Ok(Vec::new());
    };
    for ev in events {
        let _ = deps.events_tx.send(ev);
    }
    Ok(released_ids)
}

#[cfg(test)]
#[path = "reconcile_checker_tests.rs"]
mod checker_tests;
#[cfg(test)]
#[path = "reconcile_tests.rs"]
mod tests;
