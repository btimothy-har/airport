use crate::auth::AuthIdentity;
use crate::store::now_ms;
use airport_protocol::{AgentId, ConnectionRecord};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use tokio::sync::watch;

struct ConnEntry {
    record: ConnectionRecord,
    agent_id: Option<AgentId>,
    run_id: Option<String>,
    close_tx: watch::Sender<bool>,
}

#[derive(Default)]
struct RegistryInner {
    next_id: u64,
    entries: HashMap<u64, ConnEntry>,
    by_token: HashMap<String, HashSet<u64>>,
    by_agent: HashMap<(String, AgentId), HashSet<u64>>,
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
            session_key,
            connected_at: now_ms(),
        };
        let agent_id = identity.agent_id.clone();
        inner.entries.insert(
            connection_id,
            ConnEntry {
                record,
                agent_id: agent_id.clone(),
                run_id,
                close_tx,
            },
        );
        inner
            .by_token
            .entry(token_id.to_string())
            .or_default()
            .insert(connection_id);
        if let (Some(tower_id), Some(aid)) = (identity.tower_id.clone(), agent_id) {
            inner
                .by_agent
                .entry((tower_id, aid))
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
        if let (Some(tower_id), Some(aid)) = (entry.record.tower_id, entry.agent_id) {
            let key = (tower_id, aid);
            if let Some(ids) = inner.by_agent.get_mut(&key) {
                ids.remove(&connection_id);
                if ids.is_empty() {
                    inner.by_agent.remove(&key);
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

    /// Close connections for `(tower_id, agent_id)` belonging to `run_id` (or unbound to a run),
    /// leaving streams already registered under a newer run untouched.
    pub fn close_session_run(&self, tower_id: &str, agent_id: &AgentId, run_id: &str) -> usize {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let key = (tower_id.to_string(), agent_id.clone());
        let Some(ids) = inner.by_agent.get(&key) else {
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

    pub fn connected_controller_towers(&self) -> HashSet<String> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner
            .entries
            .values()
            .filter(|e| e.record.role == crate::auth::TokenRole::Controller)
            .filter_map(|e| e.record.tower_id.clone())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::TokenRole;

    #[test]
    fn close_session_run_closes_only_matching_run_and_keeps_newer_run_open() {
        let reg = ConnectionRegistry::new();
        let agent_id = AgentId::new("ag_0000000000000001");
        let id = AuthIdentity {
            role: TokenRole::Pilot,
            agent_id: Some(agent_id.clone()),
            tower_id: Some("t1".into()),
            flight_id: Some(airport_protocol::FlightId::new("fl_0000000000000001")),
            flight_callsign: Some(airport_protocol::Callsign::new("f1")),
            terminal_key: Some("p1".into()),
        };
        let (_old_a, old_a) = reg.register("tok1", &id, None, Some("r1".into()));
        let (_old_b, old_b) = reg.register("tok1", &id, None, Some("r1".into()));
        let (_unbound, unbound) = reg.register("tok1", &id, None, None);
        let (_newer, newer) = reg.register("tok1", &id, None, Some("r2".into()));

        assert_eq!(reg.close_session_run("t1", &agent_id, "r1"), 3);
        assert!(*old_a.borrow());
        assert!(*old_b.borrow());
        assert!(*unbound.borrow());
        assert!(!*newer.borrow());
    }
}
