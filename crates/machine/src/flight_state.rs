//! Shared flight session state, worktree normalization, session-key, and delivery wait helpers.

use crate::copies::real;
use airport_protocol::{Callsign, FlightRecord, WaitOutcome};
use std::path::{Path, PathBuf};

/// How long a terminal may run without an agent showing before its session counts as ended.
pub const STARTING_MS: i64 = 120_000;

/// Default delivery wait window in milliseconds.
pub const DELIVERY_MS: i64 = 5_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionState {
    Starting,
    Live,
    Ended,
}

pub fn session_state_of_parts(
    is_live: bool,
    has_status: bool,
    launched_ms: i64,
    now_ms: i64,
) -> SessionState {
    if !is_live {
        return SessionState::Ended;
    }
    if has_status {
        SessionState::Live
    } else if now_ms - launched_ms < STARTING_MS {
        SessionState::Starting
    } else {
        SessionState::Ended
    }
}

/// The Git worktree root holding `dir`: walks up from `real(dir)` to the nearest folder
/// containing a `.git` entry (file or directory), else `real(dir)`. A missing path is returned
/// as given.
fn worktree_root(dir: &Path) -> PathBuf {
    if !dir.exists() {
        return dir.to_path_buf();
    }
    let start = real(dir);
    let mut cur = start.as_path();
    loop {
        if cur.join(".git").exists() {
            return cur.to_path_buf();
        }
        let Some(parent) = cur.parent() else {
            return start;
        };
        if parent == cur {
            return start;
        }
        cur = parent;
    }
}

/// The folder used to compare `dir` against `flight`: Git worktree root for Git repository
/// flights, exact real path for folder places.
pub fn normalize_worktree_for_repo(repo: &airport_protocol::PlaceRef, dir: &Path) -> PathBuf {
    if repo.folder == Some(true) {
        real(dir)
    } else {
        worktree_root(dir)
    }
}

pub fn normalize_worktree(flight: &FlightRecord, dir: &Path) -> PathBuf {
    normalize_worktree_for_repo(&flight.repo, dir)
}

/// Whether `dir` is inside the flight's main checkout.
pub fn is_main_for_repo(repo: &airport_protocol::PlaceRef, dir: &Path) -> bool {
    normalize_worktree_for_repo(repo, dir) == real(Path::new(&repo.main))
}

pub fn is_main(flight: &FlightRecord, dir: &Path) -> bool {
    is_main_for_repo(&flight.repo, dir)
}

pub fn callsign_of_session(key: &str) -> Callsign {
    Callsign::new(flight_of_session(key))
}

pub fn flight_session_key(space: &str, callsign: &Callsign, terminal: &str) -> String {
    [space, "/", callsign.as_str(), "@", terminal].concat()
}
pub fn flight_session_prefix(space: &str, callsign: &Callsign) -> String {
    [space, "/", callsign.as_str(), "@"].concat()
}

pub fn tower_session_prefix(space: &str) -> String {
    [space, "/"].concat()
}

pub fn flight_of_session(name: &str) -> &str {
    match (name.find('/'), name.rfind('@')) {
        (Some(s), Some(a)) if s < a => &name[s + 1..a],
        _ => name,
    }
}

pub fn terminal_of_session(name: &str) -> Option<&str> {
    name.rfind('@').map(|at| &name[at + 1..])
}

pub fn may_take(taker: &str, holder: &str, flights: &[&str]) -> bool {
    let part = match taker.rfind('@') {
        Some(at) => &taker[..=at],
        None => "",
    };
    if !part.is_empty() && holder.starts_with(part) {
        return true;
    }
    let Some(slash) = taker.find('/') else {
        return false;
    };
    holder.starts_with(&taker[..=slash]) && !flights.contains(&flight_of_session(holder))
}

fn may_have_arrived_message(flight_label: &str) -> String {
    format!(
        "flight {flight_label} took the message but did not confirm it: it may have arrived; check its status before you send it again"
    )
}

pub fn is_delivered(outcome: Option<WaitOutcome>) -> bool {
    matches!(
        outcome,
        Some(WaitOutcome::IdleStarted | WaitOutcome::QueuedAside)
    )
}

