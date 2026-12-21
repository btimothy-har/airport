//! Atomic Herdr-driven session-end and orphan ticket-release reconciliation.

use std::sync::Arc;

use rusqlite::{OptionalExtension, Transaction, TransactionBehavior, params};
use tokio::sync::broadcast;

use crate::agents::sessions::store::{SESSION_COLS, insert_presence_event, row_to_session};
use crate::agents::towers::store::require_active_tower;
use crate::connections::ConnectionRegistry;
use crate::contract::ServerEvent;
use crate::machine::feed::HerdrFeed;
use crate::machine::runtime::MachineRuntime;
use crate::store::{Store, StoreConfig, StoreError, internal, now_ms};
use crate::tickets::updates::release_tickets_for_holder_tx;

const SERVER_AUTHOR: &str = "server";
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
    holder: &str,
    tower_id: &str,
    now: i64,
) -> Result<(Vec<i64>, Vec<ServerEvent>), StoreError> {
    let (released, evs) = release_tickets_for_holder_tx(
        tx,
        cfg,
        holder,
        SERVER_AUTHOR,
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
    presence_changed_at: Option<i64>,
}

/// Reconciles every non-ended session and orphaned ticket holder on `terminal` across all active
/// towers (`towers.ended_at IS NULL`) when Herdr emits `TerminalEnded` or `TerminalLost`.
pub fn reconcile_terminal_ended(deps: &ReconcileDeps, terminal: &str) -> Result<(), StoreError> {
    if deps.machine.is_settling_terminal(terminal) || !deps.feed.is_terminal_gone(terminal) {
        return Ok(());
    }
    reconcile_matching(deps, |t| t == terminal)
}

/// Reconciles all active towers (`towers.ended_at IS NULL`) against the current connected
/// `TerminalTable` snapshot (`Connected`, `Reconnected`, `Missed`).
pub fn reconcile_snapshot(deps: &ReconcileDeps) -> Result<(), StoreError> {
    let Some(live_terminals) = deps.feed.live_terminals_snapshot() else {
        return Ok(());
    };
    reconcile_matching(deps, |t| {
        !t.starts_with("controller:")
            && !deps.machine.is_settling_terminal(t)
            && !live_terminals.contains(t)
    })
}

fn reconcile_matching(
    deps: &ReconcileDeps,
    matches_term: impl Fn(&str) -> bool,
) -> Result<(), StoreError> {
    let cutoff_ms = now_ms();
    let mut first_err: Option<StoreError> = None;
    for tower_id in active_tower_ids(&deps.store)? {
        let candidates = deps.store.with_conn(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT key, terminal, run_id, presence_changed_at
                     FROM sessions WHERE tower_id = ?1 AND presence != 'ended'
                     ORDER BY key ASC",
                )
                .map_err(internal)?;
            stmt.query_map(params![&tower_id], |r| {
                Ok(SessionCandidate {
                    key: r.get(0)?,
                    terminal: r.get(1)?,
                    run_id: r.get(2)?,
                    presence_changed_at: r.get(3)?,
                })
            })
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)
        })?;
        for c in candidates {
            if !matches_term(&c.terminal) || c.presence_changed_at.is_some_and(|t| t > cutoff_ms) {
                continue;
            }
            if let Err(e) = end_session_and_release(deps, &tower_id, &c.key, &c.terminal, &c.run_id)
                && first_err.is_none()
            {
                first_err = Some(e);
            }
        }
        for holder in find_orphan_holders(&deps.store, &tower_id, &matches_term)? {
            if let Err(e) = release_orphan_holder(deps, &tower_id, &holder, Some(cutoff_ms))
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
            .prepare("SELECT id FROM towers WHERE ended_at IS NULL ORDER BY id ASC")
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
    mut term_matches: impl FnMut(&str) -> bool,
) -> Result<Vec<String>, StoreError> {
    let prefix = format!("{tower_id}/");
    store.with_conn(|conn| {
        let mut stmt = conn
            .prepare(
                "SELECT DISTINCT holder FROM tickets
                 WHERE holder IS NOT NULL AND state IN ('claimed', 'blocked')
                   AND instr(holder, ?1) = 1
                 ORDER BY holder ASC",
            )
            .map_err(internal)?;
        let holders = stmt
            .query_map(params![prefix], |r| r.get::<_, String>(0))
            .map_err(internal)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(internal)?;
        Ok(holders
            .into_iter()
            .filter(|h| h.rsplit_once('@').is_some_and(|(_, t)| term_matches(t)))
            .collect())
    })
}

