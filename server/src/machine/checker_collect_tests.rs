use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use airport_machine::host::ProcessEnv;
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions, SystemRunner};
use airport_machine::{HerdrClient, HerdrEndpoint, HerdrError};
use serde_json::json;

use super::tests::{checker_terminal, finished_terminal, sample_request};
use super::{
    CheckHandle, CheckOutcome, CheckerError, changed_files, collect_check, snapshot_worktree,
    start_check,
};
use crate::machine::test_support::{spawn_herdr, unique_temp_dir};

pub(super) struct SandboxRunner;

impl CommandRunner for SandboxRunner {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        let mut env: Vec<(&str, String)> = options.env.to_vec();
        env.push(("GIT_CONFIG_NOSYSTEM", "1".into()));
        env.push(("GIT_CONFIG_GLOBAL", "/dev/null".into()));
        SystemRunner.run(
            program,
            args,
            RunOptions {
                cwd: options.cwd,
                env: &env,
                timeout: options.timeout,
                stdin_file: options.stdin_file,
            },
        )
    }
}

pub(super) fn run_sandbox_git(repo: &Path, args: &[&str]) -> String {
    let path_env = std::env::var("PATH").unwrap_or_default();
    let out = Command::new("git")
        .args(args)
        .current_dir(repo)
        .env_clear()
        .env("PATH", path_env)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_AUTHOR_NAME", "Test")
        .env("GIT_AUTHOR_EMAIL", "test@example.com")
        .env("GIT_COMMITTER_NAME", "Test")
        .env("GIT_COMMITTER_EMAIL", "test@example.com")
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

#[tokio::test]
async fn collect_check_handles_live_starting_label_mismatches_and_valid_report() {
    let dir = unique_temp_dir("checker-collect-ok");
    for sub in [
        "live",
        "starting",
        "bad_id",
        "bad_role",
        "ok",
        "rm_not_found",
    ] {
        fs::create_dir_all(dir.join(sub)).unwrap();
    }

    // Live and Other("starting") -> Running, zero terminal.rm.
    for (sub, state) in [("live", "live"), ("starting", "starting")] {
        let state = state.to_string();
        let (c, log) = spawn_herdr(
            &dir.join(sub),
            move |_, _| json!({"result": checker_terminal("t1", &state, "checker", "cid")}),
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

    // Mismatched check id OR mismatched role label -> Failed without reading or removing.
    for (sub, role, cid) in [
        ("bad_id", "checker", "other"),
        ("bad_role", "flight", "cid"),
    ] {
        let (c, log) = spawn_herdr(
            &dir.join(sub),
            move |_, _| json!({"result": finished_terminal("t1", role, cid, "exited", Some(0), None)}),
        )
        .await;
        let h = CheckHandle {
            terminal: "t1".into(),
            result_file: dir.join("r.json"),
            check_id: "cid".into(),
        };
        assert!(
            matches!(collect_check(&c, &h).await.unwrap(), CheckOutcome::Failed { exit_code: None, ref reason } if reason.contains("mismatch")),
            "{sub}"
        );
        assert_eq!(
            log.lock()
                .unwrap()
                .iter()
                .map(|(m, _)| m.as_str())
                .collect::<Vec<_>>(),
            vec!["terminal.get"],
            "{sub}"
        );
    }

    // Valid report with normal rm AND with rm answering not_found -> Report.
    let r_ok = dir.join("r_ok.json");
    fs::write(&r_ok, "{\"verdict\":\"pass\",\"summary\":\"ok\"}\n").unwrap();
    for (sub, rm_not_found) in [("ok", false), ("rm_not_found", true)] {
        let (c, log) = spawn_herdr(&dir.join(sub), move |m, _| match m {
            "terminal.get" => json!({"result": finished_terminal("t2", "checker", "cid", "exited", Some(0), None)}),
            "terminal.rm" if rm_not_found => {
                json!({"error": {"code": -32000, "message": "not found", "data": {"kind": "not_found"}}})
            }
            "terminal.rm" => json!({"result": {"removed": "t2"}}),
            other => panic!("unexpected {other}"),
        })
        .await;
        assert_eq!(
            collect_check(
                &c,
                &CheckHandle {
                    terminal: "t2".into(),
                    result_file: r_ok.clone(),
                    check_id: "cid".into()
                }
            )
            .await
            .unwrap(),
            CheckOutcome::Report(json!({"verdict": "pass", "summary": "ok"})),
            "{sub}"
        );
        assert_eq!(
            log.lock()
                .unwrap()
                .iter()
                .map(|(m, _)| m.as_str())
                .collect::<Vec<_>>(),
            vec!["terminal.get", "terminal.rm"],
            "{sub}"
        );
    }
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn collect_check_handles_failure_scenarios_in_one_table() {
    let dir = unique_temp_dir("checker-fail-table");
    let valid_json = "{\"verdict\":\"pass\",\"summary\":\"stale\"}";
    let too_large = json!({ "summary": "x".repeat(256 * 1024) }).to_string();
    let long_tail = format!("Working...\n{}<hc>TAIL_END_MARKER", "x".repeat(350));

    struct FailCase<'a> {
        label: &'a str,
        fin_reason: &'a str,
        exit_code: Option<i32>,
        signal: Option<i32>,
        file_content: Option<&'a str>,
        term_text: String,
        must_contain: &'a [&'a str],
        must_not_contain: &'a [&'a str],
        max_len: Option<usize>,
    }

    let cases = [
        FailCase {
            label: "exit4_scrubbed_tail",
            fin_reason: "exited",
            exit_code: Some(4),
            signal: None,
            file_content: Some(valid_json),
            term_text: long_tail,
            must_contain: &["exit 4", "TAIL_END_MARKER"],
            must_not_contain: &["Working...", "<hc>"],
            max_len: Some(340),
        },
        FailCase {
            label: "killed_signal9",
            fin_reason: "killed",
            exit_code: None,
            signal: Some(9),
            file_content: Some(valid_json),
            term_text: String::new(),
            must_contain: &["signal 9"],
            must_not_contain: &[],
            max_len: None,
        },
        FailCase {
            label: "server_stop",
            fin_reason: "server_stop",
            exit_code: None,
            signal: None,
            file_content: Some(valid_json),
            term_text: String::new(),
            must_contain: &["ServerStop"],
            must_not_contain: &[],
            max_len: None,
        },
        FailCase {
            label: "missing_file_with_tail",
            fin_reason: "exited",
            exit_code: Some(0),
            signal: None,
            file_content: None,
            term_text: "Working...\nError: disk full".into(),
            must_contain: &["no result file", "disk full"],
            must_not_contain: &["Working..."],
            max_len: None,
        },
        FailCase {
            label: "empty_file",
            fin_reason: "exited",
            exit_code: Some(0),
            signal: None,
            file_content: Some("   \n"),
            term_text: String::new(),
            must_contain: &["empty result file"],
            must_not_contain: &[],
            max_len: None,
        },
        FailCase {
            label: "unreadable_json",
            fin_reason: "exited",
            exit_code: Some(0),
            signal: None,
            file_content: Some("{not json"),
            term_text: String::new(),
            must_contain: &["unreadable JSON"],
            must_not_contain: &[],
            max_len: None,
        },
        FailCase {
            label: "report_too_large",
            fin_reason: "exited",
            exit_code: Some(0),
            signal: None,
            file_content: Some(&too_large),
            term_text: String::new(),
            must_contain: &["over 256 KB"],
            must_not_contain: &[],
            max_len: None,
        },
    ];

    for case in cases {
        let sub = dir.join(case.label);
        fs::create_dir_all(&sub).unwrap();
        let rf = sub.join("result.json");
        if let Some(content) = case.file_content {
            fs::write(&rf, content).unwrap();
        }
        let fin = finished_terminal(
            "t5",
            "checker",
            "cid",
            case.fin_reason,
            case.exit_code,
            case.signal,
        );
        let text = case.term_text.clone();
        let (client, log) = spawn_herdr(&sub, move |m, _| match m {
            "terminal.get" => json!({"result": fin}),
            "terminal.read" => {
                json!({"result": {"text": text, "complete": true, "how": "history", "why": null}})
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
                assert_eq!(exit_code, case.exit_code, "{}", case.label);
                for needle in case.must_contain {
                    assert!(
                        reason.contains(needle),
                        "{}: missing {needle:?} in {reason:?}",
                        case.label
                    );
                }
                for banned in case.must_not_contain {
                    assert!(
                        !reason.contains(banned),
                        "{}: unexpected {banned:?} in {reason:?}",
                        case.label
                    );
                }
                if let Some(cap) = case.max_len {
                    assert!(
                        reason.chars().count() <= cap,
                        "{}: len {} > {cap}",
                        case.label,
                        reason.chars().count()
                    );
                }
            }
            other => panic!("{}: expected Failed, got {other:?}", case.label),
        }
        assert!(
            log.lock().unwrap().iter().any(|(m, _)| m == "terminal.rm"),
            "{}",
            case.label
        );
    }

    let broken = HerdrClient::new(HerdrEndpoint::from_socket(dir.join("missing.sock")));
    let h = CheckHandle {
        terminal: "t99".into(),
        result_file: dir.join("r.json"),
        check_id: "cid".into(),
    };
    assert!(matches!(
        collect_check(&broken, &h).await.unwrap_err(),
        CheckerError::Herdr(HerdrError::Connect { .. })
    ));
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn collect_check_collects_twice_and_when_terminal_is_already_gone() {
    let dir = unique_temp_dir("checker-gone");
    let rf = dir.join("result.json");
    fs::write(&rf, "{\"verdict\":\"pass\",\"summary\":\"persisted\"}\n").unwrap();

    // First collect removes the terminal; second collect sees NotFound and still returns Report.
    let removed = Arc::new(AtomicBool::new(false));
    let removed_srv = Arc::clone(&removed);
    let (client, _) = spawn_herdr(&dir, move |m, _| match m {
        "terminal.get" if removed_srv.load(Ordering::SeqCst) => {
            json!({"error": {"code": -32000, "message": "not found", "data": {"kind": "not_found"}}})
        }
        "terminal.get" => json!({"result": finished_terminal("t7", "checker", "cid", "exited", Some(0), None)}),
        "terminal.rm" => {
            removed_srv.store(true, Ordering::SeqCst);
            json!({"result": {"removed": "t7"}})
        }
        other => panic!("unexpected {other}"),
    })
    .await;

    let handle = CheckHandle {
        terminal: "t7".into(),
        result_file: rf,
        check_id: "cid".into(),
    };
    let expected = CheckOutcome::Report(json!({"verdict": "pass", "summary": "persisted"}));
    assert_eq!(collect_check(&client, &handle).await.unwrap(), expected);
    assert_eq!(collect_check(&client, &handle).await.unwrap(), expected);

    // Terminal already gone with no result file -> Failed ("not found").
    let missing = CheckHandle {
        terminal: "t7".into(),
        result_file: dir.join("absent.json"),
        check_id: "cid".into(),
    };
    assert!(matches!(
        collect_check(&client, &missing).await.unwrap(),
        CheckOutcome::Failed { exit_code: None, ref reason } if reason.contains("not found")
    ));
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn changed_files_names_edits_reverts_and_untracked_files_against_a_dirty_baseline() {
    let dir = unique_temp_dir("checker-dirty-snap");
    let repo = dir.join("repo");
    fs::create_dir_all(&repo).unwrap();
    run_sandbox_git(&repo, &["init", "-q"]);
    fs::write(repo.join("app.txt"), "line1\n").unwrap();
    run_sandbox_git(&repo, &["add", "app.txt"]);
    run_sandbox_git(&repo, &["commit", "-q", "-m", "base"]);

    // Pilot's uncommitted work before the check starts: edited tracked file + new untracked file.
    fs::write(repo.join("app.txt"), "line1\n  pilot_line\n").unwrap();
    fs::write(repo.join("added.txt"), "new\n").unwrap();
    let before = snapshot_worktree(&repo, &SandboxRunner).unwrap();
    assert!(!before.tree.is_empty());

    let changed = || changed_files(&repo, &before, &SandboxRunner).unwrap();
    assert!(changed().is_empty());

    // Whitespace-only re-indent on an already-changed line counts.
    fs::write(repo.join("app.txt"), "line1\n    pilot_line\n").unwrap();
    assert_eq!(changed(), ["app.txt"]);

    // Restore, then revert pre-existing edit.
    fs::write(repo.join("app.txt"), "line1\n").unwrap();
    assert_eq!(changed(), ["app.txt"]);

    // Restore tracked edit, then delete untracked file.
    fs::write(repo.join("app.txt"), "line1\n  pilot_line\n").unwrap();
    fs::remove_file(repo.join("added.txt")).unwrap();
    assert_eq!(changed(), ["added.txt"]);

    // Restoring both leaves no changed file.
    fs::write(repo.join("added.txt"), "new\n").unwrap();
    assert!(changed().is_empty());

    // A renamed file is named by both its names.
    fs::rename(repo.join("app.txt"), repo.join("moved.txt")).unwrap();
    assert_eq!(changed(), ["app.txt", "moved.txt"]);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn a_check_folder_that_cannot_be_made_is_reported_without_its_path() {
    let dir = unique_temp_dir("checker-no-folder");
    let wt = dir.join("wt");
    fs::create_dir_all(&wt).unwrap();
    fs::write(dir.join("plain.txt"), "x").unwrap();
    let (client, _) = spawn_herdr(&dir, |_, _| json!({"result": {}})).await;

    let err = start_check(
        &client,
        &sample_request(wt, dir.join("plain.txt/run")),
        &ProcessEnv,
    )
    .await
    .expect_err("a file is in the way")
    .to_string();

    assert!(err.contains("cannot create the check's folder"), "{err}");
    assert!(!err.contains("plain.txt"), "{err}");
    let _ = fs::remove_dir_all(&dir);
}
