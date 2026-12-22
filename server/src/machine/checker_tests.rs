use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use airport_machine::HerdrError;
use airport_machine::host::{ProcessEnv, user_shell};
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions, SystemRunner};
use serde_json::{Value, json};

use super::{CheckRequest, CheckerError, start_check};
use crate::machine::test_support::{spawn_herdr, unique_temp_dir, wire_terminal};

pub(super) struct SandboxRunner;

impl CommandRunner for SandboxRunner {
    fn run(&self, program: &str, args: &[&str], options: RunOptions<'_>) -> CommandOutput {
        self.run_with_stdin(program, args, options, &[])
    }

    fn run_with_stdin(
        &self,
        program: &str,
        args: &[&str],
        options: RunOptions<'_>,
        stdin: &[u8],
    ) -> CommandOutput {
        let mut env: Vec<(&str, String)> = options.env.to_vec();
        env.push(("GIT_CONFIG_NOSYSTEM", "1".into()));
        env.push(("GIT_CONFIG_GLOBAL", "/dev/null".into()));
        SystemRunner.run_with_stdin(
            program,
            args,
            RunOptions {
                cwd: options.cwd,
                env: &env,
                timeout: options.timeout,
            },
            stdin,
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

pub(super) fn checker_terminal(address: &str, state: &str, check_id: &str) -> Value {
    let mut v = wire_terminal(address);
    v["state"] = json!(state);
    v["labels"] = json!({"airport.role": "checker", "airport.check": check_id});
    v
}

pub(super) fn finished_terminal(
    address: &str,
    check_id: &str,
    reason: &str,
    exit_code: Option<i32>,
    signal: Option<i32>,
) -> Value {
    let mut v = checker_terminal(address, "finished", check_id);
    v["reason"] = json!(reason);
    if let Some(code) = exit_code {
        v["exit_code"] = json!(code);
    }
    if let Some(sig) = signal {
        v["signal"] = json!(sig);
    }
    v
}

#[tokio::test]
async fn start_check_rejects_invalid_inputs_including_symlink_containment_before_herdr() {
    let dir = unique_temp_dir("checker-invalid");
    let wt = dir.join("wt");
    let runs = dir.join("runs");
    fs::create_dir_all(wt.join("sub")).unwrap();
    let plain = dir.join("plain.txt");
    fs::write(&plain, "x").unwrap();
    #[cfg(unix)]
    std::os::unix::fs::symlink(wt.join("sub"), dir.join("link_into_wt")).unwrap();

    let (client, log) = spawn_herdr(&dir, |_, _| json!({"result": {}})).await;
    let mutate = |f: fn(&mut CheckRequest)| {
        let mut r = sample_request(wt.clone(), runs.clone());
        f(&mut r);
        r
    };
    let mut cases = vec![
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
    #[cfg(unix)]
    cases.push((
        "symlink into worktree",
        sample_request(wt.clone(), dir.join("link_into_wt")),
    ));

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
async fn start_check_launches_login_shell_with_ownership_labels_and_files_outside_worktree() {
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
    req.model = Some(" stub/m ".into());
    req.env.insert("CUSTOM_VAR".into(), "1".into());
    let handle = start_check(&client, &req).await.unwrap();

    assert_eq!(handle.terminal, "t42");
    assert!(handle.check_id.starts_with("run_"));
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
    assert_eq!(params["labels"]["airport.check"], handle.check_id);
    assert_eq!(params["env"]["CUSTOM_VAR"], "1");

    let argv = params["argv"].as_array().unwrap();
    assert_eq!(argv[0], user_shell(&ProcessEnv));
    assert_eq!(argv[1], "-lc");
    assert!(
        argv[2]
            .as_str()
            .unwrap()
            .starts_with("unset AIRPORT_ADMIN_TOKEN_FILE;")
    );
    assert_eq!(argv[3], "checker");
    assert_eq!(PathBuf::from(argv[6].as_str().unwrap()), handle.result_file);
    assert_eq!(argv[7], "stub/m");
    assert_eq!(argv[8], "read,bash");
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
async fn start_check_cleans_up_per_run_directory_on_rpc_failure() {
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
fn checker_shell_script_resolves_model_role_order_override_tools_and_at_prompt() {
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
            .env_clear()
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
        let schema_idx = args
            .iter()
            .position(|a| a == "--output-schema")
            .expect(label);
        assert_eq!(args[schema_idx + 1], schema.to_string_lossy(), "{label}");
        assert_eq!(args[args.len() - 2], "--", "{label}");
        assert_eq!(
            args[args.len() - 1],
            format!("@{}", prompt.display()),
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
