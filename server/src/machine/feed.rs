use std::collections::{HashMap, HashSet};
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

    /// Copies the set of live terminal addresses while connected; returns `None` when disconnected.
    pub fn live_terminals_snapshot(&self) -> Option<HashSet<String>> {
        self.read_table(|t| {
            if !t.is_connected() {
                return None;
            }
            Some(
                t.terminals()
                    .filter(|term| term.state == TerminalState::Live)
                    .map(|term| term.address.clone())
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
mod tests {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixListener;

    async fn accept_sub(
        listener: &UnixListener,
        seq: u64,
        terminals_json: &str,
    ) -> tokio::net::UnixStream {
        let (mut sock, _) = listener.accept().await.unwrap();
        let (r, mut w) = sock.split();
        let mut r = BufReader::new(r);
        let mut line = String::new();
        r.read_line(&mut line).await.unwrap();
        let id1: serde_json::Value = serde_json::from_str(&line).unwrap();
        w.write_all(
            format!(
                r#"{{"jsonrpc":"2.0","id":{},"result":{{"generation":1,"core":{{"id":"c1","name":"h"}}}}}}"#,
                id1["id"]
            )
            .as_bytes(),
        )
        .await
        .unwrap();
        w.write_all(b"\n").await.unwrap();
        line.clear();
        r.read_line(&mut line).await.unwrap();
        let id2: serde_json::Value = serde_json::from_str(&line).unwrap();
        w.write_all(
            format!(
                r#"{{"jsonrpc":"2.0","id":{},"result":{{"seq":{seq},"terminals":{terminals_json}}}}}"#,
                id2["id"]
            )
            .as_bytes(),
        )
        .await
        .unwrap();
        w.write_all(b"\n").await.unwrap();
        w.flush().await.unwrap();
        sock
    }

    async fn wait_until(what: &str, mut pred: impl FnMut() -> bool) {
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        while !pred() {
            assert!(tokio::time::Instant::now() < deadline, "timed out: {what}");
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    }

    #[test]
    fn socket_from_value_requires_non_empty_explicit_path() {
        assert_eq!(socket_from_value(None), None);
        assert_eq!(socket_from_value(Some("")), None);
        assert_eq!(socket_from_value(Some("   ")), None);
        assert_eq!(
            socket_from_value(Some(" /tmp/h.sock ")),
            Some(PathBuf::from("/tmp/h.sock"))
        );
    }

    #[tokio::test]
    async fn spawn_without_socket_runs_no_task() {
        let feed = HerdrFeed::new();
        let (_tx, rx) = watch::channel(false);
        assert!(feed.spawn(None, rx, RequestLog::noop(), None).is_none());
    }

    #[tokio::test]
    async fn spawn_attaches_clears_on_disconnect_replaces_on_reconnect_and_shuts_down() {
        let dir = std::env::temp_dir().join(format!("as-hf-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("h.sock");
        let listener = UnixListener::bind(&sock).unwrap();
        let (drop_tx, drop_rx) = tokio::sync::oneshot::channel::<()>();
        let (reconn_tx, reconn_rx) = tokio::sync::oneshot::channel::<()>();

        let srv = tokio::spawn(async move {
            let t1 = r#"{"address":"t1","state":"live","labels":{"airport.tower":"tw_1"},"argv":[],"cwd":"/w"}"#;
            let s1 = accept_sub(&listener, 1, &format!("[{t1}]")).await;
            let _ = drop_rx.await;
            drop(s1);
            let _ = reconn_rx.await;
            let t2 = r#"{"address":"t2","state":"live","labels":{},"argv":[],"cwd":"/w"}"#;
            let _s2 = accept_sub(&listener, 2, &format!("[{t2}]")).await;
            std::future::pending::<()>().await;
        });

        let feed = HerdrFeed::new();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = feed
            .spawn(Some(sock), shutdown_rx, RequestLog::noop(), None)
            .expect("feed task spawned");

        wait_until("initial connect", || {
            feed.read_table(TerminalTable::is_connected)
        })
        .await;
        assert_eq!(feed.read_table(|t| t.len()), 1);
        assert!(feed.read_table(|t| t.get("t1").is_some()));

        let _ = drop_tx.send(());
        wait_until("disconnect clears table", || {
            !feed.read_table(TerminalTable::is_connected) && feed.read_table(|t| t.is_empty())
        })
        .await;

        let _ = reconn_tx.send(());
        wait_until("reconnect replaces table", || {
            feed.read_table(|t| t.is_connected() && t.get("t2").is_some() && t.get("t1").is_none())
        })
        .await;

        let _ = shutdown_tx.send(true);
        tokio::time::timeout(std::time::Duration::from_secs(2), handle)
            .await
            .expect("feed task did not exit on shutdown")
            .unwrap();
        srv.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn terminal_activity_and_last_activity_transitions() {
        use airport_machine::{CoreInfo, Snapshot};
        let mk =
            |addr: &str, state: TerminalState, st: Option<StatusState>, ms: Option<u64>| Terminal {
                address: addr.into(),
                name: None,
                state,
                labels: Default::default(),
                parent: None,
                foreground: None,
                status: st.map(|state| TerminalStatus { app: None, state }),
                status_ms: ms,
                pid: None,
                argv: vec![],
                cwd: "/w".into(),
                keep: false,
                end: None,
            };
        let snap = |terms: Vec<Terminal>| Snapshot {
            core: CoreInfo {
                id: "c1".into(),
                name: "s".into(),
            },
            seq: 1,
            terminals: terms,
        };
        let feed = HerdrFeed::new();
        let mut last = HashMap::new();
        assert_eq!(feed.terminal_activity("pw"), (None, None));

        use SessionActivity as A;
        use StatusState as S;
        use TerminalState as T;
        let live = |a, st, ms| mk(a, T::Live, st, ms);
        feed.apply_for_test(StreamEvent::Connected(snap(vec![
            live("pw", Some(S::Working), Some(10)),
            live("pi", Some(S::Idle), Some(20)),
            live("pd", Some(S::Done), Some(30)),
            live("pb", Some(S::Blocked), Some(40)),
            live("pe", Some(S::Error), Some(50)),
            live("pn", None, None),
            live("po", Some(S::Other("x".into())), Some(60)),
            mk("pf", T::Finished, Some(S::Working), Some(70)),
        ])));
        for (a, exp) in [
            ("pw", (Some(A::Working), Some(10))),
            ("pi", (Some(A::Idle), Some(20))),
            ("pd", (Some(A::Idle), Some(30))),
            ("pb", (Some(A::Blocked), Some(40))),
            ("pe", (Some(A::Error), Some(50))),
            ("pn", (None, None)),
            ("po", (None, None)),
            ("pf", (None, None)),
        ] {
            assert_eq!(feed.terminal_activity(a), exp);
        }
        // Initial Connected seeds last_activity without clearing ack marks.
        assert_eq!(
            update_last_activity(&feed, &mut last, Some(&FeedAction::Snapshot)),
            (vec![], true)
        );
        let mut step = |ev: StreamEvent| {
            let action = classify_event(&ev);
            feed.apply_for_test(ev);
            update_last_activity(&feed, &mut last, action.as_ref())
        };
        // Idle -> Done keeps mapped activity unchanged (no clear).
        assert_eq!(
            step(StreamEvent::StatusChanged {
                terminal: "pi".into(),
                status: Some(TerminalStatus {
                    app: None,
                    state: S::Done
                }),
                status_ms: Some(25),
            }),
            (vec![], false)
        );
        // TerminalEnded prunes last_activity; TerminalRestarted treats unseen address as changed.
        assert_eq!(
            step(StreamEvent::TerminalEnded {
                terminal: "pw".into(),
                end: airport_machine::TerminalEnd {
                    reason: None,
                    exit_code: Some(0),
                    signal: None,
                    finished_ms: Some(26)
                },
            }),
            (vec![], false)
        );
        assert_eq!(
            step(StreamEvent::TerminalRestarted(live(
                "pw",
                Some(S::Working),
                Some(27)
            ))),
            (vec!["pw".into()], false)
        );
        // Disconnected suppresses reads while preserving last_activity.
        assert_eq!(step(StreamEvent::Disconnected), (vec![], true));
        assert_eq!(feed.terminal_activity("pw"), (None, None));
        // Reconnected with unchanged pi preserves ack; new px ignores; changed pb->Error clears pb only.
        assert_eq!(
            step(StreamEvent::Reconnected(snap(vec![
                live("pi", Some(S::Idle), Some(25)),
                live("pb", Some(S::Error), Some(99)),
                live("px", Some(S::Blocked), Some(100)),
            ]))),
            (vec!["pb".into()], true)
        );
        // Missed with changed pi->Working clears pi.
        assert_eq!(
            step(StreamEvent::Missed(snap(vec![live(
                "pi",
                Some(S::Working),
                Some(101)
            )]))),
            (vec!["pi".into()], true)
        );
    }

    #[tokio::test]
    async fn clear_activity_marks_active_towers_only_and_logs_errors_without_stalling_feed() {
        let dir = std::env::temp_dir().join(format!("as-ha-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let store = Arc::new(
            crate::store::Store::open_for_test(
                &dir.join("airport.db"),
                &dir,
                crate::store::StoreConfig::default(),
            )
            .unwrap(),
        );
        store
            .with_conn(|c| {
                c.execute_batch(
                    "INSERT INTO towers(id, place_key, place_path, created_at) VALUES ('t1', '/p1', '/p1', 1);
                     INSERT INTO towers(id, place_key, place_path, created_at, ended_at) VALUES ('t_old', '/p2', '/p2', 1, 2);
                     INSERT INTO flights(tower_id, id, title, charter, repo_json, effort, terminal, launched, copy_json)
                       VALUES ('t1', 'f1', 'a', 'c', '{}', 'med', 'p1', 1, '{}'),
                              ('t1', 'f2', 'a', 'c', '{}', 'med', 'p2', 1, '{}'),
                              ('t_old', 'fo', 'a', 'c', '{}', 'med', 'p1', 1, '{}');
                     INSERT INTO flight_conditions(tower_id, flight_terminal, condition)
                       VALUES ('t1', 'f1@p1', 'idle'), ('t1', 'f1@p1', 'blocked'),
                              ('t1', 'f1@p1', 'error'), ('t1', 'f1@p1', 'held'),
                              ('t1', 'f1@p1', 'out_of_contact'), ('t1', 'f2@p2', 'idle'),
                              ('t_old', 'fo@p1', 'idle');",
                )
                .map_err(crate::store::internal)
            })
            .unwrap();

        assert_eq!(
            clear_terminal_activity_marks(&store, &["p1".into()]).unwrap(),
            vec!["t1"]
        );
        let remaining: Vec<(String, String, String)> = store
            .with_conn(|c| {
                let mut st = c.prepare("SELECT tower_id, flight_terminal, condition FROM flight_conditions ORDER BY tower_id, flight_terminal, condition").map_err(crate::store::internal)?;
                st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).map_err(crate::store::internal)?.collect::<Result<Vec<_>, _>>().map_err(crate::store::internal)
            })
            .unwrap();
        assert_eq!(
            remaining,
            vec![
                ("t1".into(), "f1@p1".into(), "held".into()),
                ("t1".into(), "f1@p1".into(), "out_of_contact".into()),
                ("t1".into(), "f2@p2".into(), "idle".into()),
                ("t_old".into(), "fo@p1".into(), "idle".into()),
            ]
        );

        // Fault on clear_terminal_activity_marks logs job_error job=herdr_activity and feed stays alive.
        store
            .with_conn(|c| {
                c.execute_batch(
                    "INSERT INTO flight_conditions(tower_id, flight_terminal, condition) VALUES ('t1', 'f1@p1', 'idle');
                     CREATE TRIGGER abort_fc BEFORE DELETE ON flight_conditions BEGIN SELECT RAISE(ABORT, 'fault'); END;",
                )
                .map_err(crate::store::internal)
            })
            .unwrap();
        let sock = dir.join("h.sock");
        let listener = UnixListener::bind(&sock).unwrap();
        let srv = tokio::spawn(async move {
            let t1 = r#"{"address":"p1","state":"live","status":{"state":"working"},"status_ms":10,"labels":{},"argv":[],"cwd":"/w"}"#;
            let mut s = accept_sub(&listener, 1, &format!("[{t1}]")).await;
            let ev1 = "{\"jsonrpc\":\"2.0\",\"method\":\"event\",\"params\":{\"seq\":2,\"terminal\":\"p1\",\"type\":\"status\",\"data\":{\"status\":{\"state\":\"idle\"},\"status_ms\":20}}}\n";
            let ev2 = "{\"jsonrpc\":\"2.0\",\"method\":\"event\",\"params\":{\"seq\":3,\"terminal\":\"p1\",\"type\":\"status\",\"data\":{\"status\":{\"state\":\"blocked\"},\"status_ms\":30}}}\n";
            s.write_all(ev1.as_bytes()).await.unwrap();
            s.write_all(ev2.as_bytes()).await.unwrap();
            std::future::pending::<()>().await;
        });
        let feed = HerdrFeed::new();
        let (events_tx, _) = tokio::sync::broadcast::channel(16);
        let deps = ReconcileDeps {
            store: Arc::clone(&store),
            events_tx: events_tx.clone(),
            connections: crate::connections::ConnectionRegistry::new(),
            feed: Arc::clone(&feed),
            machine: Arc::new(crate::machine::MachineRuntime::for_tests()),
        };
        let notifier = Arc::new(InboxNotifier::new(
            Arc::clone(&store),
            events_tx,
            crate::agents::towers::store::ClockConfig::default(),
            Arc::clone(&feed),
        ));
        let log = RequestLog::open(&dir, crate::log::LogConfig::default());
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = feed
            .spawn(Some(sock), shutdown_rx, log, Some((deps, notifier)))
            .unwrap();
        wait_until("feed survived error and applied ev2", || {
            feed.terminal_activity("p1") == (Some(SessionActivity::Blocked), Some(30))
        })
        .await;
        let _ = shutdown_tx.send(true);
        let _ = handle.await;
        srv.abort();
        let log_text: String = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with("requests.log"))
            .filter_map(|e| std::fs::read_to_string(e.path()).ok())
            .collect();
        assert!(
            log_text.contains("job_error job=herdr_activity"),
            "log was: {log_text}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
