use std::collections::BTreeMap;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::client::{HerdrClient, validate_terminal};
use super::types::{HerdrError, RpcErrorKind, Terminal};
use super::wire::{WireRemoveResult, WireTerminal};

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunTerminal {
    pub argv: Vec<String>,
    pub cwd: Option<String>,
    pub name: Option<String>,
    pub labels: BTreeMap<String, String>,
    pub env: BTreeMap<String, String>,
    pub parent: Option<String>,
    pub no_parent: bool,
    pub outlive_parent: bool,
    pub no_notify: bool,
    pub rm: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(from = "String")]
pub enum WaitReason {
    Exit,
    Status,
    Output,
    Timeout,
    NotStarted,
    Other(String),
}

impl From<String> for WaitReason {
    fn from(raw: String) -> Self {
        match raw.as_str() {
            "exit" => Self::Exit,
            "status" => Self::Status,
            "output" => Self::Output,
            "timeout" => Self::Timeout,
            "not_started" => Self::NotStarted,
            _ => Self::Other(raw),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct WaitOutcome {
    pub terminal: String,
    pub ended: bool,
    pub reason: WaitReason,
    pub exit_code: Option<i32>,
    pub signal: Option<i32>,
    pub status: Option<String>,
    pub turn: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct SendOutcome {
    pub turn: u64,
    pub status: Option<String>,
    /// Whether Herdr core saw the program go `working`; unreliable for deciding delivery (see `docs/refs/observed/herdr.md`).
    pub started: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ReadOutcome {
    pub text: String,
    pub complete: bool,
    pub how: String,
    pub why: Option<String>,
}
impl HerdrClient {
    /// Starts a terminal via `terminal.run` without waiting for it to finish.
    pub async fn run_terminal(&self, req: &RunTerminal) -> Result<Terminal, HerdrError> {
        if req.argv.is_empty() || req.argv[0].trim().is_empty() {
            return Err(HerdrError::InvalidInput(
                "argv must start with a non-empty program".into(),
            ));
        }
        if req.parent.is_some() && req.no_parent {
            return Err(HerdrError::InvalidInput(
                "parent and no_parent conflict".into(),
            ));
        }
        if req.parent.as_deref().is_some_and(|p| p.trim().is_empty()) {
            return Err(HerdrError::InvalidInput("parent must not be empty".into()));
        }
        let mut p = Map::from_iter([("argv".into(), json!(req.argv))]);
        let opts = [
            ("cwd", &req.cwd),
            ("name", &req.name),
            ("parent", &req.parent),
        ];
        for (k, v) in opts {
            if let Some(val) = v {
                p.insert(k.into(), json!(val));
            }
        }
        if !req.labels.is_empty() {
            p.insert("labels".into(), json!(req.labels));
        }
        if !req.env.is_empty() {
            p.insert("env".into(), json!(req.env));
        }
        for (k, on) in [
            ("no_parent", req.no_parent),
            ("outlive_parent", req.outlive_parent),
            ("no_notify", req.no_notify),
            ("rm", req.rm),
        ] {
            if on {
                p.insert(k.into(), json!(true));
            }
        }
        let raw: WireTerminal = self.call("terminal.run", Value::Object(p)).await?;
        Ok(Terminal::from(raw))
    }

    /// Waits on `terminal` via `terminal.wait`, bounding the socket by `timeout` + request timeout.
    pub async fn wait_terminal(
        &self,
        terminal: &str,
        timeout: Duration,
    ) -> Result<WaitOutcome, HerdrError> {
        validate_terminal(terminal)?;
        let params = json!({ "terminal": terminal, "timeout": timeout.as_secs_f64() });
        self.call_with_headroom("terminal.wait", params, timeout)
            .await
    }

    /// Pastes `text` into `terminal` and presses Enter via `terminal.send`. Whether the program
    /// submits the paste depends on the program; a `TimedOut` error does not guarantee the text
    /// was not typed, so callers must not retry blindly (see `docs/refs/observed/herdr.md`).
    pub async fn send_text(&self, terminal: &str, text: &str) -> Result<SendOutcome, HerdrError> {
        validate_terminal(terminal)?;
        let params = json!({ "terminal": terminal, "text": text });
        self.call("terminal.send", params).await
    }

    /// Reads `terminal` via `terminal.read`. Pass `lines: 0` on live terminals to avoid sending
    /// mouse-wheel scroll input (see `docs/refs/traps.md`); finished terminals return their full
    /// retained history regardless of `lines`.
    pub async fn read_terminal(
        &self,
        terminal: &str,
        lines: u32,
    ) -> Result<ReadOutcome, HerdrError> {
        validate_terminal(terminal)?;
        let params = json!({ "terminal": terminal, "lines": lines });
        self.call("terminal.read", params).await
    }

    /// Kills `terminal` via `terminal.kill` and returns its updated [`Terminal`].
    pub async fn kill_terminal(&self, terminal: &str) -> Result<Terminal, HerdrError> {
        validate_terminal(terminal)?;
        let raw: WireTerminal = self
            .call("terminal.kill", json!({ "terminal": terminal }))
            .await?;
        Ok(Terminal::from(raw))
    }

    /// Removes a finished `terminal` via `terminal.rm` and returns the removed address.
    pub async fn remove_terminal(&self, terminal: &str) -> Result<String, HerdrError> {
        validate_terminal(terminal)?;
        let raw: WireRemoveResult = self
            .call("terminal.rm", json!({ "terminal": terminal }))
            .await?;
        Ok(raw.removed)
    }

    /// Ends `terminal` by running `kill`, `wait(wait_timeout)`, and `rm` in order. Every step runs
    /// regardless of earlier failures; `RpcErrorKind::NotFound` is ignored and the first other
    /// error is returned.
    pub async fn end_terminal(
        &self,
        terminal: &str,
        wait_timeout: Duration,
    ) -> Result<(), HerdrError> {
        let steps = [
            self.kill_terminal(terminal).await.map(drop),
            self.wait_terminal(terminal, wait_timeout).await.map(drop),
            self.remove_terminal(terminal).await.map(drop),
        ];
        for res in steps {
            if let Err(err) = res
                && !matches!(
                    err,
                    HerdrError::Rpc {
                        kind: RpcErrorKind::NotFound,
                        ..
                    }
                )
            {
                return Err(err);
            }
        }
        Ok(())
    }
}
