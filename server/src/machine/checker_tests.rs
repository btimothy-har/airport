use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::process::Command;

use airport_machine::{HerdrClient, HerdrEndpoint, HerdrError};
use serde_json::{Value, json};

use super::{CheckHandle, CheckOutcome, CheckRequest, CheckerError, collect_check, start_check};
use crate::machine::test_support::{spawn_herdr, unique_temp_dir, wire_terminal};

pub(super) fn sample_schema() -> Value {
    json!({
        "type": "object",
        "properties": {
            "verdict": {"type": "string", "enum": ["pass", "fail"]},
            "summary": {"type": "string"}
        },
        "required": ["verdict", "summary"],
        "additionalProperties": false
    })
}

fn sample_request(worktree: PathBuf, run_dir: PathBuf) -> CheckRequest {
    CheckRequest {
        worktree,
        run_dir,
        instructions: "check the repo".into(),
        schema: sample_schema(),
        tools: vec!["read".into(), "bash".into()],
        model: None,
        labels: BTreeMap::new(),
        env: BTreeMap::new(),
    }
}

fn finished_terminal(address: &str, exit_code: Option<i32>) -> Value {
    let mut v = wire_terminal(address);
    v["state"] = json!("finished");
    v["reason"] = json!("exited");
    if let Some(code) = exit_code {
        v["exit_code"] = json!(code);
    }
    v
}

