//! Closes flights of earlier towers whose workspace is gone,
//! matching `program/tower/earlier-flights.ts`.

use crate::auth::airport_home;
use crate::close_flight::close_gone;
use crate::flight_state::tower_label;
use crate::herdr::{TerminalInfo, app_json, live_terminals};
use crate::http::{ServerConfig, Transport};
use crate::run::CommandRunner;
use crate::tower::controller_command::SpacePaths;
use crate::tower::take_up::{tower_folder, tower_space_folder};
use crate::tower::tower_store::TowerClient;
use crate::tower::types::AppSpace;
use crate::{AirportError, Clock, Env};
use airport_protocol::{FlightRecord, Tower};
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

/// How long an earlier tower must have been seen gone, by a `gone-since` marker,
/// before its flights are closed.
pub const GONE_CONFIRM_MS: i64 = 30_000;

#[derive(Deserialize)]
struct SpacesResponse {
    spaces: Vec<AppSpace>,
}

struct TowerEntry {
    id: String,
    marker: PathBuf,
    tower: Tower,
    flights: Vec<FlightRecord>,
}

/// Closes flights of earlier towers whose workspace is gone, delegating each flight close to
/// `close_fn`. Fails closed when `herdr-app ls` or `hc ls --all` cannot be read (closes nothing
/// and leaves every `gone-since` marker untouched). Never closes flights of a listed workspace,
/// a live controller, a tower whose terminal sits in any listed tab, or a tower with no local
/// successor on the same folder.
pub fn close_earlier_flights_with<T, C, F>(
    home: &Path,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
    store: &TowerClient<T, C>,
    mut close_fn: F,
) -> Vec<String>
where
    T: Transport + Clone,
    C: Clock + Clone,
    F: FnMut(
        &Tower,
        &FlightRecord,
        &str,
        &HashMap<String, TerminalInfo>,
        &HashSet<String>,
    ) -> Result<(), AirportError>,
{
    let towers = match store.list_towers() {
        Ok(ts) => ts,
        Err(err) => return vec![format!("closing earlier flights: {}", err.message)],
    };
    let mut entries = Vec::with_capacity(towers.len());
    for tower in towers {
        let paths = match SpacePaths::new(home, &tower.id) {
            Ok(p) => p,
            Err(err) => return vec![format!("closing earlier flights: {}", err.message)],
        };
        let flights = match store.list_flights(&tower.id) {
            Ok(fl) => fl,
            Err(err) => return vec![format!("closing earlier flights: {}", err.message)],
        };
        entries.push(TowerEntry {
            id: tower.id.clone(),
            marker: paths.dir.join("gone-since"),
            tower,
            flights,
        });
    }

    let worth = entries.iter().any(|entry| {
        entry.marker.exists()
            || (entry.tower.controller.is_some()
                && !entry.flights.is_empty()
                && entries.iter().any(|other| {
                    other.id != entry.id && tower_folder(&other.tower) == tower_folder(&entry.tower)
                }))
    });
    if !worth {
        return Vec::new();
    }

    let spaces = match app_json::<SpacesResponse>(runner, &["ls"]) {
        Ok(resp) => resp.spaces,
        Err(err) => return vec![format!("closing earlier flights: {}", err.message)],
    };
    let live = match live_terminals(runner) {
        Ok(l) => l,
        Err(err) => return vec![format!("closing earlier flights: {}", err.message)],
    };

    let listed: HashSet<&str> = spaces.iter().map(|s| s.id.as_str()).collect();
    let local: HashSet<&str> = spaces
        .iter()
        .filter(|s| s.is_local_machine())
        .map(|s| s.id.as_str())
        .collect();
    let shown: HashSet<&str> = spaces
        .iter()
        .flat_map(|s| {
            s.tabs
                .iter()
                .flat_map(|t| t.terminals.iter().map(|e| e.terminal.as_str()))
        })
        .collect();

    let mut errors = Vec::new();
    let mut started: HashSet<String> = HashSet::new();

    for entry in &entries {
        let tower = &entry.tower;
        let label = tower_label(tower).unwrap_or(&tower.place_path);
        let mut successors: Vec<&TowerEntry> = entries
            .iter()
            .filter(|other| {
                other.id != entry.id
                    && other.tower.controller.is_some()
                    && tower_folder(&other.tower) == tower_folder(tower)
                    && local.contains(other.id.as_str())
            })
            .collect();
        successors.sort_by(|a, b| {
            let alive = |e: &TowerEntry| -> u8 {
                let term = e
                    .tower
                    .controller
                    .as_ref()
                    .map(|c| c.terminal.as_str())
                    .unwrap_or("");
                u8::from(live.get(term).is_some_and(|t| t.state == "live"))
            };
            let rank = |e: &TowerEntry| -> u8 {
                u8::from(tower_space_folder(&e.tower) == tower_space_folder(tower))
            };
            let since = |e: &TowerEntry| -> i64 {
                e.tower.controller.as_ref().map(|c| c.since).unwrap_or(0)
            };
            alive(b)
                .cmp(&alive(a))
                .then_with(|| rank(b).cmp(&rank(a)))
                .then_with(|| since(b).cmp(&since(a)))
                .then_with(|| a.id.cmp(&b.id))
        });

        let Some(ctrl) = tower.controller.as_ref() else {
            if let Err(e) = remove_marker(&entry.marker) {
                errors.push(format!("{label}: {e}"));
            }
            continue;
        };
        if entry.flights.is_empty()
            || listed.contains(entry.id.as_str())
            || shown.contains(ctrl.terminal.as_str())
            || entry
                .flights
                .iter()
                .any(|f| shown.contains(f.terminal.as_str()))
            || live.get(&ctrl.terminal).is_some_and(|t| t.state == "live")
            || successors.is_empty()
        {
            if let Err(e) = remove_marker(&entry.marker) {
                errors.push(format!("{label}: {e}"));
            }
            continue;
        }

        let now = clock.epoch_ms();
        let text = match fs::read_to_string(&entry.marker) {
            Ok(s) => s,
            Err(e) if e.kind() == io::ErrorKind::NotFound => String::new(),
            Err(e) => {
                errors.push(format!("{label}: {e}"));
                continue;
            }
        };
        let trimmed = text.trim();
        let since = (!trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()))
            .then(|| trimmed.parse::<i64>().ok())
            .flatten()
            .filter(|&v| v <= now);
        let Some(since) = since else {
            if let Err(e) = fs::write(&entry.marker, now.to_string()) {
                errors.push(format!("{label}: {e}"));
            }
            continue;
        };
        if now - since < GONE_CONFIRM_MS {
            continue;
        }

        let successor = successors[0].id.as_str();
        if !started.contains(successor) {
            if let Err(err) = store.start_news(successor) {
                errors.push(format!("{label}: {}", err.message));
                continue;
            }
            started.insert(successor.to_string());
        }

        let held: HashSet<String> = entries
            .iter()
            .filter(|other| other.id != entry.id)
            .flat_map(|other| {
                other
                    .tower
                    .controller
                    .iter()
                    .map(|c| c.terminal.clone())
                    .chain(other.flights.iter().map(|f| f.terminal.clone()))
            })
            .collect();

        for flight in &entry.flights {
            if let Err(err) = close_fn(tower, flight, successor, &live, &held) {
                if err
                    .message
                    .contains("was started or closed by another command")
                {
                    continue;
                }
                let prefix = if err.message.starts_with(&format!("flight {}", flight.id)) {
                    String::new()
                } else {
                    format!("flight {}: ", flight.id)
                };
                errors.push(format!("{label}: {prefix}{}", err.message));
            }
        }
        match store.list_flights_if_present(&entry.id) {
            Ok(None) => {
                if let Err(e) = remove_marker(&entry.marker) {
                    errors.push(format!("{label}: {e}"));
                }
            }
            Ok(Some(fl)) if fl.is_empty() => {
                if let Err(e) = remove_marker(&entry.marker) {
                    errors.push(format!("{label}: {e}"));
                }
            }
            Ok(Some(_)) => {}
            Err(err) => errors.push(format!("{label}: {}", err.message)),
        }
    }

    errors
}

fn remove_marker(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

/// Runs the live earlier-flights clean-up sweep against the configured server using `close_gone`.
/// Called by `status` and by `give_tower` after releasing `tower.lock`.
pub fn close_earlier_flights(
    env: &dyn Env,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
) -> Vec<String> {
    let home = match airport_home(env) {
        Ok(h) => h,
        Err(err) => return vec![format!("closing earlier flights: {}", err.message)],
    };
    let cfg = match ServerConfig::require_from_env(env) {
        Ok(c) => c,
        Err(err) => return vec![format!("closing earlier flights: {}", err.message)],
    };
    let store = match TowerClient::from_config_or_caller(&cfg, env) {
        Ok(s) => s,
        Err(err) => return vec![format!("closing earlier flights: {}", err.message)],
    };
    close_earlier_flights_with(
        &home,
        runner,
        clock,
        &store,
        |tower, flight, _successor, live, held| {
            close_gone(&cfg, env, runner, tower, flight, live, held).map(|_| ())
        },
    )
}
