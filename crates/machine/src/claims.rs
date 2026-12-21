//! Pure folder-claim helpers shared by `airport-server` and the `airport` CLI.

use crate::herdr_app::AppSpace;
use airport_protocol::{FolderClaim, Tower};
use std::fs;
use std::path::{Component, Path, PathBuf};

/// How long an unrecorded-controller claim counts as in-flight before it may be freed as stale.
pub const CLAIM_IN_FLIGHT_MS: i64 = 30_000;

/// Lexically resolves `.` and `..` components without touching the filesystem.
pub fn lexical_abs(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from("/")
    } else {
        out
    }
}

/// Canonical folder `place_key` for a directory, falling back to `lexical_abs` if missing.
pub fn folder_place_key(dir: &Path) -> String {
    let resolved = fs::canonicalize(dir).unwrap_or_else(|_| lexical_abs(dir));
    resolved.to_string_lossy().into_owned()
}

/// Canonical folder `place_key` for a server tower record.
pub fn server_place_key(tower: &Tower) -> String {
    if !tower.place_key.is_empty() {
        return tower.place_key.clone();
    }
    let fallback = tower.space_folder.as_deref().unwrap_or(&tower.place_path);
    folder_place_key(Path::new(fallback))
}

/// Refusal text when a folder's tower claim is held by another workspace.
pub fn folder_held_message(workspace_id: &str, place_key: &str) -> String {
    format!(
        "this folder's tower is already open in workspace {workspace_id} (if its session ended, close that workspace or its tower terminal in Herdr and open a new tower, or run `airport tower release {place_key}` in a plain terminal)"
    )
}

/// Refusal text when a folder's tower claim is held by a tower without a known workspace id.
pub fn folder_held_by_tower_message(tower_id: &str, place_key: &str) -> String {
    format!(
        "this folder's tower is already held by tower {tower_id} (if its session ended, close its tower terminal in Herdr and open a new tower, or run `airport tower release {place_key}` in a plain terminal)"
    )
}

/// Refusal text naming either the attached workspace or the holding tower.
pub fn folder_held_message_for(
    workspace_id: Option<&str>,
    tower_id: &str,
    place_key: &str,
) -> String {
    match workspace_id {
        Some(ws) => folder_held_message(ws, place_key),
        None => folder_held_by_tower_message(tower_id, place_key),
    }
}

/// Whether `claim` is demonstrably stale: fails closed (`false`) when the holder's controller
/// terminal is live, when that terminal still sits in a tab of the holder's listed workspace,
/// or when the holder has no recorded controller yet (or no attached workspace for a claim newer
/// than its last launch) and the claim is younger than `CLAIM_IN_FLIGHT_MS`.
pub fn is_claim_stale<F>(
    claim: &FolderClaim,
    tower: Option<&Tower>,
    spaces: &[AppSpace],
    is_terminal_live: F,
    now_ms: i64,
) -> bool
where
    F: Fn(&str) -> bool,
{
    let Some(controller) = tower.and_then(|t| t.controller.as_ref()) else {
        return now_ms - claim.claimed_at >= CLAIM_IN_FLIGHT_MS;
    };
    if is_terminal_live(&controller.terminal) {
        return false;
    }
    let Some(ws_id) = tower.and_then(|t| t.workspace_id.as_deref()) else {
        return if claim.claimed_at > controller.launched {
            now_ms - claim.claimed_at >= CLAIM_IN_FLIGHT_MS
        } else {
            true
        };
    };
    // Fail closed: treat any workspace not explicitly on another machine as the holder's listing,
    // so a listing that omits `machine` still keeps the claim while its tab holds the terminal.
    let Some(space) = spaces
        .iter()
        .find(|candidate| !matches!(candidate.machine, Some(Some(_))) && candidate.id == ws_id)
    else {
        return true;
    };
    !space.tabs.iter().any(|tab| {
        tab.terminals
            .iter()
            .any(|each| each.terminal == controller.terminal)
    })
}
