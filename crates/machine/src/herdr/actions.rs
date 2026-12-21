use std::collections::BTreeMap;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::client::{HerdrClient, validate_terminal};
use super::types::{HerdrError, Terminal};
use super::wire::WireTerminal;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunTerminal {
    pub argv: Vec<String>,
    pub cwd: Option<String>,
    pub name: Option<String>,
    pub labels: BTreeMap<String, String>,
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
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub signal: Option<i32>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub turn: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct ReadOutput {
    pub text: String,
    pub complete: bool,
    pub how: String,
    #[serde(default)]
    pub why: Option<String>,
}

impl HerdrClient {
    /// Starts a terminal via `terminal.run` without waiting for it to finish.
    pub async fn run_terminal(&self, req: &RunTerminal) -> Result<Terminal, HerdrError> {
        if req.argv.is_empty() || req.argv[0].trim().is_empty() {
            return Err(HerdrError::InvalidInput("argv must not be empty".into()));
        }
        if req.parent.is_some() && req.no_parent {
            return Err(HerdrError::InvalidInput(
                "parent conflicts with no_parent".into(),
            ));
        }
        if req.parent.as_deref().is_some_and(|p| p.trim().is_empty()) {
            return Err(HerdrError::InvalidInput("parent must not be empty".into()));
        }
        let mut p = Map::from_iter([("argv".into(), json!(req.argv))]);
        for (k, v) in [
            ("cwd", &req.cwd),
            ("name", &req.name),
            ("parent", &req.parent),
        ] {
            if let Some(val) = v {
                p.insert(k.into(), json!(val));
            }
        }
        if !req.labels.is_empty() {
            p.insert("labels".into(), json!(req.labels));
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
        let deadline = timeout.saturating_add(self.request_timeout());
        let params = json!({ "terminal": terminal, "timeout": timeout.as_secs_f64() });
        self.call_with_timeout("terminal.wait", params, deadline)
            .await
    }

    /// Reads text from `terminal` via `terminal.read` (`lines: 0` = screen only; finished = history).
    pub async fn read_terminal(
        &self,
        terminal: &str,
        lines: usize,
    ) -> Result<ReadOutput, HerdrError> {
        validate_terminal(terminal)?;
        let params = json!({ "terminal": terminal, "lines": lines });
        self.call("terminal.read", params).await
    }
}
