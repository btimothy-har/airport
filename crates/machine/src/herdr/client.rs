use std::collections::BTreeMap;
use std::io;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::sync::mpsc;

use super::types::{
    CoreInfo, HerdrEndpoint, HerdrError, ReconnectPolicy, Snapshot, StreamEvent, Terminal, Timeouts,
};
use super::wire::{
    PROTOCOL_GENERATION, ParsedNotification, WireHelloResult, WireSubscribeResult, WireTerminal,
    decode_response, encode_request, into_snapshot, parse_notification,
};

// Bounded so a slow consumer stops reading the socket and Herdr core's `missed` snapshot recovers it.
const STREAM_CHANNEL_CAPACITY: usize = 256;

#[derive(Debug, Clone)]
pub struct HerdrClient {
    endpoint: HerdrEndpoint,
    reconnect: ReconnectPolicy,
    timeouts: Timeouts,
}

impl HerdrClient {
    pub fn new(endpoint: HerdrEndpoint) -> Self {
        Self {
            endpoint,
            reconnect: ReconnectPolicy::default(),
            timeouts: Timeouts::default(),
        }
    }

    pub fn with_reconnect_policy(mut self, policy: ReconnectPolicy) -> Self {
        self.reconnect = policy;
        self
    }

    pub fn with_timeouts(mut self, timeouts: Timeouts) -> Self {
        self.timeouts = timeouts;
        self
    }

    /// Starts one long-lived background connection to Herdr core's event feed with bounded-backoff
    /// reconnect. Connect, I/O, timeout, and protocol errors trigger reconnects rather than ending
    /// the stream; dropping the returned [`EventStream`] stops the background task.
    pub fn subscribe(&self) -> EventStream {
        let (tx, rx) = mpsc::channel(STREAM_CHANNEL_CAPACITY);
        let (endpoint, policy, timeouts) =
            (self.endpoint.clone(), self.reconnect.clone(), self.timeouts);
        tokio::spawn(run_stream_loop(endpoint, policy, timeouts, tx));
        EventStream { rx }
    }

    pub async fn get_terminal(&self, terminal: &str) -> Result<Terminal, HerdrError> {
        validate_terminal(terminal)?;
        let raw: WireTerminal = self
            .call("terminal.get", json!({ "terminal": terminal }))
            .await?;
        Ok(Terminal::from(raw))
    }

    /// Reads the current label map of `terminal` via `terminal.get`.
    pub async fn read_labels(
        &self,
        terminal: &str,
    ) -> Result<BTreeMap<String, String>, HerdrError> {
        validate_terminal(terminal)?;
        let raw: WireTerminal = self
            .call("terminal.get", json!({ "terminal": terminal }))
            .await?;
        Ok(Terminal::from(raw).labels)
    }

    /// Updates labels on `terminal` via `terminal.label` (an empty value `""` removes that key)
    /// and returns the server's resulting full label map.
    pub async fn set_labels<K, V, I>(
        &self,
        terminal: &str,
        labels: I,
    ) -> Result<BTreeMap<String, String>, HerdrError>
    where
        I: IntoIterator<Item = (K, V)>,
        K: Into<String>,
        V: Into<String>,
    {
        validate_terminal(terminal)?;
        let map: BTreeMap<String, String> = labels
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect();
        let raw: WireTerminal = self
            .call(
                "terminal.label",
                json!({ "terminal": terminal, "labels": map }),
            )
            .await?;
        Ok(Terminal::from(raw).labels)
    }

    pub(crate) async fn call<T: DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
    ) -> Result<T, HerdrError> {
        self.call_with_headroom(method, params, Duration::ZERO)
            .await
    }

    pub(crate) async fn call_with_headroom<T: DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
        extra: Duration,
    ) -> Result<T, HerdrError> {
        let deadline = extra.saturating_add(self.timeouts.effective_request());
        tokio::time::timeout(deadline, async {
            let (mut r, mut w, _) = connect_and_hello(&self.endpoint).await?;
            rpc_call(&mut r, &mut w, 2, method, params).await
        })
        .await
        .map_err(|_| {
            HerdrError::Io(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("Herdr core {method} timed out"),
            ))
        })?
    }
}

pub struct EventStream {
    rx: mpsc::Receiver<StreamEvent>,
}

impl EventStream {
    /// Yields the next [`StreamEvent`], reconnecting automatically across disconnects.
    pub async fn next(&mut self) -> Option<StreamEvent> {
        self.rx.recv().await
    }
}

pub(crate) fn validate_terminal(terminal: &str) -> Result<(), HerdrError> {
    if terminal.trim().is_empty() {
        return Err(HerdrError::InvalidInput(
            "terminal must not be empty".into(),
        ));
    }
    Ok(())
}

