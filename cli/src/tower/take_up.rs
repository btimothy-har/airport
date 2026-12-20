//! Earlier-tower conversation take-up and workspace-id rename detection,
//! matching `program/tower/take-up.ts` (server mode).

use crate::AirportError;
use crate::herdr::{self, TerminalInfo, hc_json};
use crate::places::folder_place_key;
use crate::run::CommandRunner;
use crate::tower::controller_command::SpacePaths;
use crate::tower::folder_claim::KnownTowerEntry;
use crate::tower::types::AppSpace;
use airport_protocol::Tower;
use serde::Deserialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;

/// Canonical folder `place_key` for a tower in server mode.
pub fn server_place_key(tower: &Tower) -> String {
    if !tower.place_key.is_empty() {
        return tower.place_key.clone();
    }
    folder_place_key(Path::new(tower_space_folder(tower)))
}

/// Resolved display label for a server tower, matching `toTower` in `core/store/server-map.ts`.
pub fn tower_label(tower: &Tower) -> String {
    if let Some(label) = tower.label.as_deref().filter(|s| !s.is_empty()) {
        return label.to_string();
    }
    if let Some(label) = tower.repo_label.as_deref().filter(|s| !s.is_empty()) {
        return label.to_string();
    }
    Path::new(&tower.place_path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| tower.place_path.clone())
}

/// Resolved controller folder for a server tower, falling back to `place_path`.
pub fn tower_folder(tower: &Tower) -> &str {
    tower.folder.as_deref().unwrap_or(&tower.place_path)
}

/// Resolved workspace folder for a server tower, falling back to `place_path`.
pub fn tower_space_folder(tower: &Tower) -> &str {
    tower.space_folder.as_deref().unwrap_or(&tower.place_path)
}

fn dir_non_empty(dir: &Path) -> bool {
    fs::read_dir(dir)
        .map(|mut it| it.next().is_some())
        .unwrap_or(false)
}

/// Before a new tower's first launch: takes up the conversation of an unlisted earlier tower
/// of the same folder (`place_key`) whose controller terminal is not running an active omp session.
/// Never takes a listed workspace's tower. Writes `<p.dir>/taken-from` before moving sessions so a
/// failed launch resumes with the same earlier tower on retry.
pub fn take_up_earlier(
    runner: &dyn CommandRunner,
    home: &Path,
    p: &SpacePaths,
    base: &Tower,
    towers: &[Tower],
    listed: &HashSet<String>,
    earlier: Option<&str>,
) -> Result<Option<String>, AirportError> {
    let marker = p.dir.join("taken-from");
    let begun = fs::read_to_string(&marker)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if dir_non_empty(&p.omp_sessions) {
        return Ok(begun);
    }

    let base_key = server_place_key(base);
    let mut candidates: Vec<&Tower> = towers
        .iter()
        .filter(|t| {
            let matches = match begun.as_deref() {
                Some(id) => t.id == id,
                None => server_place_key(t) == base_key,
            };
            matches && !listed.contains(&t.id)
        })
        .collect();
    candidates.sort_by(|a, b| {
        let a_named = earlier == Some(a.id.as_str());
        let b_named = earlier == Some(b.id.as_str());
        let a_same_sf = tower_space_folder(a) == tower_space_folder(base);
        let b_same_sf = tower_space_folder(b) == tower_space_folder(base);
        let a_since = a.controller.as_ref().map_or(0, |c| c.since);
        let b_since = b.controller.as_ref().map_or(0, |c| c.since);
        b_named
            .cmp(&a_named)
            .then_with(|| b_same_sf.cmp(&a_same_sf))
            .then_with(|| b_since.cmp(&a_since))
    });

    let mut live: Option<HashMap<String, TerminalInfo>> = None;
    for tower in candidates {
        let from = SpacePaths::new(home, &tower.id)?;
        if !dir_non_empty(&from.omp_sessions) {
            continue;
        }
        if let Some(ctrl) = &tower.controller {
            if live.is_none() {
                live = Some(herdr::live_terminals(runner)?);
            }
            if let Some(info) = live.as_ref().and_then(|m| m.get(&ctrl.terminal))
                && info.state == "live"
                && info.status.is_some()
            {
                continue;
            }
        }
        let mut builder = fs::DirBuilder::new();
        builder.recursive(true);
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
        builder
            .create(&p.dir)
            .map_err(|e| AirportError::new(e.to_string()))?;
        fs::write(&marker, &tower.id).map_err(|e| AirportError::new(e.to_string()))?;
        for name in ["reports", "no-reports"] {
            let src = from.dir.join(name);
            if src.exists() {
                fs::copy(&src, p.dir.join(name)).map_err(|e| AirportError::new(e.to_string()))?;
            }
        }
        fs::rename(&from.omp_sessions, &p.omp_sessions)
            .map_err(|e| AirportError::new(e.to_string()))?;
        return Ok(Some(tower.id.clone()));
    }
    Ok(begun)
}

#[derive(Deserialize)]
struct CreatedInfo {
    #[serde(default)]
    created_ms: Option<i64>,
}

/// The unlisted earlier tower a workspace with no store proves to have had: its recorded
/// controller terminal is in `space` and was created no later than `controller.since`.
pub fn earlier_tower_of(
    runner: &dyn CommandRunner,
    space: &AppSpace,
    known: &HashMap<String, KnownTowerEntry>,
    listed: &HashSet<String>,
) -> Option<String> {
    let held: HashSet<&str> = space
        .tabs
        .iter()
        .flat_map(|t| t.terminals.iter().map(|e| e.terminal.as_str()))
        .collect();
    let mut candidates: Vec<(&str, &airport_protocol::ControllerRecord)> = known
        .iter()
        .filter_map(|(id, entry)| {
            let ctrl = entry.tower.as_ref()?.controller.as_ref()?;
            (!listed.contains(id) && held.contains(ctrl.terminal.as_str()))
                .then_some((id.as_str(), ctrl))
        })
        .collect();
    candidates.sort_by(|a, b| b.1.since.cmp(&a.1.since).then_with(|| a.0.cmp(b.0)));

    for (id, ctrl) in candidates {
        if let Ok(info) = hc_json::<CreatedInfo>(runner, &["get", &ctrl.terminal, "--json"])
            && info.created_ms.is_some_and(|ms| ms <= ctrl.since)
        {
            return Some(id.to_string());
        }
    }
    None
}
