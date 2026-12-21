//! Pure folder-claim helpers shared by `airport-server` and the `airport` CLI.

use crate::herdr_app::AppSpace;
use airport_protocol::{FolderClaim, Tower};
use std::fs;
use std::path::{Component, Path, PathBuf};

/// How long an unrecorded-controller claim counts as in-flight before it may be freed as stale.
const CLAIM_IN_FLIGHT_MS: i64 = 30_000;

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
fn folder_held_message(workspace_id: &str, place_key: &str) -> String {
    format!(
        "this folder's tower is already open in workspace {workspace_id} (if its session ended, close that workspace or its tower terminal in Herdr and open a new tower, or run `airport tower release {place_key}` in a plain terminal)"
    )
}

/// Refusal text when a folder's tower claim is held by a tower without a known workspace id.
fn folder_held_by_tower_message(tower_id: &str, place_key: &str) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::herdr_app::{AppTab, AppTerminal};
    use airport_protocol::ControllerRecord;

    fn tower_with(id: &str, ws: Option<&str>, term: &str, launched: i64) -> Tower {
        Tower {
            id: id.into(),
            place_key: "/repos/alpha".into(),
            place_path: "/repos/alpha".into(),
            repo_label: None,
            controller_terminal_key: None,
            ended_at: None,
            workspace_id: ws.map(String::from),
            reports_enabled: false,
            created_at: 1_000,
            label: None,
            folder: None,
            space_folder: None,
            repo: None,
            controller: Some(ControllerRecord {
                terminal: term.into(),
                tab: "tb1".into(),
                since: launched,
                launched,
            }),
        }
    }

    fn space(id: &str, machine: Option<&str>, terms: &[&str]) -> AppSpace {
        AppSpace {
            id: id.into(),
            folder: "/repos/alpha".into(),
            machine: Some(machine.map(String::from)),
            tabs: vec![AppTab {
                id: "tb1".into(),
                name: "tower".into(),
                terminals: terms
                    .iter()
                    .map(|t| AppTerminal {
                        terminal: (*t).into(),
                        pane: format!("p-{t}"),
                    })
                    .collect(),
            }],
            active: false,
        }
    }

    #[test]
    fn is_claim_stale_covers_in_flight_live_listed_omitted_machine_and_reattach() {
        let c = FolderClaim {
            place_key: "/repos/alpha".into(),
            tower_id: "tw_0000000000000001".into(),
            token_id: "tok1".into(),
            claimed_at: 10_000,
        };
        let at_30s = 10_000 + CLAIM_IN_FLIGHT_MS;
        let tw = tower_with("tw_0000000000000001", Some("sp1"), "t1", 1_000);
        let with_t1 = [space("sp1", None, &["t1"])];
        let without_t1 = [space("sp1", None, &["t2"])];
        let remote = [space("sp1", Some("m1"), &["t1"])];

        // Unrecorded controller: in-flight until CLAIM_IN_FLIGHT_MS.
        assert!(!is_claim_stale(&c, None, &[], |_| false, at_30s - 1));
        assert!(is_claim_stale(&c, None, &[], |_| false, at_30s));

        // Live controller terminal is never stale.
        assert!(!is_claim_stale(&c, Some(&tw), &[], |t| t == "t1", 100_000));

        // Dead terminal still listed in local or omitted-machine workspace fails closed.
        assert!(!is_claim_stale(&c, Some(&tw), &with_t1, |_| false, 100_000));
        let omitted_machine: AppSpace = serde_json::from_str(
            r#"{"id":"sp1","folder":"/repos/alpha","tabs":[{"id":"tb1","name":"tower","terminals":[{"terminal":"t1","pane":"p1"}]}]}"#,
        )
        .unwrap();
        assert!(!is_claim_stale(
            &c,
            Some(&tw),
            &[omitted_machine],
            |_| false,
            100_000
        ));

        // Dead terminal absent from tabs, unlisted workspace, or remote machine is stale.
        assert!(is_claim_stale(
            &c,
            Some(&tw),
            &without_t1,
            |_| false,
            100_000
        ));
        assert!(is_claim_stale(&c, Some(&tw), &[], |_| false, 100_000));
        assert!(is_claim_stale(&c, Some(&tw), &remote, |_| false, 100_000));

        // Detached workspace with a claim newer than last launch is in-flight until CLAIM_IN_FLIGHT_MS.
        let reattach = tower_with("tw_0000000000000001", None, "t1", 5_000);
        assert!(!is_claim_stale(
            &c,
            Some(&reattach),
            &[],
            |_| false,
            at_30s - 1
        ));
        assert!(is_claim_stale(&c, Some(&reattach), &[], |_| false, at_30s));

        // Detached workspace with a claim at or before last launch is stale immediately.
        for launched in [10_000, 20_000] {
            let stale_detached = tower_with("tw_0000000000000001", None, "t1", launched);
            assert!(is_claim_stale(
                &c,
                Some(&stale_detached),
                &[],
                |_| false,
                at_30s - 1
            ));
        }
    }

    #[test]
    fn folder_held_message_for_names_workspace_or_tower() {
        let ws = folder_held_message_for(Some("ws-1"), "tw_1", "/repos/alpha");
        assert!(ws.contains("workspace ws-1") && !ws.contains("tw_1"));
        let tw = folder_held_message_for(None, "tw_1", "/repos/alpha");
        assert!(tw.contains("tower tw_1") && !tw.contains("workspace tw_1"));
    }
}
