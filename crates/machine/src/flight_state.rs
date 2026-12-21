//! Shared flight session state, worktree normalization, session-key, and delivery wait helpers.

use crate::copies::real;
use crate::herdr::{Terminal, TerminalState};
use airport_protocol::{FlightRecord, WaitOutcome};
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

pub fn session_state_of_terminal(
    term: Option<&Terminal>,
    launched_ms: i64,
    now_ms: i64,
) -> SessionState {
    let Some(t) = term else {
        return SessionState::Ended;
    };
    session_state_of_parts(
        t.state == TerminalState::Live,
        t.status.is_some(),
        launched_ms,
        now_ms,
    )
}

/// The Git worktree root holding `dir`: walks up from `real(dir)` to the nearest folder
/// containing a `.git` entry (file or directory), else `real(dir)`. A missing path is returned
/// as given.
pub fn worktree_root(dir: &Path) -> PathBuf {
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
/// flights, exact real path for custom-command copies and folder places.
pub fn normalize_worktree(flight: &FlightRecord, dir: &Path) -> PathBuf {
    if flight.copy.custom.as_deref().is_some_and(|s| !s.is_empty())
        || flight.repo.folder == Some(true)
    {
        real(dir)
    } else {
        worktree_root(dir)
    }
}

/// Whether `dir` is inside the flight's main checkout.
pub fn is_main(flight: &FlightRecord, dir: &Path) -> bool {
    normalize_worktree(flight, dir) == real(Path::new(&flight.repo.main))
}

pub fn flight_session_key(space: &str, flight: &str, terminal: &str) -> String {
    [space, "/", flight, "@", terminal].concat()
}

pub fn flight_session_prefix(space: &str, flight: &str) -> String {
    [space, "/", flight, "@"].concat()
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

pub fn may_have_arrived_message(flight_id: &str) -> String {
    format!(
        "flight {flight_id} took the message but did not confirm it: it may have arrived; check its status before you send it again"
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
    flight_id: &str,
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
            "flight {flight_id} did not take the message within {} s: it was withdrawn and will not arrive; {tail}",
            DELIVERY_MS / 1000
        )),
        Some(WaitOutcome::Failed) => Err(format!(
            "flight {flight_id}'s session could not take the message: not delivered; {tail}"
        )),
        _ => Err(may_have_arrived_message(flight_id)),
    }
}
