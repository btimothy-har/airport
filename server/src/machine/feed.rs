use std::path::PathBuf;
use std::sync::{Arc, RwLock};

use airport_machine::{HerdrClient, HerdrEndpoint, StreamEvent, TerminalTable};
use tokio::sync::watch;

use crate::log::RequestLog;

/// Explicit Unix socket path for Herdr core's live feed. Unset or blank means no feed.
pub const HERDR_SOCKET_ENV: &str = "AIRPORT_HERDR_SOCKET";

/// Server-owned in-memory view of Herdr core's live terminal feed.
#[derive(Default)]
pub struct HerdrFeed {
    table: RwLock<TerminalTable>,
}

impl HerdrFeed {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    pub fn is_connected(&self) -> bool {
        self.table
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .is_connected()
    }

    pub fn read_table<R>(&self, f: impl FnOnce(&TerminalTable) -> R) -> R {
        let guard = self.table.read().unwrap_or_else(|e| e.into_inner());
        f(&guard)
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
    ) -> Option<tokio::task::JoinHandle<()>> {
        let Some(path) = socket else {
            log.log_lifecycle("herdr_feed", Some("disabled: AIRPORT_HERDR_SOCKET not set"));
            return None;
        };
        log.log_lifecycle(
            "herdr_feed",
            Some(&format!("attaching socket={}", path.display())),
        );
        let feed = Arc::clone(self);
        let client = HerdrClient::new(HerdrEndpoint::from_socket(path));
        Some(tokio::spawn(async move {
            let mut stream = client.subscribe();
            loop {
                let next = tokio::select! {
                    biased;
                    _ = shutdown_rx.changed() => {
                        if *shutdown_rx.borrow() {
                            return;
                        }
                        continue;
                    }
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
                feed.table
                    .write()
                    .unwrap_or_else(|e| e.into_inner())
                    .apply(ev);
                if let Some(detail) = note {
                    log.log_lifecycle("herdr_feed", Some(&detail));
                }
            }
        }))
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

    async fn accept_sub(listener: &UnixListener, seq: u64, terminals_json: &str) {
        let (sock, _) = listener.accept().await.unwrap();
        let (r, mut w) = sock.into_split();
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
        // Hold until peer closes or task is dropped.
        let mut sink = String::new();
        let _ = r.read_line(&mut sink).await;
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
    async fn spawn_without_socket_runs_no_task_and_stays_disconnected() {
        let feed = HerdrFeed::new();
        let (_tx, rx) = watch::channel(false);
        assert!(feed.spawn(None, rx, RequestLog::noop()).is_none());
        assert!(!feed.is_connected());
        assert_eq!(feed.read_table(|t| t.len()), 0);
    }

    #[tokio::test]
    async fn spawn_attaches_populates_table_and_shuts_down_cleanly() {
        let dir = std::env::temp_dir().join(format!("as-hf-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let sock = dir.join("h.sock");
        let listener = UnixListener::bind(&sock).unwrap();

        let srv = tokio::spawn(async move {
            let term = r#"{"address":"t1","state":"live","labels":{"airport.tower":"tw_1"},"argv":[],"cwd":"/w"}"#;
            accept_sub(&listener, 1, &format!("[{term}]")).await;
        });

        let feed = HerdrFeed::new();
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let handle = feed
            .spawn(Some(sock), shutdown_rx, RequestLog::noop())
            .expect("feed task spawned");

        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(2);
        while !feed.is_connected() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "feed never connected"
            );
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(feed.read_table(|t| t.len()), 1);
        assert!(feed.read_table(|t| t.get("t1").is_some()));

        let _ = shutdown_tx.send(true);
        tokio::time::timeout(std::time::Duration::from_secs(2), handle)
            .await
            .expect("feed task did not exit on shutdown")
            .unwrap();
        srv.abort();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