pub fn wait_outcome_error(
    outcome: Option<WaitOutcome>,
    flight_label: &str,
    from_flight: bool,
) -> Result<(), String> {
    if is_delivered(outcome) {
        return Ok(());
    }
    let tail = if from_flight {
        "send it to the controller instead"
    } else {
        "try again shortly, or bring it to the user"
    };
    match outcome {
        Some(WaitOutcome::Withdrawn) => Err(format!(
            "flight {flight_label} did not take the message within {} s: it was withdrawn and will not arrive; {tail}",
            DELIVERY_MS / 1000
        )),
        Some(WaitOutcome::Failed) => Err(format!(
            "flight {flight_label}'s session could not take the message: not delivered; {tail}"
        )),
        _ => Err(may_have_arrived_message(flight_label)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wait_outcome_error_maps_all_outcomes_and_both_tails() {
        let may_have_arrived = "flight a took the message but did not confirm it: it may have arrived; check its status before you send it again";
        assert!(is_delivered(Some(WaitOutcome::IdleStarted)));
        assert!(is_delivered(Some(WaitOutcome::QueuedAside)));
        assert!(!is_delivered(Some(WaitOutcome::Withdrawn)));
        assert!(!is_delivered(Some(WaitOutcome::Failed)));
        assert!(!is_delivered(Some(WaitOutcome::Unconfirmed)));
        assert!(!is_delivered(None));

        assert!(wait_outcome_error(Some(WaitOutcome::IdleStarted), "a", false).is_ok());
        assert!(wait_outcome_error(Some(WaitOutcome::QueuedAside), "a", true).is_ok());
        assert_eq!(
            wait_outcome_error(Some(WaitOutcome::Withdrawn), "a", false).unwrap_err(),
            "flight a did not take the message within 5 s: it was withdrawn and will not arrive; try again shortly, or bring it to the user"
        );
        assert_eq!(
            wait_outcome_error(Some(WaitOutcome::Withdrawn), "a", true).unwrap_err(),
            "flight a did not take the message within 5 s: it was withdrawn and will not arrive; send it to the controller instead"
        );
        assert_eq!(
            wait_outcome_error(Some(WaitOutcome::Failed), "a", false).unwrap_err(),
            "flight a's session could not take the message: not delivered; try again shortly, or bring it to the user"
        );
        assert_eq!(
            wait_outcome_error(Some(WaitOutcome::Failed), "a", true).unwrap_err(),
            "flight a's session could not take the message: not delivered; send it to the controller instead"
        );
        assert_eq!(
            wait_outcome_error(Some(WaitOutcome::Unconfirmed), "a", false).unwrap_err(),
            may_have_arrived
        );
        assert_eq!(
            wait_outcome_error(Some(WaitOutcome::Unconfirmed), "a", true).unwrap_err(),
            may_have_arrived
        );
        assert_eq!(
            wait_outcome_error(None, "a", false).unwrap_err(),
            may_have_arrived
        );
    }

    #[test]
    fn may_take_allows_same_flight_or_unlisted_same_tower_only() {
        assert!(may_take("sp1/a@t2", "sp1/a@t1", &["a", "b"]));
        assert!(may_take("sp1/a@t2", "sp1/closed@t9", &["a", "b"]));
        assert!(!may_take("sp1/a@t2", "sp1/b@t9", &["a", "b"]));
        assert!(!may_take("sp1/a@t2", "sp2/c@t9", &["a", "b"]));
    }

    #[test]
    fn extracts_terminal_after_last_at_sign() {
        assert_eq!(terminal_of_session("sp1/owl-1@t9"), Some("t9"));
        assert_eq!(terminal_of_session("sp1/a@b@t9"), Some("t9"));
        assert_eq!(terminal_of_session("controller:sp1"), None);
    }

    #[test]
    fn resolves_worktree_root_and_is_main_for_git_and_folder_flights() {
        use airport_protocol::{
            AgentId, Callsign, FlightId, FlightStatus, PlaceRef, WorkingCopyKind, WorkingCopyRecord,
        };
        use std::fs;
        let sample = |repo: &Path, folder: Option<bool>| FlightRecord {
            id: FlightId::new("fl_0000000000000001"),
            pilot_agent_id: AgentId::new("ag_0000000000000001"),
            callsign: Callsign::new("owl-1"),
            status: FlightStatus::Open,
            closed_at: None,
            title: "Task".into(),
            charter: "Ship it".into(),
            repo: PlaceRef {
                key: repo.display().to_string(),
                label: "repo".into(),
                main: repo.display().to_string(),
                folder,
            },
            effort: None,
            terminal: "t1".into(),
            launched: 0,
            copy: WorkingCopyRecord {
                kind: WorkingCopyKind::Full,
                path: repo.display().to_string(),
                branch: "wt/1".into(),
                base: "main".into(),
                subfolder: None,
            },
        };
        let base = std::env::temp_dir().join(format!("airport-fs-wt-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let repo = base.join("repo");
        let sub = repo.join("a/b");
        let wt = base.join("wt");
        let wt_sub = wt.join("pkg");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::create_dir_all(&sub).unwrap();
        fs::create_dir_all(&wt_sub).unwrap();
        fs::write(wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();

        let real_repo = real(&repo);
        let real_wt = real(&wt);
        assert_eq!(worktree_root(&sub), real_repo);
        assert_eq!(worktree_root(&wt_sub), real_wt);
        let missing = base.join("does-not-exist");
        assert_eq!(worktree_root(&missing), missing);

        let git_f = sample(&repo, None);
        assert!(is_main(&git_f, &sub));
        assert!(!is_main(&git_f, &wt_sub));
        assert_eq!(normalize_worktree(&git_f, &wt_sub), real_wt);

        // Symlinked main checkout (in both directions), trailing slash, and gone paths.
        let main_link = base.join("main-link");
        std::os::unix::fs::symlink(&repo, &main_link).unwrap();
        assert!(is_main(&git_f, &main_link));
        assert!(is_main(&git_f, Path::new(&format!("{}/", repo.display()))));
        let linked_f = sample(&main_link, None);
        assert!(is_main(&linked_f, &sub));
        let gone_a = base.join("gone-a");
        let gone_b = base.join("gone-b");
        let gone_f = sample(&gone_a, None);
        assert!(is_main(&gone_f, &gone_a));
        assert!(!is_main(&gone_f, &gone_b));
        assert!(!is_main(
            &sample(&base.join("absent/repo"), None),
            &base.join("absent/REPO")
        ));
        // Folder flights compare exact real paths rather than walking up.
        let folder_f = sample(&repo, Some(true));
        assert!(!is_main(&folder_f, &sub));
        assert!(is_main(&folder_f, &repo));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn session_state_of_parts_enforces_starting_window_boundary() {
        assert_eq!(
            session_state_of_parts(true, true, 1_000, 500_000),
            SessionState::Live
        );
        assert_eq!(
            session_state_of_parts(true, false, 1_000, 1_000 + STARTING_MS - 1),
            SessionState::Starting
        );
        assert_eq!(
            session_state_of_parts(true, false, 1_000, 1_000 + STARTING_MS),
            SessionState::Ended
        );
        assert_eq!(
            session_state_of_parts(false, true, 1_000, 2_000),
            SessionState::Ended
        );
    }
}
