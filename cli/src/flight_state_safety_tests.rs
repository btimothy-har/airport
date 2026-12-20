use super::*;
use crate::run::CommandOutput;
use crate::test_support::{FakeClock, ScriptedRunner};

fn info(state: &str, status: Option<&str>) -> TerminalInfo {
    TerminalInfo {
        state: state.into(),
        status: status.map(String::from),
    }
}

#[test]
fn session_state_matches_terminal_address_exactly_and_accepts_empty_agent_status() {
    let live = HashMap::from([
        ("t1".into(), info("live", Some("working"))),
        ("t10".into(), info("live", Some(""))),
    ]);
    let cases = [
        ("exact live match", "t1", 10_005_000, SessionState::Live),
        (
            "empty agent status still counts as live",
            "t10",
            10_005_000,
            SessionState::Live,
        ),
        (
            "leading space does not match",
            " t1",
            5_000,
            SessionState::Ended,
        ),
        (
            "trailing space does not match",
            "t1 ",
            5_000,
            SessionState::Ended,
        ),
        (
            "longer address does not match shorter listed key",
            "t100",
            5_000,
            SessionState::Ended,
        ),
        (
            "shorter address does not match longer listed key",
            "t",
            5_000,
            SessionState::Ended,
        ),
    ];
    for (label, terminal, now_ms, expected) in cases {
        assert_eq!(
            session_state_of(terminal, 5_000, &live, &FakeClock::new(now_ms)),
            expected,
            "{label}"
        );
    }

    // Separate map with only t1: t10 must not match prefix t1.
    let only_t1 = HashMap::from([("t1".into(), info("live", Some("working")))]);
    assert_eq!(
        session_state_of("t10", 5_000, &only_t1, &FakeClock::new(5_000)),
        SessionState::Ended
    );
}

#[test]
fn end_terminal_treats_finished_error_as_failure_and_timeout_wait_reply_as_ok() {
    let ok = || CommandOutput {
        code: 0,
        stdout: "{}".into(),
        stderr: String::new(),
    };
    let expected_calls = vec![
        vec!["hc", "kill", "--json", "t9"],
        vec!["hc", "wait", "t9", "--timeout", "5", "--json"],
        vec!["hc", "rm", "--json", "t9"],
    ];

    // A 'finished' error on any step (kill, wait, rm) is a failure, not ignored like not_found.
    for failing_step in ["kill", "wait", "rm"] {
        let step_owned = failing_step.to_string();
        let runner = ScriptedRunner::new(move |_, args| {
            if args[0] == step_owned {
                CommandOutput {
                    code: 1,
                    stdout: r#"{"error":{"kind":"finished","message":"already ended"}}"#.into(),
                    stderr: String::new(),
                }
            } else {
                ok()
            }
        });
        let result = end_terminal(&runner, "t9");
        assert_eq!(
            result.as_deref(),
            Some(format!("hc {failing_step} failed: already ended").as_str()),
            "finished error on {failing_step} must count as failure"
        );
        assert_eq!(*runner.0.lock().unwrap(), expected_calls);
    }

    // A successful hc wait reply with reason "timeout" is NOT a failure.
    let timeout_ok_runner = ScriptedRunner::new(move |_, args| {
        if args[0] == "wait" {
            CommandOutput {
                code: 0,
                stdout: r#"{"reason":"timeout"}"#.into(),
                stderr: String::new(),
            }
        } else {
            ok()
        }
    });
    assert_eq!(end_terminal(&timeout_ok_runner, "t9"), None);
    assert_eq!(*timeout_ok_runner.0.lock().unwrap(), expected_calls);

    // not_found on any step is ignored.
    for nf_step in ["kill", "wait", "rm"] {
        let step_owned = nf_step.to_string();
        let runner = ScriptedRunner::new(move |_, args| {
            if args[0] == step_owned {
                CommandOutput {
                    code: 1,
                    stdout: r#"{"error":{"kind":"not_found","message":"gone"}}"#.into(),
                    stderr: String::new(),
                }
            } else {
                ok()
            }
        });
        assert_eq!(
            end_terminal(&runner, "t9"),
            None,
            "not_found on {nf_step} must be skipped"
        );
    }
}