#[tokio::test]
async fn start_check_rejects_invalid_inputs_before_any_herdr_call() {
    let dir = unique_temp_dir("checker-invalid");
    let wt = dir.join("wt");
    let runs = dir.join("runs");
    fs::create_dir_all(&wt).unwrap();
    let plain = dir.join("plain.txt");
    fs::write(&plain, "x").unwrap();

    let (client, log) = spawn_herdr(&dir, |_, _| json!({"result": {}})).await;
    let mutate = |f: fn(&mut CheckRequest)| {
        let mut r = sample_request(wt.clone(), runs.clone());
        f(&mut r);
        r
    };
    let cases = [
        (
            "blank instructions",
            mutate(|r| r.instructions = "  \n ".into()),
        ),
        (
            "non-object schema",
            mutate(|r| r.schema = json!(["not", "obj"])),
        ),
        (
            "missing worktree",
            sample_request(dir.join("missing"), runs.clone()),
        ),
        ("worktree is file", sample_request(plain, runs.clone())),
        (
            "run_dir equals worktree",
            sample_request(wt.clone(), wt.clone()),
        ),
        (
            "run_dir inside worktree",
            sample_request(wt.clone(), wt.join("nested/runs")),
        ),
        (
            "blank tool",
            mutate(|r| r.tools = vec!["read".into(), "".into()]),
        ),
        (
            "tool with comma",
            mutate(|r| r.tools = vec!["read,bash".into()]),
        ),
        (
            "tool with whitespace",
            mutate(|r| r.tools = vec!["read ".into()]),
        ),
        ("blank model", mutate(|r| r.model = Some("  ".into()))),
    ];

    for (label, req) in cases {
        let err = start_check(&client, &req).await.expect_err(label);
        assert!(
            matches!(err, CheckerError::InvalidInput(_)),
            "{label}: {err}"
        );
    }
    assert!(log.lock().unwrap().is_empty());
    assert!(!wt.join("nested").exists());
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn start_check_launches_parentless_terminal_with_files_outside_worktree() {
    let dir = unique_temp_dir("checker-start");
    let wt = dir.join("wt");
    let runs = dir.join("runs");
    fs::create_dir_all(&wt).unwrap();

    let (client, log) = spawn_herdr(&dir, |method, _| {
        assert_eq!(method, "terminal.run");
        json!({"result": wire_terminal("t42")})
    })
    .await;

    let mut req = sample_request(wt.clone(), runs.clone());
    req.labels.insert("airport.role".into(), "checker".into());
    req.env.insert("CUSTOM_VAR".into(), "1".into());
    let handle = start_check(&client, &req).await.unwrap();

    assert_eq!(handle.terminal, "t42");
    assert!(
        handle
            .result_file
            .starts_with(fs::canonicalize(&runs).unwrap())
    );
    assert!(
        !handle
            .result_file
            .starts_with(fs::canonicalize(&wt).unwrap())
    );

    let calls = log.lock().unwrap();
    let params = &calls[0].1;
    assert_eq!(
        params["cwd"],
        fs::canonicalize(&wt).unwrap().to_string_lossy().as_ref()
    );
    for absent in ["parent", "no_parent", "outlive_parent", "no_notify", "rm"] {
        assert!(params.get(absent).is_none(), "unexpected {absent}");
    }
    assert_eq!(params["labels"]["airport.role"], "checker");
    assert_eq!(params["env"]["CUSTOM_VAR"], "1");

    let argv = params["argv"].as_array().unwrap();
    assert_eq!(
        (&argv[0], &argv[1], &argv[3], &argv[7], &argv[8]),
        (
            &json!("sh"),
            &json!("-c"),
            &json!("checker"),
            &json!(""),
            &json!("read,bash")
        )
    );
    assert_eq!(PathBuf::from(argv[6].as_str().unwrap()), handle.result_file);
    assert_eq!(
        serde_json::from_str::<Value>(&fs::read_to_string(argv[4].as_str().unwrap()).unwrap())
            .unwrap(),
        sample_schema()
    );
    assert_eq!(
        fs::read_to_string(argv[5].as_str().unwrap()).unwrap(),
        "check the repo"
    );
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn start_check_cleans_up_per_run_directory_on_spawn_failure() {
    let dir = unique_temp_dir("checker-spawn-fail");
    let wt = dir.join("wt");
    let runs = dir.join("runs");
    fs::create_dir_all(&wt).unwrap();

    let (client, _) = spawn_herdr(&dir, |_, _| {
        json!({"error": {"code": -32000, "message": "spawn failed", "data": {"kind": "spawn_failed"}}})
    })
    .await;

    let err = start_check(&client, &sample_request(wt, runs.clone()))
        .await
        .unwrap_err();
    assert!(matches!(err, CheckerError::Herdr(HerdrError::Rpc { .. })));
    assert_eq!(fs::read_dir(&runs).unwrap().count(), 0);
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn checker_shell_script_resolves_model_role_order_override_and_tools() {
    let dir = unique_temp_dir("checker-roles");
    let bin = dir.join("bin");
    fs::create_dir_all(&bin).unwrap();
    let fake_omp = bin.join("omp");
    fs::write(
        &fake_omp,
        "#!/bin/sh\nif [ \"$1\" = config ] && [ \"$2\" = get ] && [ \"$3\" = modelRoles ]; then printf '%s\\n' \"$FAKE_ROLES_JSON\"; exit 0; fi\nprintf '%s\\n' \"$@\"\n",
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&fake_omp, fs::Permissions::from_mode(0o755)).unwrap();
    }

    let (schema, prompt, out) = (dir.join("s.json"), dir.join("p.txt"), dir.join("r.json"));
    fs::write(&schema, "{}").unwrap();
    fs::write(&prompt, "check now").unwrap();
    let path_env = format!(
        "{}:{}",
        bin.display(),
        std::env::var("PATH").unwrap_or_default()
    );

    let cases = [
        (
            "checker wins",
            r#"{"value":{"checker":"a","validator":"b","default":"c"}}"#,
            "",
            "read,bash",
            Some("--model=@checker"),
            Some("--tools=read,bash"),
        ),
        (
            "validator wins",
            r#"{"value":{"validator":"b","default":"c"}}"#,
            "",
            "read",
            Some("--model=@validator"),
            Some("--tools=read"),
        ),
        (
            "default fallback",
            r#"{"value":{"default":"c"}}"#,
            "",
            "",
            Some("--model=@default"),
            None,
        ),
        ("no roles set", r#"{"value":{}}"#, "", "", None, None),
        (
            "explicit model override",
            r#"{"value":{"checker":"a"}}"#,
            "stub/m",
            "read",
            Some("--model=stub/m"),
            Some("--tools=read"),
        ),
    ];

    for (label, roles, explicit, tools, exp_model, exp_tools) in cases {
        let _ = fs::remove_file(&out);
        let status = Command::new("sh")
            .args([
                "-c",
                super::CHECKER_SHELL_SCRIPT,
                "checker",
                schema.to_str().unwrap(),
                prompt.to_str().unwrap(),
                out.to_str().unwrap(),
                explicit,
                tools,
            ])
            .env("PATH", &path_env)
            .env("FAKE_ROLES_JSON", roles)
            .status()
            .unwrap();
        assert!(status.success(), "{label}");
        let args: Vec<String> = fs::read_to_string(&out)
            .unwrap()
            .lines()
            .map(String::from)
            .collect();
        for flag in [
            "-p",
            "--no-extensions",
            "--no-skills",
            "--no-rules",
            "--no-context-files",
            "--no-title",
            "--no-session",
            "--no-tools",
            "--output-schema-mode=strict",
        ] {
            assert!(args.iter().any(|a| a == flag), "{label}: missing {flag}");
        }
        assert_eq!(
            args.last().map(String::as_str),
            Some("check now"),
            "{label}"
        );
        assert_eq!(
            args.iter()
                .find(|a| a.starts_with("--model="))
                .map(String::as_str),
            exp_model,
            "{label}"
        );
        assert_eq!(
            args.iter()
                .find(|a| a.starts_with("--tools="))
                .map(String::as_str),
            exp_tools,
            "{label}"
        );
    }
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn collect_check_handles_running_valid_report_and_nonzero_exit() {
    let dir = unique_temp_dir("checker-collect");
    for sub in ["a", "b", "c"] {
        fs::create_dir_all(dir.join(sub)).unwrap();
    }

    // Live terminal -> Running, no terminal.rm.
    let (c_live, log_live) = spawn_herdr(
        &dir.join("a"),
        |_, _| json!({"result": wire_terminal("t1")}),
    )
    .await;
    let h1 = CheckHandle {
        terminal: "t1".into(),
        result_file: dir.join("r1.json"),
    };
    assert_eq!(
        collect_check(&c_live, &h1).await.unwrap(),
        CheckOutcome::Running
    );
    assert_eq!(
        log_live
            .lock()
            .unwrap()
            .iter()
            .map(|(m, _)| m.as_str())
            .collect::<Vec<_>>(),
        vec!["terminal.get"]
    );

    // Finished exit 0 + valid JSON -> Report + terminal.rm.
    let r2 = dir.join("r2.json");
    fs::write(&r2, "{\"verdict\":\"pass\",\"summary\":\"ok\"}\n").unwrap();
    let (c_ok, log_ok) = spawn_herdr(&dir.join("b"), |m, _| match m {
        "terminal.get" => json!({"result": finished_terminal("t2", Some(0))}),
        "terminal.rm" => json!({"result": {"removed": "t2"}}),
        other => panic!("unexpected {other}"),
    })
    .await;
    assert_eq!(
        collect_check(
            &c_ok,
            &CheckHandle {
                terminal: "t2".into(),
                result_file: r2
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

    // Non-zero exit ignores even valid JSON on disk, reads terminal output, and removes terminal.
    let r3 = dir.join("r3.json");
    fs::write(&r3, "{\"verdict\":\"pass\",\"summary\":\"stale\"}").unwrap();
    let (c_fail, log_fail) = spawn_herdr(&dir.join("c"), |m, _| match m {
        "terminal.get" => json!({"result": finished_terminal("t3", Some(4))}),
        "terminal.read" => json!({"result": {"text": "Working...\nError: schema_violation: missing summary", "complete": true, "how": "history", "why": null}}),
        "terminal.rm" => json!({"result": {"removed": "t3"}}),
        other => panic!("unexpected {other}"),
    })
    .await;
    match collect_check(
        &c_fail,
        &CheckHandle {
            terminal: "t3".into(),
            result_file: r3,
        },
    )
    .await
    .unwrap()
    {
        CheckOutcome::Failed { exit_code, reason } => {
            assert_eq!(exit_code, Some(4));
            assert!(
                reason.contains("exit 4") && reason.contains("schema_violation"),
                "{reason}"
            );
        }
        other => panic!("expected Failed, got {other:?}"),
    }
    assert_eq!(
        log_fail
            .lock()
            .unwrap()
            .iter()
            .map(|(m, _)| m.as_str())
            .collect::<Vec<_>>(),
        vec!["terminal.get", "terminal.read", "terminal.rm"]
    );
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
            "terminal.get" => json!({"result": finished_terminal("t5", Some(0))}),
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
    };
    match collect_check(&c_nf, &h_nf).await.unwrap() {
        CheckOutcome::Failed { exit_code, reason } => {
            assert_eq!(exit_code, None);
            assert!(reason.contains("not found"), "{reason}");
        }
        other => panic!("expected Failed, got {other:?}"),
    }

    let broken = HerdrClient::new(HerdrEndpoint::from_socket(dir.join("missing.sock")));
    assert!(matches!(
        collect_check(&broken, &h_nf).await.unwrap_err(),
        CheckerError::Herdr(HerdrError::Connect { .. })
    ));
    let _ = fs::remove_dir_all(&dir);
}
