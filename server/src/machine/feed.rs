use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use airport_machine::{
    HerdrClient, HerdrEndpoint, StatusState, StreamEvent, Terminal, TerminalState, TerminalStatus,
    TerminalTable,
};
use airport_protocol::SessionActivity;
use tokio::sync::watch;

use crate::agents::towers::InboxNotifier;
use crate::agents::towers::store::clear_terminal_activity_marks;
use crate::log::RequestLog;
use crate::machine::live::{is_flight_terminal, is_session_terminal};
use crate::machine::reconcile::{ReconcileDeps, reconcile_snapshot, reconcile_terminal_ended};
/// Explicit Unix socket path for Herdr core's live feed. Unset or blank means no feed.
const HERDR_SOCKET_ENV: &str = "AIRPORT_HERDR_SOCKET";

/// Server-owned in-memory view of Herdr core's live terminal feed.
#[derive(Default)]
pub struct HerdrFeed {
    table: RwLock<TerminalTable>,
}

impl HerdrFeed {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn read_table<R>(&self, f: impl FnOnce(&TerminalTable) -> R) -> R {
        let guard = self.table.read().unwrap_or_else(|e| e.into_inner());
        f(&guard)
    }

    /// Returns `true` iff `terminal` is a Herdr address, the feed is connected, and `terminal` is
    /// absent or `Finished` (never `Live` or `Other`), read atomically under one table lock.
    pub fn is_terminal_gone(&self, terminal: &str) -> bool {
        if terminal.starts_with("controller:") {
            return false;
        }
        self.read_table(|t| {
            t.is_connected()
                && matches!(
                    t.get(terminal),
                    None | Some(Terminal {
                        state: TerminalState::Finished,
                        ..
                    })
                )
        })
    }

    /// Returns `true` iff `terminal` is a Herdr address, the feed is connected, and `terminal` is
    /// absent, `Finished`, or carries labels that do not name `(tower_id, session_key)`.
    pub fn is_session_terminal_gone(
        &self,
        tower_id: &str,
        session_key: &str,
        terminal: &str,
    ) -> bool {
        if terminal.starts_with("controller:") {
            return false;
        }
        self.read_table(|t| {
            t.is_connected()
                && match t.get(terminal) {
                    None => true,
                    Some(term) if !is_session_terminal(term, tower_id, session_key) => true,
                    Some(term) => term.state == TerminalState::Finished,
                }
        })
    }

    /// Returns `true` iff `terminal` is a Herdr address, the feed is connected, and Herdr
    /// positively reports `terminal` as `Finished` (never `None` / absent, `Live`, or `Other`).
    pub fn is_terminal_finished(&self, terminal: &str) -> bool {
        if terminal.starts_with("controller:") {
            return false;
        }
        self.read_table(|t| {
            t.is_connected()
                && matches!(
                    t.get(terminal),
                    Some(Terminal {
                        state: TerminalState::Finished,
                        ..
                    })
                )
        })
    }

    /// Copies live terminals keyed by address while connected; returns `None` when disconnected.
    pub fn live_terminals_snapshot(&self) -> Option<HashMap<String, Terminal>> {
        self.read_table(|t| {
            if !t.is_connected() {
                return None;
            }
            Some(
                t.terminals()
                    .filter(|term| term.state == TerminalState::Live)
                    .map(|term| (term.address.clone(), term.clone()))
                    .collect(),
            )
        })
    }

    /// Returns `(activity, status_ms)` for a live Herdr terminal while connected, or `(None, None)`.
    pub fn terminal_activity(&self, terminal: &str) -> (Option<SessionActivity>, Option<i64>) {
        self.read_table(|t| {
            if !t.is_connected() {
                return (None, None);
            }
            let Some(term) = t.get(terminal) else {
                return (None, None);
            };
            if term.state != TerminalState::Live {
                return (None, None);
            }
            let Some(act) = map_status_state(term.status.as_ref()) else {
                return (None, None);
            };
            (
                Some(act),
                term.status_ms.and_then(|ms| i64::try_from(ms).ok()),
            )
        })
    }

