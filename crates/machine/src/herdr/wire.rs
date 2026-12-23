use std::collections::BTreeMap;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};

use super::types::{
    CoreInfo, FinishReason, Foreground, HerdrError, RpcErrorKind, Snapshot, StatusState,
    StreamEvent, Terminal, TerminalEnd, TerminalState, TerminalStatus,
};

pub(crate) const PROTOCOL_GENERATION: u32 = 1;

fn null_default<'de, D, T>(d: D) -> Result<T, D::Error>
where
    D: Deserializer<'de>,
    T: Default + Deserialize<'de>,
{
    Option::<T>::deserialize(d).map(Option::unwrap_or_default)
}

fn present_status<'de, D>(d: D) -> Result<Option<Option<WireStatus>>, D::Error>
where
    D: Deserializer<'de>,
{
    Option::<WireStatus>::deserialize(d).map(Some)
}

#[derive(Deserialize)]
struct RpcResponse {
    id: Option<u64>,
    result: Option<Value>,
    error: Option<RpcErrorObj>,
}

#[derive(Deserialize)]
struct RpcErrorObj {
    message: String,
    data: Option<Value>,
}

#[derive(Deserialize)]
pub(crate) struct WireHelloResult {
    pub generation: u32,
    pub core: CoreInfo,
}

#[derive(Deserialize)]
pub(crate) struct WireSubscribeResult {
    pub seq: u64,
    #[serde(default, deserialize_with = "null_default")]
    pub terminals: Vec<Value>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub(crate) struct WireForeground {
    pub pid: Option<i32>,
    #[serde(deserialize_with = "null_default")]
    pub name: String,
    #[serde(deserialize_with = "null_default")]
    pub argv: Vec<String>,
    #[serde(deserialize_with = "null_default")]
    pub cwd: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub(crate) struct WireStatus {
    app: Option<String>,
    #[serde(deserialize_with = "null_default")]
    state: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct WireStatusEventData {
    status: Option<WireStatus>,
    status_ms: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub(crate) struct WireTerminal {
    #[serde(deserialize_with = "null_default")]
    pub address: String,
    pub name: Option<String>,
    #[serde(deserialize_with = "null_default")]
    pub state: String,
    #[serde(deserialize_with = "null_default")]
    pub labels: BTreeMap<String, String>,
    pub parent: Option<String>,
    pub foreground: Option<WireForeground>,
    #[serde(default, deserialize_with = "present_status")]
    pub status: Option<Option<WireStatus>>,
    pub status_ms: Option<u64>,
    pub pid: Option<u32>,
    #[serde(deserialize_with = "null_default")]
    pub argv: Vec<String>,
    #[serde(deserialize_with = "null_default")]
    pub cwd: String,
    #[serde(deserialize_with = "null_default")]
    pub keep: bool,
    #[serde(flatten)]
    pub end: WireEndData,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub(crate) struct WireEndData {
    reason: Option<String>,
    exit_code: Option<i32>,
    signal: Option<i32>,
    finished_ms: Option<u64>,
}

impl WireEndData {
    fn is_any_set(&self) -> bool {
        self.reason.is_some()
            || self.exit_code.is_some()
            || self.signal.is_some()
            || self.finished_ms.is_some()
    }
}

#[derive(Deserialize)]
struct WireLabelsData {
    labels: BTreeMap<String, String>,
}

#[derive(Deserialize)]
pub(crate) struct WireRemoveResult {
    pub(crate) removed: String,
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
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    terminal: Option<String>,
    #[serde(default)]
    data: Value,
}

pub(crate) enum ParsedNotification {
    Missed(WireSubscribeResult),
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
        let kind = err
            .data
            .as_ref()
            .and_then(|d| d.get("kind"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        return Err(HerdrError::Rpc {
            kind: RpcErrorKind::from_wire(kind),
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
        "missed" => Ok(ParsedNotification::Missed(parse_data(
            "missed",
            note.params,
        )?)),
        "event" => {
            let p: WireEventParams = parse_data("event", note.params)?;
            let req_term = |kind: &str| {
                p.terminal
                    .ok_or_else(|| HerdrError::Protocol(format!("{kind} event missing terminal")))
            };
            let event = match p.kind.as_str() {
                "created" => StreamEvent::TerminalStarted(
                    parse_data::<WireTerminal>("created", p.data)?.into(),
                ),
                "finished" => StreamEvent::TerminalEnded {
                    terminal: req_term("finished")?,
                    end: parse_data::<WireEndData>("finished", p.data)?.into(),
                },
                "lost" => StreamEvent::TerminalLost {
                    terminal: req_term("lost")?,
                    end: parse_data::<WireEndData>("lost", p.data)?.into(),
                },
                "removed" => StreamEvent::TerminalRemoved {
                    terminal: req_term("removed")?,
                },
                "restarted" => StreamEvent::TerminalRestarted(
                    parse_data::<WireTerminal>("restarted", p.data)?.into(),
                ),
                "foreground" => {
                    let Ok(fg) = serde_json::from_value::<WireForeground>(p.data) else {
                        return Ok(ParsedNotification::Ignored);
                    };
                    StreamEvent::ForegroundChanged {
                        terminal: req_term("foreground")?,
                        foreground: fg.into(),
                    }
                }
                "status" => {
                    let Ok(d) = serde_json::from_value::<WireStatusEventData>(p.data) else {
                        return Ok(ParsedNotification::Ignored);
                    };
                    StreamEvent::StatusChanged {
                        terminal: req_term("status")?,
                        status: d.status.map(Into::into),
                        status_ms: d.status_ms,
                    }
                }
                "labels" => StreamEvent::LabelsChanged {
                    terminal: req_term("labels")?,
                    labels: parse_data::<WireLabelsData>("labels", p.data)?.labels,
                },
                // Unknown event types (such as `doc`) may carry no `terminal` field; skip them cleanly.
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

impl From<WireForeground> for Foreground {
    fn from(w: WireForeground) -> Self {
        Self {
            pid: w.pid,
            name: w.name,
            argv: w.argv,
            cwd: w.cwd,
        }
    }
}

impl From<WireStatus> for TerminalStatus {
    fn from(w: WireStatus) -> Self {
        Self {
            app: w.app,
            state: StatusState::from_wire(w.state),
        }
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

impl From<WireTerminal> for Terminal {
    fn from(w: WireTerminal) -> Self {
        let state = TerminalState::from_wire(w.state);
        let end = (state == TerminalState::Finished || w.end.is_any_set()).then(|| w.end.into());
        Self {
            address: w.address,
            name: w.name,
            state,
            labels: w.labels,
            parent: w.parent,
            foreground: w.foreground.map(Into::into),
            status_present: w.status.is_some(),
            status: w.status.flatten().map(Into::into),
            status_ms: w.status_ms,
            pid: w.pid,
            argv: w.argv,
            cwd: w.cwd,
            keep: w.keep,
            end,
        }
    }
}

pub(crate) fn into_snapshot(core: CoreInfo, sub: WireSubscribeResult) -> Snapshot {
    // Decode each terminal independently so one odd entry never blinds the whole picture.
    let terminals = sub
        .terminals
        .into_iter()
        .filter_map(|v| {
            serde_json::from_value::<WireTerminal>(v)
                .ok()
                .map(Into::into)
        })
        .collect();
    Snapshot {
        core,
        seq: sub.seq,
        terminals,
    }
}
