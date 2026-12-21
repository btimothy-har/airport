use std::collections::BTreeMap;
use std::io;

use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::net::unix::{OwnedReadHalf, OwnedWriteHalf};
use tokio::sync::mpsc;

use super::types::{
    CoreInfo, HerdrEndpoint, HerdrError, ReconnectPolicy, Snapshot, StreamEvent, Terminal,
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
}

impl HerdrClient {
    pub fn new(endpoint: HerdrEndpoint) -> Self {
        Self {
            endpoint,
            reconnect: ReconnectPolicy::default(),
        }
    }

    pub fn with_reconnect_policy(mut self, policy: ReconnectPolicy) -> Self {
        self.reconnect = policy;
        self
    }

    /// Starts one long-lived background connection to Herdr core's event feed with bounded-backoff
    /// reconnect. Connect, I/O, and protocol errors trigger reconnects rather than ending the stream;
    /// dropping the returned [`EventStream`] stops the background task.
    pub fn subscribe(&self) -> EventStream {
        let (tx, rx) = mpsc::channel(STREAM_CHANNEL_CAPACITY);
        let (endpoint, policy) = (self.endpoint.clone(), self.reconnect.clone());
        tokio::spawn(run_stream_loop(endpoint, policy, tx));
        EventStream { rx }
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
        Ok(Terminal::try_from(raw)?.labels)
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
        Ok(Terminal::try_from(raw)?.labels)
    }

    async fn call<T: DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
    ) -> Result<T, HerdrError> {
        let (mut r, mut w, _) = connect_and_hello(&self.endpoint).await?;
        rpc_call(&mut r, &mut w, 2, method, params).await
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

fn validate_terminal(terminal: &str) -> Result<(), HerdrError> {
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
    tx: mpsc::Sender<StreamEvent>,
) {
    let mut ever_connected = false;
    let mut delay = policy.initial();

    loop {
        let attempt = tokio::select! {
            biased;
            _ = tx.closed() => return,
            res = connect_and_subscribe(&endpoint) => res,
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
            if !stream_notifications(&mut reader, &core, seq, &tx).await {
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
) -> Result<(BufReader<OwnedReadHalf>, OwnedWriteHalf, Snapshot), HerdrError> {
    let (mut r, mut w, core) = connect_and_hello(endpoint).await?;
    let sub: WireSubscribeResult =
        rpc_call(&mut r, &mut w, 2, "events.subscribe", json!({})).await?;
    Ok((r, w, into_snapshot(core, sub)?))
}

async fn stream_notifications(
    reader: &mut BufReader<OwnedReadHalf>,
    core: &CoreInfo,
    mut last_seq: u64,
    tx: &mpsc::Sender<StreamEvent>,
) -> bool {
    let mut line = String::new();
    loop {
        line.clear();
        let read = tokio::select! {
            biased;
            _ = tx.closed() => return false,
            res = reader.read_line(&mut line) => res,
        };
        match read {
            Ok(0) | Err(_) => return true,
            Ok(_) => {}
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            continue;
        }
        match parse_notification(trimmed) {
            Ok(ParsedNotification::Ignored) => {}
            Ok(ParsedNotification::Missed(sub)) => match into_snapshot(core.clone(), sub) {
                Ok(snap) => {
                    last_seq = snap.seq;
                    if tx.send(StreamEvent::Missed(snap)).await.is_err() {
                        return false;
                    }
                }
                Err(_) => return true,
            },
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
