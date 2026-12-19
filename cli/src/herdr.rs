//! Shared runner for Herdr's two CLI tools (`hc` and `herdr-app`), matching `core/host/run.ts`.

use crate::run::{CommandRunner, RunOptions};
use crate::{AirportError, Env};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use std::collections::HashMap;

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
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct TerminalInfo {
    pub state: String,
    #[serde(default)]
    pub status: Option<String>,
}

fn run_json(
    runner: &dyn CommandRunner,
    prog: &str,
    args: &[&str],
) -> (i32, Option<serde_json::Value>, String) {
    let out = runner.run(prog, args, RunOptions::default());
    let text = if !out.stdout.trim().is_empty() {
        out.stdout.trim()
    } else {
        out.stderr.trim()
    };
    (out.code, serde_json::from_str(text).ok(), text.to_string())
}

fn decode<T: DeserializeOwned>(label: &str, body: serde_json::Value) -> Result<T, HerdrError> {
    serde_json::from_value(body).map_err(|e| HerdrError {
        message: format!("{label} failed: {e}"),
        kind: None,
    })
}

pub fn hc_json<T: DeserializeOwned>(
    runner: &dyn CommandRunner,
    args: &[&str],
) -> Result<T, HerdrError> {
    let (code, body, text) = run_json(runner, "hc", args);
    let label = format!("hc {}", args.first().copied().unwrap_or(""));
    let err = body
        .as_ref()
        .and_then(|v| v.get("error"))
        .filter(|e| !e.is_null());
    if code != 0 || err.is_some() || body.is_none() {
        let kind = err
            .and_then(|e| e.get("kind"))
            .and_then(|v| v.as_str())
            .map(String::from);
        let msg = err
            .and_then(|e| e.get("message"))
            .and_then(|v| v.as_str())
            .unwrap_or(&text);
        return Err(HerdrError {
            message: format!("{label} failed: {msg}"),
            kind,
        });
    }
    decode(&label, body.unwrap())
}

pub fn app_json<T: DeserializeOwned>(
    runner: &dyn CommandRunner,
    args: &[&str],
) -> Result<T, HerdrError> {
    let (code, body, text) = run_json(runner, "herdr-app", args);
    let name = if args.first() == Some(&"do") {
        args.get(1)
    } else {
        args.first()
    }
    .copied()
    .unwrap_or("");
    let label = format!("herdr-app {name}");
    let err = body
        .as_ref()
        .and_then(|v| v.get("error"))
        .and_then(|v| v.as_str());
    if code != 0 || err.is_some() || body.is_none() {
        return Err(HerdrError {
            message: format!("{label} failed: {}", err.unwrap_or(&text)),
            kind: err.map(String::from),
        });
    }
    decode(&label, body.unwrap())
}

pub fn live_terminals(
    runner: &dyn CommandRunner,
) -> Result<HashMap<String, TerminalInfo>, AirportError> {
    #[derive(Deserialize)]
    struct Row {
        address: String,
        #[serde(flatten)]
        info: TerminalInfo,
    }
    #[derive(Deserialize)]
    struct List {
        terminals: Vec<Row>,
    }
    let listed: List = hc_json(runner, &["ls", "--all", "--json"])?;
    Ok(listed
        .terminals
        .into_iter()
        .map(|r| (r.address, r.info))
        .collect())
}

/// Resolves the Herdr workspace id: flights read `AIRPORT_SPACE` without calling `hc`;
/// other callers read `herdr.space` from `hc get <HC_TERMINAL_ID> --json`.
pub fn space_of(runner: &dyn CommandRunner, env: &dyn Env) -> Result<String, AirportError> {
    let space = if env.get("AIRPORT_FLIGHT").is_some_and(|v| !v.is_empty()) {
        env.get("AIRPORT_SPACE").filter(|v| !v.is_empty())
    } else if let Some(terminal) = env.get("HC_TERMINAL_ID").filter(|v| !v.is_empty()) {
        hc_json::<serde_json::Value>(runner, &["get", &terminal, "--json"])?
            .get("labels")
            .and_then(|l| l.get("herdr.space"))
            .and_then(|v| v.as_str())
            .map(String::from)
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
    use crate::run::CommandOutput;
    use crate::test_env::env_of;
    use serde_json::Value;

    struct Fake<F>(F);
    impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for Fake<F> {
        fn run(&self, p: &str, a: &[&str], _: RunOptions<'_>) -> CommandOutput {
            (self.0)(p, a)
        }
    }
    fn out(code: i32, stdout: &str, stderr: &str) -> CommandOutput {
        CommandOutput {
            code,
            stdout: stdout.into(),
            stderr: stderr.into(),
        }
    }

    #[test]
    fn parses_hc_and_app_json_and_space_of() {
        let ls_json = r#"{"terminals":[{"address":"t1","state":"live","status":"busy"}]}"#;
        let r = Fake(|p: &str, a: &[&str]| match (p, a[0]) {
            ("hc", "ls") => out(0, ls_json, ""),
            ("hc", "kill") => out(1, r#"{"error":{"kind":"not_found","message":"gone"}}"#, ""),
            ("hc", "get") if a[1] == "t5" => out(0, r#"{"labels":{"herdr.space":"sp1"}}"#, ""),
            ("herdr-app", "do") => out(0, r#"{"error":"no Herdr window"}"#, ""),
            _ => out(1, "", "boom"),
        });
        let t1 = &live_terminals(&r).unwrap()["t1"];
        assert_eq!(t1.state, "live");
        assert_eq!(t1.status.as_deref(), Some("busy"));
        let e = hc_json::<Value>(&r, &["kill", "t9"]).unwrap_err();
        assert_eq!(e.kind.as_deref(), Some("not_found"));
        assert_eq!(e.message, "hc kill failed: gone");
        let ae = app_json::<Value>(&r, &["do", "terminal.park", "{}"]).unwrap_err();
        assert_eq!(
            ae.message,
            "herdr-app terminal.park failed: no Herdr window"
        );
        let ge = hc_json::<Value>(&r, &["get", "t1"]).unwrap_err();
        assert_eq!(ge.message, "hc get failed: boom");
        let f = env_of(&[("AIRPORT_FLIGHT", "owl-1"), ("AIRPORT_SPACE", "sp9")]);
        assert_eq!(space_of(&r, &f).unwrap(), "sp9");
        let c = env_of(&[("HC_TERMINAL_ID", "t5")]);
        assert_eq!(space_of(&r, &c).unwrap(), "sp1");
        assert!(
            space_of(&r, &env_of(&[]))
                .unwrap_err()
                .message
                .starts_with("no tower here:")
        );
    }
}
