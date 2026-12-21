//! Reports live controller and flight sessions still running on old installed files.

use crate::AirportError;
use crate::herdr::{hc_json, live_terminals};
use crate::http::Transport;
use crate::tower::folder_claim::FolderClaimError;
use crate::tower::tower_store::TowerClient;
use airport_machine::Clock;
use airport_machine::controller::{SpacePaths, write_role};
use airport_machine::run::CommandRunner;
use airport_protocol::Tower;
use serde_json::Value;
use std::path::Path;

fn tower_label(tower: &Tower) -> Option<&str> {
    tower
        .label
        .as_deref()
        .or(tower.repo_label.as_deref())
        .or_else(|| Path::new(&tower.place_path).file_name()?.to_str())
}

fn array_contains_str(val: Option<&Value>, needle: &str) -> bool {
    val.and_then(Value::as_array)
        .is_some_and(|xs| xs.iter().any(|x| x.as_str() == Some(needle)))
}

/// Rewrites each controller's role file and names live controllers and flights of `home` still
/// running the files they started with. Never types into any terminal; unreadable terminals are
/// skipped, and each JSON field is read leniently on its own so an unexpected field shape never
/// hides a terminal.
pub fn sessions_on_old_files<T: Transport + Clone, C: Clock + Clone>(
    install: &Path,
    home: &Path,
    runner: &dyn CommandRunner,
    store: &TowerClient<T, C>,
) -> Result<Vec<String>, FolderClaimError> {
    let live = live_terminals(runner)?;
    let mut named = Vec::new();

    for tower in store.list_towers()? {
        let p = SpacePaths::new(home, &tower.id).map_err(AirportError::new)?;
        let label = tower_label(&tower).unwrap_or(&tower.place_path);
        write_role(install, &p, label, tower.repo.is_some()).map_err(AirportError::new)?;
        let role = format!("--system-prompt-template={}", p.role.display());

        if let Some(ctrl) = tower.controller.as_ref()
            && live
                .get(&ctrl.terminal)
                .is_some_and(|s| s.state == "live" && s.status.is_some())
            && let Ok(info) = hc_json::<Value>(runner, &["get", &ctrl.terminal, "--json"])
            && (array_contains_str(info.get("argv"), &role)
                || array_contains_str(info.get("foreground").and_then(|fg| fg.get("argv")), &role))
        {
            named.push(format!("{label}'s controller (terminal {})", ctrl.terminal));
        }

        for flight in store.list_flights(&tower.id)? {
            if live
                .get(&flight.terminal)
                .is_some_and(|s| s.state == "live" && s.status.is_some())
                && let Ok(info) = hc_json::<Value>(runner, &["get", &flight.terminal, "--json"])
                && let Some(labels) = info.get("labels")
                && labels["airport.tower"].as_str() == Some(tower.id.as_str())
                && labels["airport.role"].as_str() == Some("flight")
                && labels["airport.flight"].as_str() == Some(flight.id.as_str())
            {
                named.push(format!(
                    "{label}'s flight {} (terminal {})",
                    flight.id, flight.terminal
                ));
            }
        }
    }

    Ok(named)
}
