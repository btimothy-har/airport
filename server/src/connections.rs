use crate::auth::AuthIdentity;
use crate::store::now_ms;
use airport_protocol::ConnectionRecord;
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

pub const DEFAULT_PRESENCE_GRACE_MS: u64 = 20_000;
pub const DEFAULT_RESTART_GRACE_MS: u64 = 30_000;

#[derive(Debug, Clone, Copy)]
pub struct PresenceConfig {
    pub disconnect_grace_ms: u64,
    pub restart_grace_ms: u64,
}

impl Default for PresenceConfig {
    fn default() -> Self {
        Self {
            disconnect_grace_ms: DEFAULT_PRESENCE_GRACE_MS,
            restart_grace_ms: DEFAULT_RESTART_GRACE_MS,
        }
    }
}

impl PresenceConfig {
    pub fn from_env() -> Self {
        let parse = |name: &str, default: u64| {
            std::env::var(name)
                .ok()
                .and_then(|s| s.trim().parse::<u64>().ok())
                .unwrap_or(default)
        };
        Self {
            disconnect_grace_ms: parse("AIRPORT_PRESENCE_GRACE_MS", DEFAULT_PRESENCE_GRACE_MS),
            restart_grace_ms: parse("AIRPORT_RESTART_GRACE_MS", DEFAULT_RESTART_GRACE_MS),
        }
    }
}

struct ConnEntry {
    record: ConnectionRecord,
    run_id: Option<String>,
    close_tx: watch::Sender<bool>,
}

#[derive(Default)]
struct RegistryInner {
    next_id: u64,
    next_timer_gen: u64,
    entries: HashMap<u64, ConnEntry>,
    by_token: HashMap<String, HashSet<u64>>,
    by_session: HashMap<(String, String), HashSet<u64>>,
    pending_timers: HashMap<(String, String), (u64, watch::Sender<bool>)>,
}

#[derive(Default)]
pub struct ConnectionRegistry {
    inner: Mutex<RegistryInner>,
}

pub struct ConnectionGuard {
    registry: Arc<ConnectionRegistry>,
    connection_id: u64,
}

impl ConnectionGuard {
    pub fn set_run_id(&self, run_id: String) {
        self.registry.set_run_id(self.connection_id, run_id);
    }
}

impl Drop for ConnectionGuard {
    fn drop(&mut self) {
        self.registry.unregister(self.connection_id);
    }
}

impl ConnectionRegistry {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn register(
        self: &Arc<Self>,
        token_id: &str,
        identity: &AuthIdentity,
        session_key: Option<String>,
        run_id: Option<String>,
    ) -> (ConnectionGuard, watch::Receiver<bool>) {
        let (close_tx, close_rx) = watch::channel(false);
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.next_id += 1;
        let connection_id = inner.next_id;
        let record = ConnectionRecord {
            connection_id,
            token_id: token_id.to_string(),
            role: identity.role,
            tower_id: identity.tower_id.clone(),
            flight_id: identity.flight_id.clone(),
            terminal_key: identity.terminal_key.clone(),
            session_key: session_key.clone(),
            connected_at: now_ms(),
        };
        inner.entries.insert(
            connection_id,
            ConnEntry {
                record,
                run_id,
                close_tx,
            },
        );
        inner
            .by_token
            .entry(token_id.to_string())
            .or_default()
            .insert(connection_id);
        if let (Some(tower_id), Some(sk)) = (identity.tower_id.clone(), session_key) {
            inner
                .by_session
                .entry((tower_id, sk))
                .or_default()
                .insert(connection_id);
        }
        drop(inner);
        (
            ConnectionGuard {
                registry: Arc::clone(self),
                connection_id,
            },
            close_rx,
        )
    }

