use crate::agents::towers::contract::{InboxUnreadCounts, InboxUnreadEventData};
use crate::agents::towers::store::{ClockConfig, read_inbox_conn};
use crate::contract::{EventType, ServerEvent, ServerEventData};
use crate::messages::MessageSenderKind;
use crate::store::{Store, now_ms};
use rusqlite::params;
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tokio::sync::{broadcast, watch};

/// Serializes per-tower unread inbox count evaluation and coalesces `inbox_unread_updated` pushes.
pub struct InboxNotifier {
    store: Arc<Store>,
    events_tx: broadcast::Sender<ServerEvent>,
    clock: ClockConfig,
    herdr: Arc<crate::machine::HerdrFeed>,
    last_pushed: Mutex<HashMap<String, InboxUnreadCounts>>,
}

impl InboxNotifier {
    pub fn new(
        store: Arc<Store>,
        events_tx: broadcast::Sender<ServerEvent>,
        clock: ClockConfig,
        herdr: Arc<crate::machine::HerdrFeed>,
    ) -> Self {
        Self {
            store,
            events_tx,
            clock,
            herdr,
            last_pushed: Mutex::new(HashMap::new()),
        }
    }

    /// Seed `last_pushed` for all existing towers at server boot without emitting any event.
    pub fn seed_at_boot(&self) {
        let tower_ids = self.all_tower_ids();
        let mut guard = self.last_pushed.lock().unwrap_or_else(|e| e.into_inner());
        for tower_id in tower_ids {
            if let Ok(counts) = self.store.with_conn(|conn| {
                read_inbox_conn(conn, &tower_id, self.clock, &self.herdr).map(|r| r.counts)
            }) {
                guard.insert(tower_id, counts);
            }
        }
    }

    /// Re-evaluate a tower's unread counts and broadcast `inbox_unread_updated` only if changed.
    pub fn notify_tower(&self, tower_id: &str) {
        let mut guard = self.last_pushed.lock().unwrap_or_else(|e| e.into_inner());
        let counts = match self.store.with_conn(|conn| {
            read_inbox_conn(conn, tower_id, self.clock, &self.herdr).map(|r| r.counts)
        }) {
            Ok(c) => c,
            Err(_) => {
                guard.remove(tower_id);
                return;
            }
        };
        let prev = guard.get(tower_id).copied();
        if prev == Some(counts) {
            return;
        }
        guard.insert(tower_id.to_string(), counts);
        if prev.is_none() && counts.total == 0 {
            return;
        }
        let ev = inbox_unread_event(tower_id, counts);
        let _ = self.events_tx.send(ev);
    }

    /// Read current unread counts for one tower and build an initial `inbox_unread_updated`
    /// event for a newly opened controller SSE stream when `total > 0` (never broadcasts).
    pub fn initial_inbox_unread_event(
        store: &Store,
        tower_id: &str,
        clock: ClockConfig,
        herdr: &crate::machine::HerdrFeed,
    ) -> Option<ServerEvent> {
        let counts = store
            .with_conn(|conn| read_inbox_conn(conn, tower_id, clock, herdr).map(|r| r.counts))
            .ok()?;
        if counts.total == 0 {
            return None;
        }
        Some(inbox_unread_event(tower_id, counts))
    }

    /// Re-evaluate all towers sharing a `place_key`.
    pub fn notify_place(&self, place_key: &str) {
        let tower_ids: Vec<String> = self
            .store
            .with_conn(|conn| {
                let mut stmt = conn
                    .prepare("SELECT id FROM towers WHERE place_key = ?1")
                    .map_err(crate::store::internal)?;
                stmt.query_map(params![place_key], |r| r.get::<_, String>(0))
                    .map_err(crate::store::internal)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(crate::store::internal)
            })
            .unwrap_or_default();
        for tower_id in tower_ids {
            self.notify_tower(&tower_id);
        }
    }