    /// Returns `(activity, status_ms)` for a live Herdr terminal only when its labels still name
    /// `(tower_id, flight_id)`; otherwise `(None, None)`.
    pub fn flight_terminal_activity(
        &self,
        tower_id: &str,
        flight_id: &str,
        terminal: &str,
    ) -> (Option<SessionActivity>, Option<i64>) {
        self.read_table(|t| {
            if !t.is_connected() {
                return (None, None);
            }
            let Some(term) = t.get(terminal) else {
                return (None, None);
            };
            if term.state != TerminalState::Live || !is_flight_terminal(term, tower_id, flight_id) {
                return (None, None);
            }
            let Some(act) = map_status_state(term.status.as_ref()) else {
                return (None, None);
            };
            (
                Some(act),
                term.status_ms.and_then(|ms| i64::try_from(ms).ok()),
            )
        })
    }

    #[cfg(test)]
    pub(crate) fn apply_for_test(&self, ev: StreamEvent) {
        self.table
            .write()
            .unwrap_or_else(|e| e.into_inner())
            .apply(ev);
    }

    /// Reads the explicit socket path from `AIRPORT_HERDR_SOCKET`. Never resolves from `HC_*`,
    /// `XDG_*`, or `HOME`.
    pub fn socket_from_env() -> Option<PathBuf> {
        socket_from_value(std::env::var(HERDR_SOCKET_ENV).ok().as_deref())
    }

    /// Starts the background feed task when `socket` is given; otherwise logs once and returns
    /// `None`.
    pub fn spawn(
        self: &Arc<Self>,
        socket: Option<PathBuf>,
        mut shutdown_rx: watch::Receiver<bool>,
        log: RequestLog,
        runtime: Option<(ReconcileDeps, Arc<InboxNotifier>)>,
    ) -> Option<tokio::task::JoinHandle<()>> {
        let Some(path) = socket else {
            log.log_lifecycle(
                "herdr_feed",
                Some(&format!("disabled: {HERDR_SOCKET_ENV} not set")),
            );
            return None;
        };
        eprintln!("airport-server herdr feed: attaching {}", path.display());
        log.log_lifecycle("herdr_feed", Some("attaching"));
        let feed = Arc::clone(self);
        let client = HerdrClient::new(HerdrEndpoint::from_socket(path));
        Some(tokio::spawn(async move {
            let mut stream = client.subscribe();
            let mut last_activity: HashMap<String, Option<SessionActivity>> = HashMap::new();
            loop {
                let next = tokio::select! {
                    biased;
                    _ = shutdown_rx.changed() => return,
                    ev = stream.next() => ev,
                };
                let Some(ev) = next else {
                    return;
                };
                let note = match &ev {
                    StreamEvent::Connected(s) => {
                        Some(format!("connected terminals={}", s.terminals.len()))
                    }
                    StreamEvent::Reconnected(s) => {
                        Some(format!("reconnected terminals={}", s.terminals.len()))
                    }
                    StreamEvent::Missed(s) => {
                        Some(format!("missed terminals={}", s.terminals.len()))
                    }
                    StreamEvent::Disconnected => Some("disconnected".to_string()),
                    _ => None,
                };
                let action = classify_event(&ev);
                feed.table
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .apply(ev);
                if let Some(detail) = note {
                    log.log_lifecycle("herdr_feed", Some(&detail));
                }
                let (changed_terms, notify_all) =
                    update_last_activity(&feed, &mut last_activity, action.as_ref());
                if let Some((deps, notifier)) = &runtime {
                    if !changed_terms.is_empty() {
                        let store = Arc::clone(&deps.store);
                        let res = tokio::task::spawn_blocking(move || {
                            clear_terminal_activity_marks(&store, &changed_terms)
                        })
                        .await;
                        match res {
                            Ok(Ok(towers)) if !notify_all => {
                                for t in towers {
                                    notifier.notify_tower(&t);
                                }
                            }
                            Ok(Ok(_)) => {}
                            Ok(Err(err)) => log.log_job_error(
                                "herdr_activity",
                                crate::log::classify_store_error(&err),
                            ),
                            Err(_) => log.log_job_error("herdr_activity", "task_failed"),
                        }
                    }
                    if let Some(action @ (FeedAction::Snapshot | FeedAction::TerminalEnded(_))) =
                        action
                    {
                        let deps = deps.clone();
                        let res = tokio::task::spawn_blocking(move || match action {
                            FeedAction::Snapshot => reconcile_snapshot(&deps),
                            FeedAction::TerminalEnded(terminal) => {
                                reconcile_terminal_ended(&deps, &terminal)
                            }
                            _ => Ok(()),
                        })
                        .await;
                        match res {
                            Ok(Ok(())) => {}
                            Ok(Err(err)) => log.log_job_error(
                                "herdr_reconcile",
                                crate::log::classify_store_error(&err),
                            ),
                            Err(_) => log.log_job_error("herdr_reconcile", "task_failed"),
                        }
                    }
                    if notify_all {
                        notifier.notify_all_towers();
                    }
                }
            }
        }))
    }
}

