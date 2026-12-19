//! Flight session liveness classifier and terminal helpers, matching `program/flights/flight-state.ts`.

use crate::Clock;
use crate::herdr::{TerminalInfo, hc_json};
use crate::run::CommandRunner;
use std::collections::HashMap;

/// How long a terminal may run without an agent showing before its session counts as ended.
pub const STARTING_MS: i64 = 120_000;

/// Why a session's claims go back to the queue, whichever command finds it ended.
pub const SESSION_ENDED: &str = "the flight's session ended";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionState {
    Starting,
    Live,
    Ended,
}

pub fn session_state_of(
    terminal: &str,
    launched_ms: i64,
    live: &HashMap<String, TerminalInfo>,
    clock: &dyn Clock,
) -> SessionState {
    let Some(info) = live.get(terminal).filter(|i| i.state == "live") else {
        return SessionState::Ended;
    };
    if info.status.is_some() {
        SessionState::Live
    } else if clock.epoch_ms() - launched_ms < STARTING_MS {
        SessionState::Starting
    } else {
        SessionState::Ended
    }
}

/// Ends a flight's terminal. Every step runs regardless of earlier failures; returns the first
/// error other than `not_found`.
pub fn end_terminal(runner: &dyn CommandRunner, terminal: &str) -> Option<String> {
    let steps: [&[&str]; 3] = [
        &["kill", "--json", terminal],
        &["wait", terminal, "--timeout", "5", "--json"],
        &["rm", "--json", terminal],
    ];
    let mut left = None;
    for args in steps {
        if let Err(err) = hc_json::<serde_json::Value>(runner, args)
            && err.kind.as_deref() != Some("not_found")
            && left.is_none()
        {
            left = Some(err.message);
        }
    }
    left
}

/// Notice appended by `start` and `close` when an ended session had unclaimed assigned tickets.
pub fn assigned_line(ids: &[i64], closed: bool) -> Option<String> {
    if ids.is_empty() {
        return None;
    }
    let list = ids
        .iter()
        .map(|id| format!("#{id}"))
        .collect::<Vec<_>>()
        .join(", ");
    Some(if closed {
        format!("Assigned to it and not claimed: {list}: assign them to another flight")
    } else {
        format!("Assigned to its earlier session and not claimed: {list}: assign them again")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::run::{CommandOutput, RunOptions};
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    struct Fixed(i64);
    impl Clock for Fixed {
        fn now(&self) -> Instant {
            Instant::now()
        }
        fn sleep(&self, _: Duration) {}
        fn epoch_ms(&self) -> i64 {
            self.0
        }
    }

    fn info(state: &str, status: Option<&str>) -> TerminalInfo {
        TerminalInfo {
            state: state.into(),
            status: status.map(String::from),
        }
    }

    #[test]
    fn classifies_state_and_ends_terminal_and_formats_assigned_line() {
        let live = HashMap::from([
            ("t1".into(), info("live", Some("idle"))),
            ("t2".into(), info("live", None)),
            ("t3".into(), info("exited", Some("idle"))),
        ]);
        let st = |t, ms| session_state_of(t, 1000, &live, &Fixed(ms));
        assert_eq!(st("t1", 999_999), SessionState::Live);
        assert_eq!(st("t2", 120_999), SessionState::Starting);
        assert_eq!(st("t2", 121_000), SessionState::Ended);
        assert_eq!(st("t3", 1001), SessionState::Ended);
        assert_eq!(st("t4", 1001), SessionState::Ended);

        struct Rec(Mutex<Vec<String>>);
        impl CommandRunner for Rec {
            fn run(&self, _: &str, a: &[&str], _: RunOptions<'_>) -> CommandOutput {
                self.0.lock().unwrap().push(a[0].into());
                let body = match a[0] {
                    "kill" => r#"{"error":{"kind":"not_found","message":"gone"}}"#,
                    "wait" => r#"{"error":{"kind":"timeout","message":"still alive"}}"#,
                    _ => r#"{"error":{"kind":"busy","message":"locked"}}"#,
                };
                CommandOutput {
                    code: 1,
                    stdout: body.into(),
                    stderr: String::new(),
                }
            }
        }
        let rec = Rec(Mutex::new(Vec::new()));
        assert_eq!(
            end_terminal(&rec, "t9").as_deref(),
            Some("hc wait failed: still alive")
        );
        assert_eq!(*rec.0.lock().unwrap(), vec!["kill", "wait", "rm"]);
        assert_eq!(assigned_line(&[], true), None);
        assert_eq!(
            assigned_line(&[3, 7], false).as_deref(),
            Some("Assigned to its earlier session and not claimed: #3, #7: assign them again")
        );
    }
}