    /// Re-evaluate every tower (used on broadcast lag recovery).
    pub fn notify_all_towers(&self) {
        for tower_id in self.all_tower_ids() {
            self.notify_tower(&tower_id);
        }
    }

    /// Periodic clock tick: only inspect towers that have at least one flight, and recompute
    /// only time-dependent condition counts while reusing cached update and message counts.
    pub fn tick_clock(&self) {
        let active_towers: Vec<(String, String)> = self
            .store
            .with_conn(|conn| {
                let mut stmt = conn
                    .prepare(
                        "SELECT DISTINCT f.tower_id, t.place_key
                         FROM flights f
                         JOIN flight_state fs ON fs.flight_id = f.id AND fs.status = 'open'
                         JOIN towers t ON t.id = f.tower_id",
                    )
                    .map_err(crate::store::internal)?;
                stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .map_err(crate::store::internal)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(crate::store::internal)
            })
            .unwrap_or_default();

        for (tower_id, place_key) in active_towers {
            let mut guard = self.last_pushed.lock().unwrap_or_else(|e| e.into_inner());
            let Some(prev) = guard.get(&tower_id).copied() else {
                drop(guard);
                self.notify_tower(&tower_id);
                continue;
            };
            let conditions = match self.store.with_conn(|conn| {
                super::store::unread_conditions_conn(
                    conn,
                    &tower_id,
                    &place_key,
                    self.clock,
                    &self.herdr,
                )
                .map(|c| c.len())
            }) {
                Ok(n) => n,
                Err(_) => {
                    guard.remove(&tower_id);
                    continue;
                }
            };
            if conditions == prev.conditions {
                continue;
            }
            let next = InboxUnreadCounts {
                total: prev.updates + prev.messages + conditions,
                updates: prev.updates,
                messages: prev.messages,
                conditions,
            };
            guard.insert(tower_id.clone(), next);
            let _ = self.events_tx.send(inbox_unread_event(&tower_id, next));
        }
    }

    fn all_tower_ids(&self) -> Vec<String> {
        self.store
            .with_conn(|conn| {
                let mut stmt = conn
                    .prepare("SELECT id FROM towers")
                    .map_err(crate::store::internal)?;
                stmt.query_map([], |r| r.get::<_, String>(0))
                    .map_err(crate::store::internal)?
                    .collect::<Result<Vec<_>, _>>()
                    .map_err(crate::store::internal)
            })
            .unwrap_or_default()
    }
    /// Watch `events_tx` for mutations that can change controller inbox counts and fan out pushes.
    pub fn spawn_event_watcher(
        self: Arc<Self>,
        mut rx: broadcast::Receiver<ServerEvent>,
        mut shutdown_rx: watch::Receiver<bool>,
    ) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            loop {
                if *shutdown_rx.borrow() {
                    break;
                }
                tokio::select! {
                    _ = shutdown_rx.changed() => break,
                    msg = rx.recv() => match msg {
                        Ok(ev) => self.handle_event(&ev),
                        Err(broadcast::error::RecvError::Lagged(_)) => self.notify_all_towers(),
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        })
    }

    /// Periodic clock loop for time-based flight conditions (`idle`, `unregistered`).
    pub fn spawn_clock_loop(
        self: Arc<Self>,
        mut shutdown_rx: watch::Receiver<bool>,
    ) -> tokio::task::JoinHandle<()> {
        let period = std::time::Duration::from_millis(self.clock.clock_tick_ms.max(10));
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(period);
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                if *shutdown_rx.borrow() {
                    break;
                }
                tokio::select! {
                    _ = shutdown_rx.changed() => break,
                    _ = tick.tick() => {
                        self.tick_clock();
                    }
                }
            }
        })
    }
    fn handle_event(&self, ev: &ServerEvent) {
        match ev.event_type {
            EventType::InboxUnreadUpdated | EventType::Resync => {}
            EventType::TicketCreated
            | EventType::TicketUpdated
            | EventType::TicketMetadataUpdated
            | EventType::TicketAssigned => {
                if let Ok(Some(place_key)) = crate::tickets::ticket_place_for_event(&self.store, ev)
                {
                    self.notify_place(&place_key);
                }
            }
            EventType::MessageCreated => {
                if let ServerEventData::MessageCreated(data) = &ev.data
                    && data.sender_kind != MessageSenderKind::Controller
                {
                    let tower_id = ev.tower_id.as_deref().unwrap_or(&data.tower_id);
                    self.notify_tower(tower_id);
                }
            }
            EventType::TowerCreated
            | EventType::FlightUpdated
            | EventType::PlanUpdated
            | EventType::SessionPresenceUpdated => {
                if let Some(tower_id) = ev.tower_id.as_deref() {
                    self.notify_tower(tower_id);
                }
            }
            _ => {}
        }
    }
}

