use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use airport_machine::{
    HerdrClient, HerdrEndpoint, StreamEvent, Terminal, TerminalState, TerminalTable,
};
use tokio::sync::watch;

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
        reconcile: Option<ReconcileDeps>,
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
                let action = match &ev {
                    StreamEvent::Connected(_)
                    | StreamEvent::Reconnected(_)
                    | StreamEvent::Missed(_) => Some(ReconcileAction::Snapshot),
                    StreamEvent::TerminalEnded { terminal, .. }
                    | StreamEvent::TerminalLost { terminal, .. } => {
                        Some(ReconcileAction::TerminalEnded(terminal.clone()))
                    }
                    _ => None,
                };
                feed.table
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .apply(ev);
                if let Some(detail) = note {
                    log.log_lifecycle("herdr_feed", Some(&detail));
                }
                if let (Some(deps), Some(action)) = (&reconcile, action) {
                    let deps = deps.clone();
                    let res = tokio::task::spawn_blocking(move || match action {
                        ReconcileAction::Snapshot => reconcile_snapshot(&deps),
                        ReconcileAction::TerminalEnded(terminal) => {
                            reconcile_terminal_ended(&deps, &terminal)
                        }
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
            }
        }))
    }
}

enum ReconcileAction {
    Snapshot,
    TerminalEnded(String),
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
}