// Connect directly to the Unix socket; `hc connect` would auto-start herdr-core when stopped.
async fn connect_and_hello(
    endpoint: &HerdrEndpoint,
) -> Result<(BufReader<OwnedReadHalf>, OwnedWriteHalf, CoreInfo), HerdrError> {
    let path = endpoint.socket_path();
    let stream = UnixStream::connect(path)
        .await
        .map_err(|source| HerdrError::Connect {
            path: path.to_path_buf(),
            source,
        })?;
    let (r, mut w) = stream.into_split();
    let mut r = BufReader::new(r);
    let hello: WireHelloResult = rpc_call(
        &mut r,
        &mut w,
        1,
        "hello",
        json!({ "generation": PROTOCOL_GENERATION }),
    )
    .await?;
    if hello.generation != PROTOCOL_GENERATION {
        return Err(HerdrError::Protocol(format!(
            "unsupported protocol generation: {}",
            hello.generation
        )));
    }
    Ok((r, w, hello.core))
}

async fn rpc_call<T: DeserializeOwned>(
    reader: &mut BufReader<OwnedReadHalf>,
    writer: &mut OwnedWriteHalf,
    id: u64,
    method: &str,
    params: Value,
) -> Result<T, HerdrError> {
    let req = encode_request(id, method, params)?;
    writer
        .write_all(req.as_bytes())
        .await
        .map_err(HerdrError::Io)?;
    let mut line = String::new();
    if reader.read_line(&mut line).await.map_err(HerdrError::Io)? == 0 {
        return Err(HerdrError::Io(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "Herdr core closed connection before reply",
        )));
    }
    decode_response(&line, id)
}

async fn run_stream_loop(
    endpoint: HerdrEndpoint,
    policy: ReconnectPolicy,
    timeouts: Timeouts,
    tx: mpsc::Sender<StreamEvent>,
) {
    let mut ever_connected = false;
    let mut delay = policy.initial();

    loop {
        let attempt = tokio::select! {
            biased;
            _ = tx.closed() => return,
            res = connect_and_subscribe(&endpoint, timeouts) => res,
        };

        if let Ok((mut reader, _writer, snapshot)) = attempt {
            let core = snapshot.core.clone();
            let seq = snapshot.seq;
            let first = if ever_connected {
                StreamEvent::Reconnected(snapshot)
            } else {
                StreamEvent::Connected(snapshot)
            };
            if tx.send(first).await.is_err() {
                return;
            }
            ever_connected = true;
            delay = policy.initial();
            if !stream_notifications(&mut reader, &core, seq, timeouts.effective_feed_idle(), &tx)
                .await
            {
                return;
            }
            if tx.send(StreamEvent::Disconnected).await.is_err() {
                return;
            }
        }

        tokio::select! {
            biased;
            _ = tx.closed() => return,
            _ = tokio::time::sleep(delay) => {}
        }
        delay = policy.next(delay);
    }
}

async fn connect_and_subscribe(
    endpoint: &HerdrEndpoint,
    timeouts: Timeouts,
) -> Result<(BufReader<OwnedReadHalf>, OwnedWriteHalf, Snapshot), HerdrError> {
    tokio::time::timeout(timeouts.effective_request(), async {
        let (mut r, mut w, core) = connect_and_hello(endpoint).await?;
        let sub: WireSubscribeResult =
            rpc_call(&mut r, &mut w, 2, "events.subscribe", json!({})).await?;
        Ok((r, w, into_snapshot(core, sub)))
    })
    .await
    .map_err(|_| {
        HerdrError::Io(io::Error::new(
            io::ErrorKind::TimedOut,
            "Herdr core subscribe timed out",
        ))
    })?
}

async fn stream_notifications(
    reader: &mut BufReader<OwnedReadHalf>,
    core: &CoreInfo,
    mut last_seq: u64,
    feed_idle: std::time::Duration,
    tx: &mpsc::Sender<StreamEvent>,
) -> bool {
    let mut line = String::new();
    loop {
        line.clear();
        let read = tokio::select! {
            biased;
            _ = tx.closed() => return false,
            res = tokio::time::timeout(feed_idle, reader.read_line(&mut line)) => res,
        };
        match read {
            Ok(Ok(0)) | Ok(Err(_)) | Err(_) => return true,
            Ok(Ok(_)) => {}
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            continue;
        }
        match parse_notification(trimmed) {
            Ok(ParsedNotification::Ignored) => {}
            Ok(ParsedNotification::Missed(sub)) => {
                let snap = into_snapshot(core.clone(), sub);
                last_seq = snap.seq;
                if tx.send(StreamEvent::Missed(snap)).await.is_err() {
                    return false;
                }
            }
            Ok(ParsedNotification::Event { seq, event }) if seq > last_seq => {
                last_seq = seq;
                if tx.send(*event).await.is_err() {
                    return false;
                }
            }
            Ok(ParsedNotification::Event { .. }) => {}
            Err(_) => return true,
        }
    }
}