fn inbox_unread_event(tower_id: &str, counts: InboxUnreadCounts) -> ServerEvent {
    ServerEvent {
        id: 0,
        event_type: EventType::InboxUnreadUpdated,
        tower_id: Some(tower_id.to_string()),
        at: now_ms(),
        data: ServerEventData::InboxUnreadUpdated(InboxUnreadEventData {
            tower_id: tower_id.to_string(),
            total: counts.total,
            updates: counts.updates,
            messages: counts.messages,
            conditions: counts.conditions,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Store, StoreConfig};
    use std::time::Instant;

    #[test]
    fn tick_clock_inspects_only_towers_with_flights_and_reuses_cached_counts() {
        let dir = std::env::temp_dir().join(format!(
            "airport-tick-bench-{}-{}",
            std::process::id(),
            now_ms()
        ));
        std::fs::create_dir_all(&dir).expect("create temp dir");
        let db_path = dir.join("airport.db");
        let store =
            Arc::new(Store::open_for_test(&db_path, &dir, StoreConfig::default()).expect("open"));
        let now = now_ms();

        // Seed 50 towers (45 historical towers with 0 flights, 5 active towers with 1 flight each)
        // and 2,000 tickets + ticket_updates across their places.
        store
            .with_conn(|conn| {
                let tx = conn.transaction().map_err(crate::store::internal)?;
                for i in 0..50 {
                    let tid = format!("t{i}");
                    let place = format!("/work/p{i}");
                    tx.execute(
                        "INSERT INTO towers (id, place_key, folder, label, created_at, created_log_cursor)
                         VALUES (?1, ?2, ?3, '', ?4, 0)",
                        params![tid, place, place, now],
                    )
                    .map_err(crate::store::internal)?;
                    tx.execute(
                        "INSERT INTO tower_state (tower_id, ended_at) VALUES (?1, NULL)",
                        params![tid],
                    )
                    .map_err(crate::store::internal)?;
                    let cid = format!("ag_c{i:015x}");
                    tx.execute(
                        "INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
                         VALUES (?1, ?2, NULL, 'controller', ?3)",
                        params![cid, tid, now],
                    )
                    .map_err(crate::store::internal)?;
                    tx.execute(
                        "INSERT INTO agent_state (agent_id, present, since, current_session_id, terminal, tab)
                         VALUES (?1, 0, ?2, NULL, NULL, NULL)",
                        params![cid, now],
                    )
                    .map_err(crate::store::internal)?;
                    tx.execute(
                        "INSERT INTO controller_inbox (agent_id) VALUES (?1)",
                        params![cid],
                    )
                    .map_err(crate::store::internal)?;
                    if i < 5 {
                        let fid = format!("fl_{i:016x}");
                        let pid = format!("ag_p{i:015x}");
                        tx.execute(
                            "INSERT INTO flights (id, tower_id, callsign, title, charter, repo_json, effort, created_at)
                             VALUES (?1, ?2, 'f1', 'flight', 'c', '{\"key\":\"/k\",\"label\":\"p\",\"main\":\"/m\"}', 'med', ?3)",
                            params![fid, tid, now - 300_000],
                        )
                        .map_err(crate::store::internal)?;
                        tx.execute(
                            "INSERT INTO flight_state (flight_id, status, copy_json, launched, closed_at)
                             VALUES (?1, 'open', '{\"kind\":\"full\",\"path\":\"/w\",\"branch\":\"b\",\"base\":\"main\"}', ?2, NULL)",
                            params![fid, now - 300_000],
                        )
                        .map_err(crate::store::internal)?;
                        tx.execute(
                            "INSERT INTO agents (id, tower_id, flight_id, kind, created_at)
                             VALUES (?1, ?2, ?3, 'pilot', ?4)",
                            params![pid, tid, fid, now - 300_000],
                        )
                        .map_err(crate::store::internal)?;
                        tx.execute(
                            "INSERT INTO agent_state (agent_id, present, since, current_session_id, terminal, tab)
                             VALUES (?1, 0, ?2, NULL, 'p1', NULL)",
                            params![pid, now - 300_000],
                        )
                        .map_err(crate::store::internal)?;
                    }
                    let (akind, aagent): (&str, Option<String>) = if i < 5 {
                        ("agent", Some(format!("ag_p{i:015x}")))
                    } else {
                        ("human", None)
                    };
                    for j in 0..40 {
                        let ticket_id = (i * 40 + j + 1) as i64;
                        tx.execute(
                            "INSERT INTO tickets (id, place_key, place_label, title, body, state, filed_by_kind, filed_by_agent_id, created_at, updated_at, rank)
                             VALUES (?1, ?2, 'P', 'ticket', 'body', 'ready', 'human', NULL, ?3, ?3, ?1)",
                            params![ticket_id, place, now],
                        )
                        .map_err(crate::store::internal)?;
                        tx.execute(
                            "INSERT INTO ticket_updates (ticket_id, kind, state, author_kind, author_agent_id, text, at)
                             VALUES (?1, 'done', 'done', ?2, ?3, 'update', ?4)",
                            params![ticket_id, akind, aagent, now],
                        )
                        .map_err(crate::store::internal)?;
                    }
                }
                tx.commit().map_err(crate::store::internal)?;
                Ok(())
            })
            .expect("seed 50 towers and 2000 tickets");

        let (tx, mut rx) = broadcast::channel(64);
        let notifier = InboxNotifier::new(
            Arc::clone(&store),
            tx,
            ClockConfig::default(),
            crate::machine::HerdrFeed::new(),
        );
        notifier.seed_at_boot();

        let t_before = Instant::now();
        notifier.notify_all_towers();
        let before_us = t_before.elapsed().as_micros();

        let t_after = Instant::now();
        notifier.tick_clock();
        let after_us = t_after.elapsed().as_micros();
        eprintln!("tick_bench_50_towers_2000_tickets: before={before_us}us after={after_us}us");

        // No count changed yet, so nothing broadcast.
        assert!(rx.try_recv().is_err());

        // Now delete the flight on t0 and verify tick_clock detects the condition change (1 -> 0)
        // and reuses cached updates=40 without recomputing tickets.
        let (sess_tx, _) = broadcast::channel(8);
        crate::agents::sessions::store::register_session(
            &store,
            &sess_tx,
            "t0",
            crate::agents::sessions::RegisterSessionRequest {
                agent_id: None,
                key: Some("t0/f1@p1".into()),
                terminal: Some("p1".into()),
                worktree: None,
                omp_session_id: None,
                transcript_path: None,
                run_id: Some("r1".into()),
            },
        )
        .expect("register live session");
        notifier.tick_clock();
        let ev = rx.try_recv().expect("condition change broadcast");
        match ev.data {
            ServerEventData::InboxUnreadUpdated(d) => {
                assert_eq!(d.tower_id, "t0");
                assert_eq!(d.updates, 40);
                assert_eq!(d.messages, 0);
                assert_eq!(d.conditions, 0);
                assert_eq!(d.total, 40);
            }
            other => panic!("unexpected event: {other:?}"),
        }

        let _ = std::fs::remove_dir_all(&dir);
    }
}