    fn set_run_id(&self, connection_id: u64, run_id: String) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = inner.entries.get_mut(&connection_id) {
            entry.run_id = Some(run_id);
        }
    }

    fn unregister(&self, connection_id: u64) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(entry) = inner.entries.remove(&connection_id) else {
            return;
        };
        if let Some(ids) = inner.by_token.get_mut(&entry.record.token_id) {
            ids.remove(&connection_id);
            if ids.is_empty() {
                inner.by_token.remove(&entry.record.token_id);
            }
        }
        if let (Some(tower_id), Some(sk)) = (entry.record.tower_id, entry.record.session_key) {
            let key = (tower_id, sk);
            if let Some(ids) = inner.by_session.get_mut(&key) {
                ids.remove(&connection_id);
                if ids.is_empty() {
                    inner.by_session.remove(&key);
                }
            }
        }
    }

    pub fn close_token(&self, token_id: &str) -> usize {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let Some(ids) = inner.by_token.get(token_id) else {
            return 0;
        };
        let mut closed = 0;
        for id in ids {
            if let Some(entry) = inner.entries.get(id) {
                let _ = entry.close_tx.send(true);
                closed += 1;
            }
        }
        closed
    }

    pub fn close_session(&self, tower_id: &str, session_key: &str) -> usize {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let key = (tower_id.to_string(), session_key.to_string());
        let Some(ids) = inner.by_session.get(&key) else {
            return 0;
        };
        let mut closed = 0;
        for id in ids {
            if let Some(entry) = inner.entries.get(id) {
                let _ = entry.close_tx.send(true);
                closed += 1;
            }
        }
        closed
    }

    /// Close connections for `(tower_id, session_key)` belonging to `run_id` (or unbound to a run),
    /// leaving streams already registered under a newer run untouched.
    pub fn close_session_run(&self, tower_id: &str, session_key: &str, run_id: &str) -> usize {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let key = (tower_id.to_string(), session_key.to_string());
        let Some(ids) = inner.by_session.get(&key) else {
            return 0;
        };
        let mut closed = 0;
        for id in ids {
            if let Some(entry) = inner.entries.get(id)
                && entry.run_id.as_deref().is_none_or(|r| r == run_id)
            {
                let _ = entry.close_tx.send(true);
                closed += 1;
            }
        }
        closed
    }

    pub fn session_connection_count(&self, tower_id: &str, session_key: &str) -> usize {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .by_session
            .get(&(tower_id.to_string(), session_key.to_string()))
            .map_or(0, HashSet::len)
    }

    pub fn arm_timer(&self, tower_id: &str, session_key: &str) -> (u64, watch::Receiver<bool>) {
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.next_timer_gen += 1;
        let timer_gen = inner.next_timer_gen;
        let key = (tower_id.to_string(), session_key.to_string());
        if let Some((_, old_tx)) = inner.pending_timers.insert(key, (timer_gen, cancel_tx)) {
            let _ = old_tx.send(true);
        }
        (timer_gen, cancel_rx)
    }

    pub fn cancel_timer(&self, tower_id: &str, session_key: &str) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, tx)) = inner
            .pending_timers
            .remove(&(tower_id.to_string(), session_key.to_string()))
        {
            let _ = tx.send(true);
        }
    }

    pub fn take_timer_if_current(&self, tower_id: &str, session_key: &str, timer_gen: u64) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let key = (tower_id.to_string(), session_key.to_string());
        if inner
            .pending_timers
            .get(&key)
            .is_some_and(|(cur, _)| *cur == timer_gen)
        {
            inner.pending_timers.remove(&key);
            true
        } else {
            false
        }
    }

    pub fn list_for_tower(&self, tower_id: &str) -> Vec<ConnectionRecord> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let mut out: Vec<ConnectionRecord> = inner
            .entries
            .values()
            .filter(|e| e.record.tower_id.as_deref() == Some(tower_id))
            .map(|e| e.record.clone())
            .collect();
        out.sort_by_key(|c| (c.connected_at, c.connection_id));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::TokenRole;

    #[test]
    fn close_session_run_closes_only_matching_run_and_keeps_newer_run_open() {
        let reg = ConnectionRegistry::new();
        let id = AuthIdentity {
            role: TokenRole::Pilot,
            tower_id: Some("t1".into()),
            flight_id: Some("f1".into()),
            terminal_key: Some("p1".into()),
        };
        let (_g1, rx1) = reg.register("tok1", &id, Some("t1/f1@p1".into()), Some("r1".into()));
        let (_g2, rx2) = reg.register("tok1", &id, Some("t1/f1@p1".into()), Some("r2".into()));
        assert_eq!(reg.close_session_run("t1", "t1/f1@p1", "r1"), 1);
        assert!(*rx1.borrow());
        assert!(!*rx2.borrow());
    }
}
