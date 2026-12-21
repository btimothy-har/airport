use std::collections::BTreeMap;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::types::{
    CoreInfo, FinishReason, Foreground, HerdrError, RpcErrorKind, Snapshot, StreamEvent, Terminal,
    TerminalEnd, TerminalState,
};

pub(crate) const PROTOCOL_GENERATION: u32 = 1;

#[derive(Deserialize)]
struct RpcResponse {
    id: Option<u64>,
    result: Option<Value>,
    error: Option<RpcErrorObj>,
}

#[derive(Deserialize)]
struct RpcErrorObj {
    message: String,
    data: Option<RpcErrorData>,
}

#[derive(Deserialize)]
struct RpcErrorData {
    kind: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct WireHelloResult {
    pub generation: u32,
    pub core: CoreInfo,
}

#[derive(Deserialize)]
pub(crate) struct WireSubscribeResult {
    pub seq: u64,
    pub terminals: Vec<WireTerminal>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub(crate) struct WireTerminal {
    pub address: String,
    pub name: Option<String>,
    pub state: String,
    pub labels: BTreeMap<String, String>,
    pub parent: Option<String>,
    pub foreground: Option<Foreground>,
    pub pid: Option<u32>,
    pub argv: Vec<String>,
    pub cwd: String,
    pub keep: bool,
    pub reason: Option<String>,
    pub exit_code: Option<i32>,
    pub signal: Option<i32>,
    pub finished_ms: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WireEndData {
    reason: Option<String>,
    exit_code: Option<i32>,
    signal: Option<i32>,
    finished_ms: Option<u64>,
}

#[derive(Deserialize)]
struct WireLabelsData {
    labels: BTreeMap<String, String>,
}

#[derive(Deserialize)]
struct WireNotification {
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Deserialize)]
struct WireEventParams {
    seq: u64,
    terminal: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    data: Value,
}

pub(crate) enum ParsedNotification {
    Missed { seq: u64, terminals: Vec<Terminal> },
    Event { seq: u64, event: Box<StreamEvent> },
    Ignored,
}

fn proto_err(ctx: &str, err: impl std::fmt::Display) -> HerdrError {
    HerdrError::Protocol(format!("{ctx}: {err}"))
}

fn parse_data<T: DeserializeOwned>(kind: &str, data: Value) -> Result<T, HerdrError> {
    serde_json::from_value(data).map_err(|e| proto_err(kind, e))
}

pub(crate) fn encode_request(id: u64, method: &str, params: Value) -> Result<String, HerdrError> {
    let mut line = serde_json::to_string(&json!({
        "jsonrpc": "2.0", "id": id, "method": method, "params": params,
    }))
    .map_err(|e| proto_err(method, e))?;
    line.push('\n');
    Ok(line)
}

pub(crate) fn decode_response<T: DeserializeOwned>(
    line: &str,
    expected_id: u64,
) -> Result<T, HerdrError> {
    let resp: RpcResponse = serde_json::from_str(line).map_err(|e| proto_err("invalid JSON", e))?;
    if resp.id != Some(expected_id) {
        return Err(HerdrError::Protocol(format!(
            "unexpected JSON-RPC id: expected {expected_id}, got {:?}",
            resp.id
        )));
    }
    if let Some(err) = resp.error {
        return Err(HerdrError::Rpc {
            kind: RpcErrorKind::from_wire(err.data.and_then(|d| d.kind)),
            message: err.message,
        });
    }
    let result = resp
        .result
        .ok_or_else(|| HerdrError::Protocol("JSON-RPC reply missing result and error".into()))?;
    parse_data("result", result)
}

pub(crate) fn parse_notification(line: &str) -> Result<ParsedNotification, HerdrError> {
    let note: WireNotification =
        serde_json::from_str(line).map_err(|e| proto_err("notification JSON", e))?;
    match note.method.as_str() {
        "missed" => {
            let sub: WireSubscribeResult = parse_data("missed", note.params)?;
            let terminals = sub
                .terminals
                .into_iter()
                .map(Terminal::try_from)
                .collect::<Result<_, _>>()?;
            Ok(ParsedNotification::Missed {
                seq: sub.seq,
                terminals,
            })
        }
        "event" => {
            let p: WireEventParams = parse_data("event", note.params)?;
            let event = match p.kind.as_str() {
                "created" => {
                    StreamEvent::TerminalStarted(Terminal::try_from(parse_data::<WireTerminal>(
                        "created", p.data,
                    )?)?)
                }
                "finished" => StreamEvent::TerminalEnded {
                    terminal: p.terminal,
                    end: parse_data::<WireEndData>("finished", p.data)?.into(),
                },
                "lost" => StreamEvent::TerminalLost {
                    terminal: p.terminal,
                    end: parse_data::<WireEndData>("lost", p.data)?.into(),
                },
                "restarted" => {
                    StreamEvent::TerminalRestarted(Terminal::try_from(parse_data::<WireTerminal>(
                        "restarted",
                        p.data,
                    )?)?)
                }
                "foreground" => StreamEvent::ForegroundChanged {
                    terminal: p.terminal,
                    foreground: parse_data("foreground", p.data)?,
                },
                "labels" => StreamEvent::LabelsChanged {
                    terminal: p.terminal,
                    labels: parse_data::<WireLabelsData>("labels", p.data)?.labels,
                },
                _ => return Ok(ParsedNotification::Ignored),
            };
            Ok(ParsedNotification::Event {
                seq: p.seq,
                event: Box::new(event),
            })
        }
        _ => Ok(ParsedNotification::Ignored),
    }
}

impl From<WireEndData> for TerminalEnd {
    fn from(w: WireEndData) -> Self {
        Self {
            reason: w.reason.map(FinishReason::from_wire),
            exit_code: w.exit_code,
            signal: w.signal,
            finished_ms: w.finished_ms,
        }
    }
}

impl TryFrom<WireTerminal> for Terminal {
    type Error = HerdrError;

    fn try_from(w: WireTerminal) -> Result<Self, Self::Error> {
        let state = match w.state.as_str() {
            "live" => TerminalState::Live,
            "finished" => TerminalState::Finished,
            other => return Err(HerdrError::Protocol(format!("unknown state: {other:?}"))),
        };
        let has_end = state == TerminalState::Finished
            || w.reason.is_some()
            || w.exit_code.is_some()
            || w.signal.is_some()
            || w.finished_ms.is_some();
        let end = has_end.then(|| TerminalEnd {
            reason: w.reason.map(FinishReason::from_wire),
            exit_code: w.exit_code,
            signal: w.signal,
            finished_ms: w.finished_ms,
        });
        Ok(Self {
            address: w.address,
            name: w.name,
            state,
            labels: w.labels,
            parent: w.parent,
            foreground: w.foreground,
            pid: w.pid,
            argv: w.argv,
            cwd: w.cwd,
            keep: w.keep,
            end,
        })
    }
}

pub(crate) fn into_snapshot(
    core: CoreInfo,
    sub: WireSubscribeResult,
) -> Result<Snapshot, HerdrError> {
    let terminals = sub
        .terminals
        .into_iter()
        .map(Terminal::try_from)
        .collect::<Result<_, _>>()?;
    Ok(Snapshot {
        core,
        seq: sub.seq,
        terminals,
    })
}