/// Atomically ends `(tower_id, key, terminal, run_id)` and releases exact-holder tickets when
/// `session_owns_holder` holds, re-checking active tower and `is_terminal_gone` inside the tx.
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
            || !deps.feed.is_terminal_gone(terminal)
        {
            return Ok(None);
        }
        let updated = tx
            .query_row(
                &format!(
                    "UPDATE sessions
                     SET presence = 'ended', ended_reason = 'process_gone',
                         grace_until = NULL, presence_changed_at = ?5
                     WHERE tower_id = ?1 AND key = ?2 AND terminal = ?3
                       AND run_id = ?4 AND presence != 'ended'
                     RETURNING {SESSION_COLS}"
                ),
                params![tower_id, session_key, terminal, run_id, now],
                row_to_session,
            )
            .optional()
            .map_err(internal)?;
        let Some(updated) = updated else {
            return Ok(None);
        };
        let mut events = vec![insert_presence_event(&tx, cfg, tower_id, &updated, now)?];
        let released_ids = if session_owns_holder(tower_id, session_key, terminal) {
            let (ids, ticket_evs) = release_tx(&tx, cfg, session_key, tower_id, now)?;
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
    deps.connections.cancel_timer(tower_id, session_key);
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
            || !deps.feed.is_terminal_gone(terminal)
        {
            return Ok(None);
        }
        let non_ended: Option<(String, Option<i64>)> = tx
            .query_row(
                "SELECT terminal, presence_changed_at FROM sessions
                 WHERE tower_id = ?1 AND key = ?2 AND presence != 'ended'",
                params![tower_id, holder],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()
            .map_err(internal)?;
        if let Some((active_term, changed_at)) = non_ended
            && (!deps.feed.is_terminal_gone(&active_term)
                || snapshot_at.is_some_and(|snap| changed_at.is_some_and(|t| t > snap)))
        {
            return Ok(None);
        }
        let (released_ids, events) = release_tx(&tx, cfg, holder, tower_id, now)?;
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
mod tests {
    use super::*;
    use crate::agents::sessions::contract::{
        RegisterSessionRequest, SessionEndedReason, SessionPresence,
    };
    use crate::agents::sessions::store::{list_sessions, register_session};
    use crate::contract::ServerEventData;
    use airport_machine::{CoreInfo, Snapshot, StreamEvent, Terminal, TerminalState};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static NEXT_DIR: AtomicU64 = AtomicU64::new(1);

    fn snap(address: &str, state: TerminalState) -> StreamEvent {
        let t = Terminal {
            address: address.into(),
            state,
            name: None,
            labels: Default::default(),
            parent: None,
            foreground: None,
            status: None,
            status_ms: None,
            pid: Some(1),
            argv: vec![],
            cwd: "/w".into(),
            keep: false,
            end: None,
        };
        let core = CoreInfo {
            id: "c1".into(),
            name: "t".into(),
        };
        StreamEvent::Connected(Snapshot {
            core,
            seq: 1,
            terminals: vec![t],
        })
    }

    fn setup() -> (PathBuf, ReconcileDeps, broadcast::Receiver<ServerEvent>) {
        let seq = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("as-rec-{}-{seq}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(
            Store::open_for_test(&dir.join("airport.db"), &dir, StoreConfig::default()).unwrap(),
        );
        let sql = "INSERT INTO towers (id, place_key, place_path, created_at) VALUES ('t1', '/tmp/p1', '/tmp/p1', 1000)";
        store
            .with_conn(|c| c.execute(sql, []).map_err(internal))
            .unwrap();
        let (events_tx, events_rx) = broadcast::channel(64);
        let deps = ReconcileDeps {
            store,
            events_tx,
            connections: ConnectionRegistry::new(),
            feed: HerdrFeed::new(),
            machine: Arc::new(MachineRuntime::for_tests()),
        };
        (dir, deps, events_rx)
    }

    fn reg(deps: &ReconcileDeps, key: &str, terminal: &str, run_id: &str) {
        let req = RegisterSessionRequest {
            key: key.into(),
            terminal: terminal.into(),
            worktree: None,
            omp_session_id: None,
            run_id: Some(run_id.into()),
        };
        register_session(&deps.store, &deps.events_tx, "t1", req).unwrap();
    }

    fn seed_ticket(deps: &ReconcileDeps, holder: &str, assigned_to: Option<&str>) -> i64 {
        deps.store
            .with_conn(|c| {
                c.execute(
                    "INSERT INTO tickets (place_key, place_label, title, body, state, holder, assigned_to, filed_by, created_at, updated_at)
                     VALUES ('/tmp/p1', 'p1', 't', 'b', 'claimed', ?1, ?2, 'human', 1000, 1000)",
                    params![holder, assigned_to],
                )
                .map_err(internal)?;
                Ok(c.last_insert_rowid())
            })
            .unwrap()
    }

    fn ticket_state(deps: &ReconcileDeps, id: i64) -> (String, Option<String>, Option<String>) {
        deps.store
            .with_conn(|c| {
                c.query_row(
                    "SELECT state, holder, assigned_to FROM tickets WHERE id = ?1",
                    params![id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .map_err(internal)
            })
            .unwrap()
    }

    #[test]
    fn settle_and_guard_cases() {
        let (dir, deps, mut rx) = setup();
        reg(&deps, "t1/f1@p1", "p1", "r1");
        reg(&deps, "controller:t1", "controller:t1", "rc");
        let tk_same = seed_ticket(&deps, "t1/f1@p1", Some("p1"));
        let tk_other_assign = seed_ticket(&deps, "t1/f1@p1", Some("p2"));
        let tk_other_tower = seed_ticket(&deps, "t2/f1@p9", Some("p9"));
        let tk_other_suffix = seed_ticket(&deps, "t1/f4@p9", Some("p9"));
        while rx.try_recv().is_ok() {}

        // Guard table: disconnected, live, Other("starting"), controller: placeholder, stale run_id.
        for (name, ev, key, term, run_id) in [
            (
                "disconnected",
                StreamEvent::Disconnected,
                "t1/f1@p1",
                "p1",
                "r1",
            ),
            (
                "live",
                snap("p1", TerminalState::Live),
                "t1/f1@p1",
                "p1",
                "r1",
            ),
            (
                "other state",
                snap("p1", TerminalState::Other("starting".into())),
                "t1/f1@p1",
                "p1",
                "r1",
            ),
            (
                "controller placeholder",
                snap("p1", TerminalState::Finished),
                "controller:t1",
                "controller:t1",
                "rc",
            ),
            (
                "stale run_id",
                snap("p1", TerminalState::Finished),
                "t1/f1@p1",
                "p1",
                "r_old",
            ),
        ] {
            deps.feed.apply_for_test(ev);
            assert!(
                end_session_and_release(&deps, "t1", key, term, run_id)
                    .unwrap()
                    .is_none(),
                "guard case {name} must not settle"
            );
        }

        // Exact-holder settle ends session, broadcasts presence event, clears matching assigned_to, preserves other.
        let released = end_session_and_release(&deps, "t1", "t1/f1@p1", "p1", "r1")
            .unwrap()
            .expect("matching run settles");
        assert_eq!(released, vec![tk_same, tk_other_assign]);
        let ended_row = &list_sessions(&deps.store, "t1", Some("t1/f1@p1")).unwrap()[0];
        assert_eq!(ended_row.presence, SessionPresence::Ended);
        assert_eq!(
            ended_row.ended_reason,
            Some(SessionEndedReason::ProcessGone)
        );
        assert_eq!(ended_row.grace_until, None);
        assert!(matches!(
            &rx.try_recv().unwrap().data,
            ServerEventData::SessionPresenceUpdated(d) if d.presence == SessionPresence::Ended
        ));
        assert_eq!(ticket_state(&deps, tk_same), ("ready".into(), None, None));
        assert_eq!(
            ticket_state(&deps, tk_other_assign),
            ("ready".into(), None, Some("p2".into()))
        );

        // Isolate both halves of session_owns_holder: (1) cross-tower with matching suffix, (2) same-tower with mismatched suffix.
        reg(&deps, "t2/f1@p9", "p9", "r1");
        reg(&deps, "t1/f4@p9", "p4", "r4");
        assert!(
            end_session_and_release(&deps, "t1", "t2/f1@p9", "p9", "r1")
                .unwrap()
                .unwrap()
                .is_empty()
        );
        assert!(
            end_session_and_release(&deps, "t1", "t1/f4@p9", "p4", "r4")
                .unwrap()
                .unwrap()
                .is_empty()
        );
        assert_eq!(ticket_state(&deps, tk_other_tower).0, "claimed");
        assert_eq!(ticket_state(&deps, tk_other_suffix).0, "claimed");

        // Orphan holder: cross-tower, disconnected, live holder term, live session term, newer-session skip; then gone settles.
        assert!(
            release_orphan_holder(&deps, "t1", "t2/f1@p9", None)
                .unwrap()
                .is_empty()
        );
        reg(&deps, "t1/f2@p2", "p_active", "r2");
        let tk_orphan = seed_ticket(&deps, "t1/f2@p2", Some("p2"));
        for (ev, snap_at) in [
            (StreamEvent::Disconnected, None),
            (snap("p2", TerminalState::Live), None),
            (snap("p_active", TerminalState::Live), None),
            (snap("p1", TerminalState::Finished), Some(now_ms() - 60_000)),
        ] {
            deps.feed.apply_for_test(ev);
            assert!(
                release_orphan_holder(&deps, "t1", "t1/f2@p2", snap_at)
                    .unwrap()
                    .is_empty()
            );
        }
        assert_eq!(
            release_orphan_holder(&deps, "t1", "t1/f2@p2", Some(now_ms() + 60_000)).unwrap(),
            vec![tk_orphan]
        );

        // Ended tower refuses any write.
        reg(&deps, "t1/f3@p3", "p3", "r3");
        let tk_ended = seed_ticket(&deps, "t1/f3@p3", Some("p3"));
        deps.store
            .with_conn(|c| {
                c.execute("UPDATE towers SET ended_at = 1 WHERE id = 't1'", [])
                    .map_err(internal)
            })
            .unwrap();
        assert!(
            end_session_and_release(&deps, "t1", "t1/f3@p3", "p3", "r3")
                .unwrap()
                .is_none()
        );
        assert!(
            release_orphan_holder(&deps, "t1", "t1/f3@p3", None)
                .unwrap()
                .is_empty()
        );
        assert_eq!(ticket_state(&deps, tk_ended).0, "claimed");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn ticket_release_failure_rolls_back_session_end_and_emits_no_events() {
        let (dir, deps, mut rx) = setup();
        reg(&deps, "t1/f1@p1", "p1", "r1");
        let tid = seed_ticket(&deps, "t1/f1@p1", Some("p1"));
        while rx.try_recv().is_ok() {}
        deps.feed
            .apply_for_test(snap("p1", TerminalState::Finished));
        deps.store.with_conn(|c| c.execute_batch("CREATE TRIGGER abort_tk BEFORE UPDATE ON tickets BEGIN SELECT RAISE(ABORT, 'fault'); END;").map_err(internal)).unwrap();

        assert!(end_session_and_release(&deps, "t1", "t1/f1@p1", "p1", "r1").is_err());
        assert_ne!(
            list_sessions(&deps.store, "t1", None).unwrap()[0].presence,
            SessionPresence::Ended
        );
        assert_eq!(ticket_state(&deps, tid).0, "claimed");
        assert!(rx.try_recv().is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn table_lock_is_not_held_across_sqlite_io_and_rechecks_live_inside_tx() {
        let (dir, deps, _rx) = setup();
        reg(&deps, "t1/f1@p1", "p1", "r1");
        deps.feed
            .apply_for_test(snap("p1", TerminalState::Finished));

        let blocker = rusqlite::Connection::open(dir.join("airport.db")).unwrap();
        blocker.execute_batch("BEGIN IMMEDIATE;").unwrap();
        let bg = deps.clone();
        let handle = std::thread::spawn(move || {
            end_session_and_release(&bg, "t1", "t1/f1@p1", "p1", "r1").unwrap()
        });

        // While worker waits on SQLite, table reads/writes succeed and flipping p1 Live cancels the settle inside the tx.
        std::thread::sleep(std::time::Duration::from_millis(50));
        assert!(deps.feed.live_terminals_snapshot().is_some());
        deps.feed.apply_for_test(snap("p1", TerminalState::Live));

        blocker.execute_batch("ROLLBACK;").unwrap();
        assert!(handle.join().unwrap().is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn reconcile_snapshot_spares_newer_sessions_spans_towers_and_continues_past_faults() {
        let (dir, deps, _rx) = setup();
        deps.store
            .with_conn(|c| {
                c.execute(
                    "INSERT INTO towers(id, place_key, place_path, created_at) VALUES ('t2', '/p2', '/p2', 1)",
                    [],
                )
                .map_err(internal)
            })
            .unwrap();
        reg(&deps, "t1/a@p1", "p1", "ra");
        reg(&deps, "t1/b@p1", "p1", "rb");
        reg(&deps, "t1/new@p9", "p9", "rnew");
        register_session(
            &deps.store,
            &deps.events_tx,
            "t2",
            RegisterSessionRequest {
                key: "t2/f@p1".into(),
                terminal: "p1".into(),
                run_id: Some("rt2".into()),
                worktree: None,
                omp_session_id: None,
            },
        )
        .unwrap();
        let tid_a = seed_ticket(&deps, "t1/a@p1", None);
        let tid_b = seed_ticket(&deps, "t1/b@p1", None);
        let tid_new = seed_ticket(&deps, "t1/new@p9", None);
        let future = now_ms() + 60_000;
        deps.store
            .with_conn(|c| {
                c.execute(
                    "UPDATE sessions SET presence_changed_at = ?1 WHERE key = 't1/new@p9'",
                    params![future],
                )
                .map_err(internal)?;
                c.execute_batch(
                    "CREATE TRIGGER abort_a BEFORE UPDATE ON tickets WHEN OLD.holder = 't1/a@p1' BEGIN SELECT RAISE(ABORT, 'fault'); END;",
                )
                .map_err(internal)
            })
            .unwrap();
        deps.feed
            .apply_for_test(snap("p_live", TerminalState::Live));

        assert!(reconcile_snapshot(&deps).is_err());
        let s1 = list_sessions(&deps.store, "t1", None).unwrap();
        assert_ne!(
            s1.iter().find(|s| s.key == "t1/a@p1").unwrap().presence,
            SessionPresence::Ended
        );
        assert_eq!(
            s1.iter().find(|s| s.key == "t1/b@p1").unwrap().presence,
            SessionPresence::Ended
        );
        assert_ne!(
            s1.iter().find(|s| s.key == "t1/new@p9").unwrap().presence,
            SessionPresence::Ended
        );
        assert_eq!(
            list_sessions(&deps.store, "t2", None).unwrap()[0].presence,
            SessionPresence::Ended
        );
        assert_eq!(ticket_state(&deps, tid_a).0, "claimed");
        assert_eq!(ticket_state(&deps, tid_b).0, "ready");
        assert_eq!(ticket_state(&deps, tid_new).0, "claimed");
        let _ = std::fs::remove_dir_all(&dir);
    }
}
