//! Shared runner for Herdr's two CLI tools (`hc` and `herdr-app`).

use crate::AirportError;
use crate::auth::is_flight_env;
use airport_machine::Env;
use airport_machine::run::{CommandRunner, RunOptions};
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::collections::HashMap;
use std::time::Duration;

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

fn is_js_truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0 && !x.is_nan()),
        Value::String(s) => !s.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

fn run_json(
    runner: &dyn CommandRunner,
    prog: &str,
    args: &[&str],
    timeout: Option<Duration>,
) -> (i32, Option<Value>, String) {
    let out = runner.run(
        prog,
        args,
        RunOptions {
            timeout,
            ..RunOptions::default()
        },
    );
    let text = if !out.stdout.trim().is_empty() {
        out.stdout.trim()
    } else {
        out.stderr.trim()
    };
    (out.code, serde_json::from_str(text).ok(), text.to_string())
}

fn decode<T: DeserializeOwned>(label: &str, body: Value) -> Result<T, HerdrError> {
    serde_json::from_value(body).map_err(|e| HerdrError {
        message: format!("{label} failed: {e}"),
        kind: None,
    })
}

pub fn hc_json<T: DeserializeOwned>(
    runner: &dyn CommandRunner,
    args: &[&str],
) -> Result<T, HerdrError> {
    hc_json_opt(runner, args, None)
}

pub fn hc_json_with_timeout<T: DeserializeOwned>(
    runner: &dyn CommandRunner,
    args: &[&str],
    timeout: Duration,
) -> Result<T, HerdrError> {
    hc_json_opt(runner, args, Some(timeout))
}

fn hc_json_opt<T: DeserializeOwned>(
    runner: &dyn CommandRunner,
    args: &[&str],
    timeout: Option<Duration>,
) -> Result<T, HerdrError> {
    let (code, body, text) = run_json(runner, "hc", args, timeout);
    let label = format!("hc {}", args.first().copied().unwrap_or(""));
    let err = body
        .as_ref()
        .and_then(|v| v.get("error"))
        .filter(|e| is_js_truthy(e));
    if code != 0 || err.is_some() || body.is_none() {
        let kind = err
            .and_then(|e| e.get("kind"))
            .and_then(Value::as_str)
            .map(String::from);
        let msg = err
            .and_then(|e| e.get("message"))
            .and_then(Value::as_str)
            .unwrap_or(&text);
        return Err(HerdrError {
            message: format!("{label} failed: {msg}"),
            kind,
        });
    }
    decode(&label, body.unwrap())
}

pub fn label_terminal(
    runner: &dyn CommandRunner,
    terminal: &str,
    labels: &[(&str, &str)],
) -> Result<(), HerdrError> {
    let assignments: Vec<_> = labels.iter().map(|(k, v)| format!("{k}={v}")).collect();
    let mut args = vec!["label", "--json", terminal];
    args.extend(assignments.iter().map(String::as_str));
    hc_json::<Value>(runner, &args).map(|_| ())
}

pub fn app_json<T: DeserializeOwned>(
    runner: &dyn CommandRunner,
    args: &[&str],
) -> Result<T, HerdrError> {
    let (code, body, text) = run_json(runner, "herdr-app", args, None);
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
        .and_then(Value::as_str);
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
    let listed: Value = hc_json(runner, &["ls", "--all", "--json"])?;
    let mut out = HashMap::new();
    let rows = listed
        .get("terminals")
        .and_then(Value::as_array)
        .ok_or_else(|| AirportError::new("hc ls failed: missing terminals array"))?;
    for row in rows {
        let Some(addr) = row.get("address").and_then(Value::as_str) else {
            continue;
        };
        let state = row
            .get("state")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let status = row.get("status").and_then(Value::as_str).map(String::from);
        out.insert(addr.to_string(), TerminalInfo { state, status });
    }
    Ok(out)
}

/// Resolves the Herdr workspace id: flights read `AIRPORT_SPACE` without calling `hc`;
/// other callers read `herdr.space` from `hc get <HC_TERMINAL_ID> --json`.
pub fn space_of(runner: &dyn CommandRunner, env: &dyn Env) -> Result<String, AirportError> {
    let space = if is_flight_env(env) {
        env.get("AIRPORT_SPACE")
    } else if let Some(terminal) = env.get("HC_TERMINAL_ID").filter(|v| !v.is_empty()) {
        hc_json::<Value>(runner, &["get", &terminal, "--json"])?
            .get("labels")
            .and_then(|l| l.get("herdr.space"))
            .and_then(Value::as_str)
            .map(String::from)
    } else {
        None
    };
    space.filter(|s| !s.is_empty()).ok_or_else(|| {
        AirportError::new("no tower here: run this in a terminal of a Herdr workspace")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use airport_machine::env_of;
    use airport_machine::run::CommandOutput;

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
    fn labels_a_terminal_with_multiple_assignments() {
        let r = Fake(|prog: &str, args: &[&str]| {
            assert_eq!(prog, "hc");
            assert_eq!(
                args,
                [
                    "label",
                    "--json",
                    "t1",
                    "airport.tower=sp1",
                    "airport.role=controller"
                ]
            );
            out(0, r#"{"address":"t1"}"#, "")
        });
        label_terminal(
            &r,
            "t1",
            &[("airport.tower", "sp1"), ("airport.role", "controller")],
        )
        .unwrap();
    }

    #[test]
    fn parses_hc_and_app_json_and_space_of() {
        let ls_json = r#"{"error":false,"terminals":[{"address":"t1","state":"live","status":"busy"},{"address":"t2","status":42},{"odd":true}]}"#;
        let r = Fake(|p: &str, a: &[&str]| match (p, a[0]) {
            ("hc", "ls") => out(0, ls_json, ""),
            ("hc", "kill") => out(1, r#"{"error":{"kind":"not_found","message":"gone"}}"#, ""),
            ("hc", "get") if a[1] == "t5" => out(0, r#"{"labels":{"herdr.space":"sp1"}}"#, ""),
            ("herdr-app", "do") => out(0, r#"{"error":"no Herdr window"}"#, ""),
            _ => out(1, "", "boom"),
        });
        let live = live_terminals(&r).unwrap();
        assert_eq!(
            (live["t1"].state.as_str(), live["t1"].status.as_deref()),
            ("live", Some("busy"))
        );
        assert_eq!(
            (live["t2"].state.as_str(), live["t2"].status.as_deref()),
            ("", None)
        );
        assert_eq!(live.len(), 2);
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
