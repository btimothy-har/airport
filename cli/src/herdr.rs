//! Shared runner for Herdr's two CLI tools (`hc` and `herdr-app`), matching `core/host/run.ts`.

use crate::{AirportError, Env};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use std::collections::HashMap;
use std::io;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CmdOutput {
    pub code: i32,
    pub stdout: String,
    pub stderr: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HerdrError {
    pub message: String,
    pub kind: Option<String>,
}

impl From<HerdrError> for AirportError {
    fn from(err: HerdrError) -> Self {
        AirportError::new(err.message)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalInfo {
    pub state: String,
    pub status: Option<String>,
}

pub trait Runner {
    fn run(&self, cmd: &[&str]) -> CmdOutput;
}

#[derive(Debug, Default, Clone, Copy)]
pub struct ProcessRunner;

fn empty_out(code: i32, stderr: String) -> CmdOutput {
    CmdOutput {
        code,
        stdout: String::new(),
        stderr,
    }
}

impl Runner for ProcessRunner {
    fn run(&self, cmd: &[&str]) -> CmdOutput {
        let Some((prog, args)) = cmd.split_first() else {
            return empty_out(127, String::new());
        };
        let mut child = match Command::new(prog)
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
        {
            Ok(c) => c,
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                return empty_out(127, format!("{prog}: command not found"));
            }
            Err(e) => return empty_out(1, e.to_string()),
        };
        let deadline = Instant::now() + DEFAULT_TIMEOUT;
        let mut timed_out = false;
        while matches!(child.try_wait(), Ok(None)) {
            if Instant::now() >= deadline {
                let _ = child.kill();
                timed_out = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        match child.wait_with_output() {
            Ok(o) => CmdOutput {
                code: if timed_out {
                    124
                } else {
                    o.status.code().unwrap_or(1)
                },
                stdout: String::from_utf8_lossy(&o.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&o.stderr).into_owned(),
            },
            Err(e) => empty_out(if timed_out { 124 } else { 1 }, e.to_string()),
        }
    }
}

fn run_json(
    runner: &dyn Runner,
    prog: &str,
    args: &[&str],
) -> (i32, Option<serde_json::Value>, String) {
    let mut cmd = Vec::with_capacity(args.len() + 1);
    cmd.push(prog);
    cmd.extend_from_slice(args);
    let out = runner.run(&cmd);
    let text = if !out.stdout.trim().is_empty() {
        out.stdout.trim()
    } else {
        out.stderr.trim()
    };
    (out.code, serde_json::from_str(text).ok(), text.to_string())
}

pub fn hc_json<T: DeserializeOwned>(runner: &dyn Runner, args: &[&str]) -> Result<T, HerdrError> {
    let (code, body, text) = run_json(runner, "hc", args);
    let sub = args.first().copied().unwrap_or("");
    let err = body
        .as_ref()
        .and_then(|v| v.get("error"))
        .filter(|e| !e.is_null());
    if code != 0 || err.is_some() || body.is_none() {
        let kind = err
            .and_then(|e| e.get("kind"))
            .and_then(serde_json::Value::as_str)
            .map(String::from);
        let msg = err
            .and_then(|e| e.get("message"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or(&text);
        return Err(HerdrError {
            message: format!("hc {sub} failed: {msg}"),
            kind,
        });
    }
    serde_json::from_value(body.unwrap()).map_err(|e| HerdrError {
        message: format!("hc {sub} failed: {e}"),
        kind: None,
    })
}

pub fn app_json<T: DeserializeOwned>(runner: &dyn Runner, args: &[&str]) -> Result<T, HerdrError> {
    let (code, body, text) = run_json(runner, "herdr-app", args);
    let name = if args.first() == Some(&"do") {
        args.get(1).copied().unwrap_or("do")
    } else {
        args.first().copied().unwrap_or("")
    };
    let err = body
        .as_ref()
        .and_then(|v| v.get("error"))
        .and_then(serde_json::Value::as_str);
    if code != 0 || err.is_some() || body.is_none() {
        return Err(HerdrError {
            message: format!("herdr-app {name} failed: {}", err.unwrap_or(&text)),
            kind: err.map(String::from),
        });
    }
    serde_json::from_value(body.unwrap()).map_err(|e| HerdrError {
        message: format!("herdr-app {name} failed: {e}"),
        kind: None,
    })
}

#[derive(Deserialize)]
struct LsTerminals {
    terminals: Vec<LsTerminal>,
}

#[derive(Deserialize)]
struct LsTerminal {
    address: String,
    state: String,
    #[serde(default)]
    status: Option<String>,
}

pub fn live_terminals(runner: &dyn Runner) -> Result<HashMap<String, TerminalInfo>, AirportError> {
    let listed: LsTerminals = hc_json(runner, &["ls", "--all", "--json"])?;
    Ok(listed
        .terminals
        .into_iter()
        .map(|t| {
            (
                t.address,
                TerminalInfo {
                    state: t.state,
                    status: t.status,
                },
            )
        })
        .collect())
}

#[derive(Deserialize)]
struct GetTerminal {
    #[serde(default)]
    labels: Option<HashMap<String, String>>,
}

/// Resolves the Herdr workspace id: flights read `AIRPORT_SPACE` without calling `hc`;
/// other callers read `herdr.space` from `hc get <HC_TERMINAL_ID> --json`.
pub fn space_of(runner: &dyn Runner, env: &dyn Env) -> Result<String, AirportError> {
    let space = if env.get("AIRPORT_FLIGHT").is_some_and(|v| !v.is_empty()) {
        env.get("AIRPORT_SPACE").filter(|v| !v.is_empty())
    } else if let Some(terminal) = env.get("HC_TERMINAL_ID").filter(|v| !v.is_empty()) {
        hc_json::<GetTerminal>(runner, &["get", &terminal, "--json"])?
            .labels
            .and_then(|mut l| l.remove("herdr.space"))
    } else {
        None
    };
    space.ok_or_else(|| {
        AirportError::new("no tower here: run this in a terminal of a Herdr workspace")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_env::env_of;

    struct FakeRunner<F>(F);
    impl<F: Fn(&[&str]) -> CmdOutput> Runner for FakeRunner<F> {
        fn run(&self, cmd: &[&str]) -> CmdOutput {
            (self.0)(cmd)
        }
    }
    fn out(code: i32, stdout: &str, stderr: &str) -> CmdOutput {
        CmdOutput {
            code,
            stdout: stdout.into(),
            stderr: stderr.into(),
        }
    }

    #[test]
    fn parses_hc_and_app_json_and_space_of() {
        let runner = FakeRunner(|cmd: &[&str]| match (cmd[0], cmd[1]) {
            ("hc", "ls") => out(
                0,
                r#"{"terminals":[{"address":"t1","state":"live","status":"busy"}]}"#,
                "",
            ),
            ("hc", "kill") => out(1, r#"{"error":{"kind":"not_found","message":"gone"}}"#, ""),
            ("hc", "get") if cmd[2] == "t5" => out(0, r#"{"labels":{"herdr.space":"sp1"}}"#, ""),
            ("herdr-app", "do") => out(0, r#"{"error":"no Herdr window"}"#, ""),
            _ => out(1, "", "boom"),
        });
        let live = live_terminals(&runner).unwrap();
        assert_eq!(
            (live["t1"].state.as_str(), live["t1"].status.as_deref()),
            ("live", Some("busy"))
        );
        let hc_err = hc_json::<serde_json::Value>(&runner, &["kill", "t9"]).unwrap_err();
        assert_eq!(
            (hc_err.kind.as_deref(), hc_err.message.as_str()),
            (Some("not_found"), "hc kill failed: gone")
        );
        assert_eq!(
            app_json::<serde_json::Value>(&runner, &["do", "terminal.park", "{}"])
                .unwrap_err()
                .message,
            "herdr-app terminal.park failed: no Herdr window"
        );
        assert_eq!(
            hc_json::<serde_json::Value>(&runner, &["get", "t1"])
                .unwrap_err()
                .message,
            "hc get failed: boom"
        );
        assert_eq!(
            space_of(
                &runner,
                &env_of(&[("AIRPORT_FLIGHT", "owl-1"), ("AIRPORT_SPACE", "sp9")])
            )
            .unwrap(),
            "sp9"
        );
        assert_eq!(
            space_of(&runner, &env_of(&[("HC_TERMINAL_ID", "t5")])).unwrap(),
            "sp1"
        );
        assert_eq!(
            space_of(&runner, &env_of(&[])).unwrap_err().message,
            "no tower here: run this in a terminal of a Herdr workspace"
        );
    }
}
