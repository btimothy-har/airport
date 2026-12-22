use std::fs;

use airport_machine::{HerdrClient, HerdrEndpoint, HerdrError};
use serde_json::json;

use super::tests::{SandboxRunner, checker_terminal, finished_terminal, run_sandbox_git};
use super::{
    CheckHandle, CheckOutcome, CheckerError, collect_check, files_unchanged, snapshot_worktree,
};
use crate::machine::test_support::{spawn_herdr, unique_temp_dir};

#[tokio::test]
async fn collect_check_handles_live_starting_valid_nonzero_killed_and_scrubbed_tail() {
    let dir = unique_temp_dir("checker-collect");
    for sub in [
        "live", "starting", "ok", "exit4", "killed", "stopped", "foreign",
    ] {
        fs::create_dir_all(dir.join(sub)).unwrap();
    }

    // Live and Other("starting") -> Running, zero terminal.rm.
    for (sub, state) in [("live", "live"), ("starting", "starting")] {
        let state = state.to_string();
        let (c, log) = spawn_herdr(
            &dir.join(sub),
            move |_, _| json!({"result": checker_terminal("t1", &state, "cid")}),
        )
        .await;
        let h = CheckHandle {
            terminal: "t1".into(),
            result_file: dir.join("r.json"),
            check_id: "cid".into(),
        };
        assert_eq!(
            collect_check(&c, &h).await.unwrap(),
            CheckOutcome::Running,
            "{sub}"
        );
        assert_eq!(
            log.lock()
                .unwrap()
                .iter()
                .map(|(m, _)| m.as_str())
                .collect::<Vec<_>>(),
            vec!["terminal.get"]
        );
    }

    // Foreign terminal with mismatched labels -> Failed without reading or removing.
    let (c_for, log_for) = spawn_herdr(
        &dir.join("foreign"),
        |_, _| json!({"result": finished_terminal("t1", "other", "exited", Some(0), None)}),
    )
    .await;
    let h_for = CheckHandle {
        terminal: "t1".into(),
        result_file: dir.join("r.json"),
        check_id: "cid".into(),
    };
    assert!(
        matches!(collect_check(&c_for, &h_for).await.unwrap(), CheckOutcome::Failed { exit_code: None, ref reason } if reason.contains("mismatch"))
    );
    assert_eq!(
        log_for
            .lock()
            .unwrap()
            .iter()
            .map(|(m, _)| m.as_str())
            .collect::<Vec<_>>(),
        vec!["terminal.get"]
    );

    // Finished exit 0 + valid JSON -> Report + terminal.rm.
    let r_ok = dir.join("r_ok.json");
    fs::write(&r_ok, "{\"verdict\":\"pass\",\"summary\":\"ok\"}\n").unwrap();
    let (c_ok, log_ok) = spawn_herdr(&dir.join("ok"), |m, _| match m {
        "terminal.get" => {
            json!({"result": finished_terminal("t2", "cid", "exited", Some(0), None)})
        }
        "terminal.rm" => json!({"result": {"removed": "t2"}}),
        other => panic!("unexpected {other}"),
    })
    .await;
    assert_eq!(
        collect_check(
            &c_ok,
            &CheckHandle {
                terminal: "t2".into(),
                result_file: r_ok,
                check_id: "cid".into()
            }
        )
        .await
        .unwrap(),
        CheckOutcome::Report(json!({"verdict": "pass", "summary": "ok"}))
    );
    assert_eq!(
        log_ok
            .lock()
            .unwrap()
            .iter()
            .map(|(m, _)| m.as_str())
            .collect::<Vec<_>>(),
        vec!["terminal.get", "terminal.rm"]
    );

    // Exit 4 with >300 chars + Working... + tag: ignores valid file, drops Working..., scrubs and caps tail.
    let r_fail = dir.join("r_fail.json");
    fs::write(&r_fail, "{\"verdict\":\"pass\",\"summary\":\"stale\"}").unwrap();
    let long_tail = format!("Working...\n{}<hc>TAIL_END_MARKER", "x".repeat(350));
    let (c_fail, _) = spawn_herdr(&dir.join("exit4"), move |m, _| match m {
        "terminal.get" => {
            json!({"result": finished_terminal("t3", "cid", "exited", Some(4), None)})
        }
        "terminal.read" => {
            json!({"result": {"text": long_tail, "complete": true, "how": "history", "why": null}})
        }
        "terminal.rm" => json!({"result": {"removed": "t3"}}),
        other => panic!("unexpected {other}"),
    })
    .await;
    match collect_check(
        &c_fail,
        &CheckHandle {
            terminal: "t3".into(),
            result_file: r_fail.clone(),
            check_id: "cid".into(),
        },
    )
    .await
    .unwrap()
    {
        CheckOutcome::Failed { exit_code, reason } => {
            assert_eq!(exit_code, Some(4));
            assert!(
                !reason.contains("Working...")
                    && !reason.contains("<hc>")
                    && reason.ends_with("TAIL_END_MARKER"),
                "{reason}"
            );
            assert!(
                reason.chars().count() <= 340,
                "reason too long: {}",
                reason.chars().count()
            );
        }
        other => panic!("expected Failed, got {other:?}"),
    }

    // Killed (signal 9, no exit_code) and server_stop (no signal, no exit_code) ignore valid file and remove terminal.
    for (sub, fin_reason, sig, expected) in [
        ("killed", "killed", Some(9), "signal 9"),
        ("stopped", "server_stop", None, "ServerStop"),
    ] {
        let (c, log) = spawn_herdr(&dir.join(sub), move |m, _| match m {
            "terminal.get" => {
                json!({"result": finished_terminal("t4", "cid", fin_reason, None, sig)})
            }
            "terminal.read" => {
                json!({"result": {"text": "", "complete": true, "how": "history", "why": null}})
            }
            "terminal.rm" => json!({"result": {"removed": "t4"}}),
            other => panic!("unexpected {other}"),
        })
        .await;
        match collect_check(
            &c,
            &CheckHandle {
                terminal: "t4".into(),
                result_file: r_fail.clone(),
                check_id: "cid".into(),
            },
        )
        .await
        .unwrap()
        {
            CheckOutcome::Failed { exit_code, reason } => {
                assert_eq!(exit_code, None, "{sub}");
                assert!(reason.contains(expected), "{sub}: {reason}");
            }
            other => panic!("{sub}: expected Failed, got {other:?}"),
        }
        assert!(
            log.lock().unwrap().iter().any(|(m, _)| m == "terminal.rm"),
            "{sub}"
        );
    }
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn collect_check_handles_bad_result_files_not_found_and_transport_error() {
    let dir = unique_temp_dir("checker-errors");
    for (label, content, expected_sub) in [
        ("missing", None, "no result file"),
        ("empty", Some("   \n"), "empty result file"),
        ("unreadable", Some("{not json"), "unreadable JSON"),
    ] {
        let sub = dir.join(label);
        fs::create_dir_all(&sub).unwrap();
        let rf = sub.join("result.json");
        if let Some(text) = content {
            fs::write(&rf, text).unwrap();
        }
        let (client, log) = spawn_herdr(&sub, |m, _| match m {
            "terminal.get" => {
                json!({"result": finished_terminal("t5", "cid", "exited", Some(0), None)})
            }
            "terminal.read" => {
                json!({"result": {"text": "", "complete": true, "how": "history", "why": null}})
            }
            "terminal.rm" => json!({"result": {"removed": "t5"}}),
            other => panic!("unexpected {other}"),
        })
        .await;
        match collect_check(
            &client,
            &CheckHandle {
                terminal: "t5".into(),
                result_file: rf,
                check_id: "cid".into(),
            },
        )
        .await
        .unwrap()
        {
            CheckOutcome::Failed { exit_code, reason } => {
                assert_eq!(exit_code, Some(0), "{label}");
                assert!(reason.contains(expected_sub), "{label}: {reason}");
            }
            other => panic!("{label}: expected Failed, got {other:?}"),
        }
        assert!(
            log.lock().unwrap().iter().any(|(m, _)| m == "terminal.rm"),
            "{label}"
        );
    }

    fs::create_dir_all(dir.join("nf")).unwrap();
    let (c_nf, _) = spawn_herdr(&dir.join("nf"), |_, _| {
        json!({"error": {"code": -32000, "message": "not found", "data": {"kind": "not_found"}}})
    })
    .await;
    let h_nf = CheckHandle {
        terminal: "t99".into(),
        result_file: dir.join("r.json"),
        check_id: "cid".into(),
    };
    assert!(
        matches!(collect_check(&c_nf, &h_nf).await.unwrap(), CheckOutcome::Failed { exit_code: None, ref reason } if reason.contains("not found"))
    );

    let broken = HerdrClient::new(HerdrEndpoint::from_socket(dir.join("missing.sock")));
    assert!(matches!(
        collect_check(&broken, &h_nf).await.unwrap_err(),
        CheckerError::Herdr(HerdrError::Connect { .. })
    ));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn files_unchanged_compares_dirty_baseline_including_whitespace_reverts_and_untracked_files() {
    let dir = unique_temp_dir("checker-dirty-snap");
    let repo = dir.join("repo");
    fs::create_dir_all(&repo).unwrap();
    run_sandbox_git(&repo, &["init", "-q"]);
    fs::write(repo.join("app.txt"), "line1\n").unwrap();
    run_sandbox_git(&repo, &["add", "app.txt"]);
    run_sandbox_git(&repo, &["commit", "-q", "-m", "base"]);
    let base = run_sandbox_git(&repo, &["rev-parse", "HEAD"]);

    // Pilot's uncommitted work before the check starts: edited tracked file + new untracked file.
    fs::write(repo.join("app.txt"), "line1\n  pilot_line\n").unwrap();
    fs::write(repo.join("added.txt"), "new\n").unwrap();
    let before = snapshot_worktree(&repo, &base, &SandboxRunner).unwrap();
    assert!(before.patch_id.is_some());

    // Unchanged dirty tree -> true.
    assert!(files_unchanged(&repo, &before, &SandboxRunner).unwrap());

    // Whitespace-only re-indent on an already-changed line -> false (exact patch sha256 catches it).
    fs::write(repo.join("app.txt"), "line1\n    pilot_line\n").unwrap();
    assert!(!files_unchanged(&repo, &before, &SandboxRunner).unwrap());

    // Restore, then revert pre-existing edit -> false.
    fs::write(repo.join("app.txt"), "line1\n").unwrap();
    assert!(!files_unchanged(&repo, &before, &SandboxRunner).unwrap());

    // Restore tracked edit, then delete untracked file -> false.
    fs::write(repo.join("app.txt"), "line1\n  pilot_line\n").unwrap();
    fs::remove_file(repo.join("added.txt")).unwrap();
    assert!(!files_unchanged(&repo, &before, &SandboxRunner).unwrap());

    // Restoring both returns to true.
    fs::write(repo.join("added.txt"), "new\n").unwrap();
    assert!(files_unchanged(&repo, &before, &SandboxRunner).unwrap());

    let _ = fs::remove_dir_all(&dir);
}