enum FeedAction {
    Snapshot,
    Disconnected,
    TerminalUpdated(String),
    TerminalEnded(String),
}

fn classify_event(ev: &StreamEvent) -> Option<FeedAction> {
    match ev {
        StreamEvent::Connected(_) | StreamEvent::Reconnected(_) | StreamEvent::Missed(_) => {
            Some(FeedAction::Snapshot)
        }
        StreamEvent::Disconnected => Some(FeedAction::Disconnected),
        StreamEvent::TerminalEnded { terminal, .. }
        | StreamEvent::TerminalLost { terminal, .. } => {
            Some(FeedAction::TerminalEnded(terminal.clone()))
        }
        StreamEvent::StatusChanged { terminal, .. } => {
            Some(FeedAction::TerminalUpdated(terminal.clone()))
        }
        StreamEvent::TerminalStarted(t) | StreamEvent::TerminalRestarted(t) => {
            Some(FeedAction::TerminalUpdated(t.address.clone()))
        }
        _ => None,
    }
}

fn update_last_activity(
    feed: &HerdrFeed,
    last: &mut HashMap<String, Option<SessionActivity>>,
    action: Option<&FeedAction>,
) -> (Vec<String>, bool) {
    match action {
        None => (Vec::new(), false),
        Some(FeedAction::Snapshot) => {
            let next = snapshot_activities(feed);
            let changed = next
                .iter()
                .filter(|(addr, act)| last.get(*addr).is_some_and(|prev| prev != *act))
                .map(|(addr, _)| addr.clone())
                .collect();
            *last = next;
            (changed, true)
        }
        Some(FeedAction::Disconnected) => (Vec::new(), true),
        Some(FeedAction::TerminalEnded(term)) => {
            last.remove(term);
            (Vec::new(), false)
        }
        Some(FeedAction::TerminalUpdated(term)) => {
            let (next, _) = feed.terminal_activity(term);
            let changed = last.insert(term.clone(), next) != Some(next);
            (
                if changed {
                    vec![term.clone()]
                } else {
                    Vec::new()
                },
                false,
            )
        }
    }
}

fn snapshot_activities(feed: &HerdrFeed) -> HashMap<String, Option<SessionActivity>> {
    feed.read_table(|t| {
        t.terminals()
            .filter(|term| term.state == TerminalState::Live)
            .map(|term| (term.address.clone(), map_status_state(term.status.as_ref())))
            .collect()
    })
}

fn map_status_state(status: Option<&TerminalStatus>) -> Option<SessionActivity> {
    match status.map(|s| &s.state) {
        Some(StatusState::Working) => Some(SessionActivity::Working),
        Some(StatusState::Idle | StatusState::Done) => Some(SessionActivity::Idle),
        Some(StatusState::Blocked) => Some(SessionActivity::Blocked),
        Some(StatusState::Error) => Some(SessionActivity::Error),
        None | Some(StatusState::Other(_)) => None,
    }
}

fn socket_from_value(raw: Option<&str>) -> Option<PathBuf> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

#[cfg(test)]
#[path = "feed_tests.rs"]
mod tests;
