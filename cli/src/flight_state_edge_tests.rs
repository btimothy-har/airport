use super::*;
use crate::test_support::FakeClock;
use airport_machine::flight_state::is_main;
use airport_machine::run::{CommandOutput, RunOptions};
use std::collections::HashMap;
use std::fs;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

fn info(state: &str, status: Option<&str>) -> TerminalInfo {
    TerminalInfo {
        state: state.into(),
        status: status.map(String::from),
    }
}

#[test]
fn session_state_matches_exact_address_case_and_treats_empty_status_as_live() {
    let live = HashMap::from([
        ("t1".into(), info("live", Some("idle"))),
        ("t10".into(), info("live", Some("working"))),
        ("t-empty".into(), info("live", Some(""))),
    ]);
    let clock = FakeClock::new(200_000);

    for (label, addr, expected) in [
        ("exact match", "t1", SessionState::Live),
        ("exact longer id", "t10", SessionState::Live),
        ("uppercase mismatch", "T1", SessionState::Ended),
        ("prefix does not match t10", "t100", SessionState::Ended),
        ("short prefix does not match t1", "t", SessionState::Ended),
        (
            "empty string status still counts as live agent",
            "t-empty",
            SessionState::Live,
        ),
    ] {
        assert_eq!(
            session_state_of(addr, 1_000, &live, &clock),
            expected,
            "{label}"
        );
    }
}

#[test]
fn end_terminal_accepts_not_found_and_timeout_reply_but_fails_on_finished_error() {
    struct Scripted {
        calls: Mutex<Vec<Vec<String>>>,
        replies: HashMap<&'static str, (i32, &'static str)>,
    }
    impl CommandRunner for Scripted {
        fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
            let row = std::iter::once(prog)
                .chain(args.iter().copied())
                .map(String::from)
                .collect();
            self.calls.lock().unwrap().push(row);
            let (code, stdout) = self.replies[args[0]];
            CommandOutput {
                code,
                stdout: stdout.into(),
                stderr: String::new(),
            }
        }
    }

    let ok = (0, r#"{"ok":true}"#);
    let nf = (1, r#"{"error":{"kind":"not_found","message":"gone"}}"#);
    let fin = (
        1,
        r#"{"error":{"kind":"finished","message":"already finished"}}"#,
    );
    let wait_timeout_ok = (0, r#"{"reason":"timeout"}"#);

    type Reply = (i32, &'static str);
    let cases: &[(&str, Reply, Reply, Reply, Option<&str>)] = &[
        ("not_found on kill", nf, ok, ok, None),
        ("not_found on wait", ok, nf, ok, None),
        ("not_found on rm", ok, ok, nf, None),
        ("not_found on all three", nf, nf, nf, None),
        (
            "successful wait reply with reason timeout is ok",
            ok,
            wait_timeout_ok,
            ok,
            None,
        ),
        (
            "finished error on kill is a failure",
            fin,
            ok,
            ok,
            Some("hc kill failed: already finished"),
        ),
        (
            "finished error on wait is a failure",
            ok,
            fin,
            ok,
            Some("hc wait failed: already finished"),
        ),
        (
            "finished error on rm is a failure",
            ok,
            ok,
            fin,
            Some("hc rm failed: already finished"),
        ),
    ];

    for (label, k, w, r, expected) in cases {
        let runner = Scripted {
            calls: Mutex::new(Vec::new()),
            replies: HashMap::from([("kill", *k), ("wait", *w), ("rm", *r)]),
        };
        assert_eq!(end_terminal(&runner, "t9").as_deref(), *expected, "{label}");
        let cmds: Vec<Vec<String>> = runner.calls.lock().unwrap().clone();
        assert_eq!(
            cmds,
            vec![
                vec!["hc", "kill", "--json", "t9"],
                vec!["hc", "wait", "t9", "--timeout", "5", "--json"],
                vec!["hc", "rm", "--json", "t9"],
            ],
            "{label}: all three steps must run in order"
        );
    }
}

#[test]
fn is_main_handles_symlinked_main_nested_worktree_and_missing_paths() {
    let n = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let base = std::env::temp_dir().join(format!("airport-fs-edge-{}-{n}", std::process::id()));
    let repo = base.join("repo");
    let wt = base.join("wt");
    let wt_nested = wt.join("deep/sub");
    fs::create_dir_all(repo.join(".git")).unwrap();
    fs::create_dir_all(&wt_nested).unwrap();
    fs::write(wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();

    #[cfg(unix)]
    let repo_link = {
        let link = base.join("repo-link");
        std::os::unix::fs::symlink(&repo, &link).unwrap();
        link
    };

    let make_flight = |main: &Path| -> FlightRecord {
        serde_json::from_value(serde_json::json!({
            "id": "owl-1", "title": "Fix", "charter": "Do",
            "repo": {"key": main.display().to_string(), "label": "alpha", "main": main.display().to_string()},
            "effort": null, "terminal": "t1", "launched": 1000,
            "copy": {"kind": "full", "path": wt.display().to_string(), "branch": "wt/1", "base": "refs/heads/main"}
        }))
        .unwrap()
    };

    let f = make_flight(&repo);
    #[cfg(unix)]
    {
        assert!(is_main(&f, &repo_link));
        assert!(is_main(&make_flight(&repo_link), &repo));
    }
    assert!(!is_main(&f, &wt_nested));

    // Gone folders are compared as exact text.
    let gone_a = base.join("gone-a");
    let gone_b = base.join("gone-b");
    let f_gone = make_flight(&gone_a);
    assert!(is_main(&f_gone, &gone_a));
    assert!(!is_main(&f_gone, &gone_b));

    let _ = fs::remove_dir_all(&base);
}
