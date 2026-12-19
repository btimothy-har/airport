//! `airport park`, matching `program/tower/park.ts`.

use crate::herdr::{app_json, hc_json};
use crate::run::CommandRunner;
use crate::{AirportError, Env};
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Deserialize)]
struct TerminalLabels {
    #[serde(default)]
    labels: Option<HashMap<String, String>>,
}

pub fn run_park(runner: &dyn CommandRunner, env: &dyn Env) -> Result<String, AirportError> {
    let role = env.get("AIRPORT_ROLE");
    if role.as_deref() == Some("controller") {
        return Err(AirportError::new(
            "park is a flight's command: a tower's terminal is a tab",
        ));
    }
    let terminal = env.get("HC_TERMINAL_ID").filter(|v| !v.is_empty());
    let Some(terminal) = terminal.filter(|_| role.as_deref() == Some("flight")) else {
        return Err(AirportError::new("park runs in a flight's session"));
    };
    let got: TerminalLabels = hc_json(runner, &["get", &terminal, "--json"])?;
    let in_tab = got
        .labels
        .and_then(|l| l.get("herdr.tab").cloned())
        .is_some_and(|v| !v.is_empty());
    if !in_tab {
        return Err(AirportError::new(format!(
            "{terminal} is in no tab: nothing to park"
        )));
    }
    let payload = serde_json::json!({ "terminal": terminal }).to_string();
    let _: serde_json::Value = app_json(runner, &["do", "terminal.park", &payload])?;
    Ok(format!(
        "parked {terminal}: its tab is gone, the session keeps running, and it shows under its tower in the sidebar again"
    ))
}
