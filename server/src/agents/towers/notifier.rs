use crate::agents::towers::contract::{InboxUnreadCounts, InboxUnreadEventData};
use crate::agents::towers::store::{ClockConfig, read_inbox_conn};
use crate::contract::{EventType, ServerEvent, ServerEventData};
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
    last_pushed: Mutex<HashMap<String, InboxUnreadCounts>>,
}

impl InboxNotifier {
    pub fn new(
        store: Arc<Store>,
        events_tx: broadcast::Sender<ServerEvent>,
        clock: ClockConfig,
    ) -> Self {
        Self {
            store,
            events_tx,
            clock,
            last_pushed: Mutex::new(HashMap::new()),
        }
    }

    /// Seed `last_pushed` for all existing towers at server boot without emitting any event.
    pub fn seed_at_boot(&self) {
        let tower_ids = self.all_tower_ids();
        let mut guard = self.last_pushed.lock().unwrap_or_else(|e| e.into_inner());
        for tower_id in tower_ids {
            if let Ok(counts) = self
                .store
                .with_conn(|conn| read_inbox_conn(conn, &tower_id, self.clock).map(|r| r.counts))
            {
                guard.insert(tower_id, counts);
            }
        }
    }

    /// Re-evaluate a tower's unread counts and broadcast `inbox_unread_updated` only if changed.
    pub fn notify_tower(&self, tower_id: &str) {
        let mut guard = self.last_pushed.lock().unwrap_or_else(|e| e.into_inner());
        let counts = match self
            .store
            .with_conn(|conn| read_inbox_conn(conn, tower_id, self.clock).map(|r| r.counts))
        {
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
    ) -> Option<ServerEvent> {
        let counts = store
            .with_conn(|conn| read_inbox_conn(conn, tower_id, clock).map(|r| r.counts))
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

    /// Re-evaluate every tower (used on broadcast lag recovery or periodic clock ticks).
    pub fn notify_all_towers(&self) {
        for tower_id in self.all_tower_ids() {
            self.notify_tower(&tower_id);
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

    /// Periodic clock loop for time-based flight conditions (`idle`, `unregistered`, startup `out_of_contact`).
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
                        self.notify_all_towers();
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
            EventType::TowerCreated
            | EventType::MessageBoardTopicCreated
            | EventType::MessageBoardPostCreated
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
