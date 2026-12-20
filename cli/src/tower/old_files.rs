//! Reports live controller and flight sessions still running on old installed files,
//! matching `program/tower/old-files.ts`.

use crate::Clock;
use crate::flight_state::tower_label;
use crate::herdr::{hc_json, live_terminals};
use crate::http::Transport;
use crate::run::CommandRunner;
use crate::tower::controller_command::{SpacePaths, write_role};
use crate::tower::folder_claim::FolderClaimError;
use crate::tower::tower_store::TowerClient;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;

#[derive(Deserialize)]
struct TerminalOwnerInfo {
    #[serde(default)]
    argv: Option<Vec<String>>,
    #[serde(default)]
    foreground: Option<ForegroundArgv>,
    #[serde(default)]
    labels: Option<HashMap<String, String>>,
}

#[derive(Deserialize)]
struct ForegroundArgv {
    #[serde(default)]
    argv: Option<Vec<String>>,
}

/// Rewrites each controller's role file and names live controllers and flights of `home` still
/// running the files they started with. Never types into any terminal; unreadable terminals are
/// skipped.
pub fn sessions_on_old_files<T: Transport + Clone, C: Clock + Clone>(
    install: &Path,
    home: &Path,
    runner: &dyn CommandRunner,
    store: &TowerClient<T, C>,
) -> Result<Vec<String>, FolderClaimError> {
    let live = live_terminals(runner)?;
    let mut named = Vec::new();

    for tower in store.list_towers()? {
        let p = SpacePaths::new(home, &tower.id)?;
        let label = tower_label(&tower).unwrap_or(&tower.place_path);
        write_role(install, &p, label, tower.repo.is_some())?;
        let role = format!("--system-prompt-template={}", p.role.display());

        if let Some(ctrl) = tower.controller.as_ref()
            && live
                .get(&ctrl.terminal)
                .is_some_and(|s| s.state == "live" && s.status.is_some())
            && let Ok(info) =
                hc_json::<TerminalOwnerInfo>(runner, &["get", &ctrl.terminal, "--json"])
            && (info
                .argv
                .as_deref()
                .is_some_and(|argv| argv.iter().any(|a| a == &role))
                || info
                    .foreground
                    .as_ref()
                    .and_then(|fg| fg.argv.as_deref())
                    .is_some_and(|argv| argv.iter().any(|a| a == &role)))
        {
            named.push(format!("{label}'s controller (terminal {})", ctrl.terminal));
        }

        for flight in store.list_flights(&tower.id)? {
            if live
                .get(&flight.terminal)
                .is_some_and(|s| s.state == "live" && s.status.is_some())
                && let Ok(info) =
                    hc_json::<TerminalOwnerInfo>(runner, &["get", &flight.terminal, "--json"])
                && info
                    .labels
                    .as_ref()
                    .and_then(|labels| labels.get("flight"))
                    .map(String::as_str)
                    == Some(flight.id.as_str())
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
