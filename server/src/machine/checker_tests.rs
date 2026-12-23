use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;
use std::process::Command;

use airport_machine::HerdrError;
use airport_machine::host::{ProcessEnv, env_of, user_shell};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixListener;

use super::{CheckRequest, CheckerError, start_check};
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

pub(super) fn sample_request(worktree: PathBuf, run_dir: PathBuf) -> CheckRequest {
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

pub(super) fn checker_terminal(address: &str, state: &str, role: &str, check_id: &str) -> Value {
    let mut v = wire_terminal(address);
    v["state"] = json!(state);
    v["labels"] = json!({"airport.role": role, "airport.check": check_id});
    v
}

pub(super) fn finished_terminal(
    address: &str,
    role: &str,
    check_id: &str,
    reason: &str,
    exit_code: Option<i32>,
    signal: Option<i32>,
) -> Value {
    let mut v = checker_terminal(address, "finished", role, check_id);
    v["reason"] = json!(reason);
    if let Some(code) = exit_code {
        v["exit_code"] = json!(code);
    }
    if let Some(sig) = signal {
        v["signal"] = json!(sig);
    }
    v
}

fn write_script(path: &std::path::Path, body: &str) -> PathBuf {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, body).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }
    path.to_path_buf()
}

fn write_fake_omp(bin_dir: &std::path::Path) -> PathBuf {
    write_script(
        &bin_dir.join("omp"),
        "#!/bin/sh\nif [ \"$1\" = config ] && [ \"$2\" = get ] && [ \"$3\" = modelRoles ]; then printf '%s\\n' \"$FAKE_ROLES_JSON\"; exit 0; fi\nif [ \"$PRINT_ENV\" = 1 ]; then env; exit 0; fi\nprintf '%s\\n' \"$@\"\n",
    )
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
    {
        cases.push((
            "symlink into worktree",
            sample_request(wt.clone(), dir.join("link_into_wt")),
        ));
        cases.push((
            "symlink + parent dir into worktree",
            sample_request(wt.clone(), dir.join("link_into_wt/../x")),
        ));
    }

    for (label, req) in cases {
        let err = start_check(&client, &req, &ProcessEnv)
            .await
            .expect_err(label);
        assert!(
            matches!(err, CheckerError::InvalidInput(_)),
            "{label}: {err}"
        );
    }
    assert!(log.lock().unwrap().is_empty());
    assert!(!wt.join("nested").exists());
    assert!(!wt.join("x").exists());
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn start_check_launches_login_shell_with_ownership_labels_mode_0700_and_files_outside_wt() {
    let dir = unique_temp_dir("checker-start");
    let wt = dir.join("wt");
    let runs = dir.join("runs");
    fs::create_dir_all(&wt).unwrap();

    let (client, log) = spawn_herdr(&dir, |method, _| {
        assert_eq!(method, "terminal.run");
        json!({"result": wire_terminal("t42")})
    })
    .await;

    let fake_omp = write_fake_omp(&dir.join("bin"));
    let shell = user_shell(&ProcessEnv);
    let server_env = env_of(&[
        ("PATH", fake_omp.parent().unwrap().to_str().unwrap()),
        ("SHELL", &shell),
    ]);
    let mut req = sample_request(wt.clone(), runs.clone());
    req.model = Some(" stub/m ".into());
    req.labels.insert("airport.role".into(), "flight".into());
    req.labels.insert("airport.check".into(), "forged".into());
    req.labels.insert("custom".into(), "ok".into());
    req.env.insert("CUSTOM_VAR".into(), "1".into());
    let handle = start_check(&client, &req, &server_env).await.unwrap();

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
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(handle.result_file.parent().unwrap())
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o700);
    }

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
    assert_eq!(params["labels"]["custom"], "ok");
    assert_eq!(params["env"]["CUSTOM_VAR"], "1");

    let argv = params["argv"].as_array().unwrap();
    assert_eq!(argv[0], user_shell(&ProcessEnv));
    assert_eq!(argv[1], "-lc");
    assert_eq!(argv[3], "checker");
    assert_eq!(PathBuf::from(argv[6].as_str().unwrap()), handle.result_file);
    assert_eq!(argv[7], "stub/m");
    assert_eq!(argv[8], "read,bash");
    assert_eq!(argv[9], fake_omp.to_string_lossy().as_ref());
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
async fn start_check_cleans_up_on_rpc_error_and_returns_context_on_uncertain_error() {
    let dir = unique_temp_dir("checker-spawn-err");
    let wt = dir.join("wt");
    let runs_rpc = dir.join("runs-rpc");
    let runs_proto = dir.join("runs-proto");
    fs::create_dir_all(&wt).unwrap();

    let fake_omp = write_fake_omp(&dir.join("bin"));
    let server_env = env_of(&[("PATH", fake_omp.parent().unwrap().to_str().unwrap())]);

    // Definite RPC refusal: per_run_dir is deleted.
    let (c_rpc, _) = spawn_herdr(&dir, |_, _| {
        json!({"error": {"code": -32000, "message": "spawn failed", "data": {"kind": "spawn_failed"}}})
    })
    .await;
    let err = start_check(
        &c_rpc,
        &sample_request(wt.clone(), runs_rpc.clone()),
        &server_env,
    )
    .await
    .unwrap_err();
    assert!(matches!(err, CheckerError::Herdr(HerdrError::Rpc { .. })));
    assert_eq!(fs::read_dir(&runs_rpc).unwrap().count(), 0);

    // Uncertain error after request sent (malformed reply -> Protocol): per_run_dir kept and returned.
    let sock = dir.join("bad.sock");
    let listener = UnixListener::bind(&sock).unwrap();
    tokio::spawn(async move {
        let (stream, _) = listener.accept().await.unwrap();
        let (r, mut w) = stream.into_split();
        let mut reader = BufReader::new(r);
        let mut line = String::new();
        reader.read_line(&mut line).await.unwrap();
        w.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"core\":{\"id\":\"c\",\"version\":\"1\",\"generation\":1}}}\n").await.unwrap();
        line.clear();
        reader.read_line(&mut line).await.unwrap();
        w.write_all(b"{not-json\n").await.unwrap();
    });
    let c_bad =
        airport_machine::HerdrClient::new(airport_machine::HerdrEndpoint::from_socket(sock));
    match start_check(&c_bad, &sample_request(wt, runs_proto), &server_env)
        .await
        .unwrap_err()
    {
        CheckerError::StartUncertain {
            check_id,
            per_run_dir,
            source,
        } => {
            assert!(check_id.starts_with("run_"));
            assert!(per_run_dir.is_dir());
            assert!(matches!(source, HerdrError::Protocol(_)));
        }
        other => panic!("expected StartUncertain, got {other:?}"),
    }
    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn checker_shell_script_resolves_roles_tools_special_paths_and_strips_identity_env() {
    let dir = unique_temp_dir("checker-roles");
    let fake_omp = write_fake_omp(&dir.join("bin"));
    let path_env = std::env::var("PATH").unwrap_or_default();
    let special = dir.join("dir with 'quote' and $var");
    fs::create_dir_all(&special).unwrap();

    let cases = [
        (
            "checker wins",
            dir.as_path(),
            r#"{"value":{"checker":"a","validator":"b","default":"c"}}"#,
            "",
            "read,bash",
            Some("--model=@checker"),
            Some("--tools=read,bash"),
        ),
        (
            "validator wins",
            dir.as_path(),
            r#"{"value":{"validator":"b","default":"c"}}"#,
            "",
            "read",
            Some("--model=@validator"),
            Some("--tools=read"),
        ),
        (
            "default fallback",
            dir.as_path(),
            r#"{"value":{"default":"c"}}"#,
            "",
            "",
            Some("--model=@default"),
            None,
        ),
        (
            "no roles set",
            dir.as_path(),
            r#"{"value":{}}"#,
            "",
            "",
            None,
            None,
        ),
        (
            "explicit model override",
            dir.as_path(),
            r#"{"value":{"checker":"a"}}"#,
            "stub/m",
            "read",
            Some("--model=stub/m"),
            Some("--tools=read"),
        ),
        (
            "paths with space quote and dollar",
            special.as_path(),
            r#"{"value":{}}"#,
            "",
            "read",
            None,
            Some("--tools=read"),
        ),
    ];

    for (label, base_dir, roles, explicit, tools, exp_model, exp_tools) in cases {
        let (schema, prompt, out) = (
            base_dir.join("s.json"),
            base_dir.join("p.txt"),
            base_dir.join("r.json"),
        );
        fs::write(&schema, "{}").unwrap();
        fs::write(&prompt, "check now").unwrap();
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
                fake_omp.to_str().unwrap(),
                "",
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

    // Behavioural proof: every airport identity/server var and Herdr socket var is stripped.
    let stripped = [
        "AIRPORT_ADMIN_TOKEN_FILE",
        "AIRPORT_TOKEN_FILE",
        "AIRPORT_SERVER_URL",
        "AIRPORT_SERVER_URL_FILE",
        "AIRPORT_ROLE",
        "AIRPORT_RUN_ID",
        "AIRPORT_HOME",
        "AIRPORT_SPACE",
        "AIRPORT_FLIGHT",
        "AIRPORT_REPO",
        "AIRPORT_REPO_LABEL",
        "AIRPORT_MAIN",
        "AIRPORT_FLIGHT_TITLE",
        "AIRPORT_PID",
        "AIRPORT_FUTURE_FLAG",
        "HC_SOCKET",
        "HC_SESSION",
        "HC_TERMINAL_ID",
        "HC_TERMINAL_SOCKET",
        "HC_SCOPE",
        "HC_FUTURE_FLAG",
        "HERDR_APP_HOME",
        "HERDR_SOCKET",
        "HERDR_FUTURE_FLAG",
    ];
    let env_out = dir.join("env.txt");
    let mut cmd = Command::new("sh");
    cmd.args([
        "-c",
        super::CHECKER_SHELL_SCRIPT,
        "checker",
        dir.join("s.json").to_str().unwrap(),
        dir.join("p.txt").to_str().unwrap(),
        env_out.to_str().unwrap(),
        "",
        "",
        fake_omp.to_str().unwrap(),
        "",
    ])
    .env_clear()
    .env("PATH", &path_env)
    .env("PRINT_ENV", "1")
    .env("KEEP_ME", "yes");
    for var in stripped {
        cmd.env(var, "leaked");
    }
    assert!(cmd.status().unwrap().success());
    let seen = fs::read_to_string(&env_out).unwrap();
    assert!(seen.contains("KEEP_ME=yes"), "{seen}");
    for var in stripped {
        assert!(
            !seen.lines().any(|l| l.starts_with(&format!("{var}="))),
            "{var} leaked:\n{seen}"
        );
    }
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn start_check_runs_server_resolved_omp_when_absent_from_shell_path_including_spaces() {
    let dir = unique_temp_dir("checker-omp-path");
    let wt = dir.join("wt");
    let runs = dir.join("runs");
    let nonexec_bin = dir.join("nonexec");
    let dir_bin = dir.join("dirbin");
    let omp_dir = dir.join("bin with 'spaces' and $var");
    let other_bin = dir.join("other");
    let bun_dir = dir.join("bun with 'spaces'");
    fs::create_dir_all(&wt).unwrap();
    fs::create_dir_all(&nonexec_bin).unwrap();
    fs::create_dir_all(dir_bin.join("omp")).unwrap();
    fs::write(nonexec_bin.join("omp"), "#!/bin/sh\nexit 98\n").unwrap();
    write_script(&bun_dir.join("bun"), "#!/bin/sh\nexec /bin/sh \"$@\"\n");
    write_script(
        &omp_dir.join("omp"),
        "#!/usr/bin/env bun\nif [ \"$1\" = config ] && [ \"$2\" = get ] && [ \"$3\" = modelRoles ]; then printf '%s\\n' \"$FAKE_ROLES_JSON\"; exit 0; fi\nprintf '%s\\n' \"$@\"\n",
    );
    write_script(&other_bin.join("omp"), "#!/bin/sh\nexit 99\n");

    // Express omp_dir as a relative PATH entry to verify relative server PATH resolution too.
    let cwd = std::env::current_dir().unwrap();
    let mut rel_omp_dir = PathBuf::new();
    for _ in 0..cwd.components().count() {
        rel_omp_dir.push("..");
    }
    rel_omp_dir.push(omp_dir.strip_prefix("/").unwrap());
    let path_var = std::env::join_paths([
        nonexec_bin.as_path(),
        dir_bin.as_path(),
        rel_omp_dir.as_path(),
        other_bin.as_path(),
        bun_dir.as_path(),
    ])
    .unwrap();

    let (client, log) = spawn_herdr(&dir, |method, _| {
        assert_eq!(method, "terminal.run");
        json!({"result": wire_terminal("t99")})
    })
    .await;
    let server_env = env_of(&[("PATH", path_var.to_str().unwrap()), ("SHELL", "/bin/sh")]);
    let handle = start_check(&client, &sample_request(wt, runs), &server_env)
        .await
        .unwrap();

    let argv: Vec<String> = log.lock().unwrap()[0].1["argv"]
        .as_array()
        .unwrap()
        .iter()
        .map(|v| v.as_str().unwrap().to_string())
        .collect();
    assert!(PathBuf::from(&argv[9]).is_absolute(), "{}", argv[9]);

    // Execute the exact command Herdr would run, with both omp and bun absent from the shell's PATH.
    let out = Command::new(&argv[0])
        .args(&argv[1..])
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("FAKE_ROLES_JSON", r#"{"value":{"checker":"a"}}"#)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "checker shell failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let args: Vec<String> = fs::read_to_string(&handle.result_file)
        .unwrap()
        .lines()
        .map(String::from)
        .collect();
    assert!(args.iter().any(|a| a == "--model=@checker"), "{args:?}");
    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn start_check_fails_plainly_when_omp_is_not_on_server_path() {
    let dir = unique_temp_dir("checker-no-omp");
    let wt = dir.join("wt");
    let runs = dir.join("runs");
    let empty_bin = dir.join("empty-bin");
    let nonexec_bin = dir.join("nonexec-bin");
    let dir_bin = dir.join("dir-bin");
    fs::create_dir_all(&wt).unwrap();
    fs::create_dir_all(&empty_bin).unwrap();
    fs::create_dir_all(&nonexec_bin).unwrap();
    fs::create_dir_all(dir_bin.join("omp")).unwrap();
    fs::write(nonexec_bin.join("omp"), "#!/bin/sh\n").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(nonexec_bin.join("omp"), fs::Permissions::from_mode(0o644)).unwrap();
    }

    let (client, log) = spawn_herdr(&dir, |_, _| json!({"result": wire_terminal("t1")})).await;
    let cases = [
        ("PATH unset", env_of(&[])),
        (
            "empty dir",
            env_of(&[("PATH", empty_bin.to_str().unwrap())]),
        ),
        (
            "non-executable omp",
            env_of(&[("PATH", nonexec_bin.to_str().unwrap())]),
        ),
        (
            "directory named omp",
            env_of(&[("PATH", dir_bin.to_str().unwrap())]),
        ),
    ];
    for (label, server_env) in cases {
        let err = start_check(
            &client,
            &sample_request(wt.clone(), runs.clone()),
            &server_env,
        )
        .await
        .expect_err(label);
        assert!(matches!(err, CheckerError::OmpNotFound), "{label}: {err:?}");
        let msg = err.to_string();
        assert!(
            msg.contains("omp") && msg.contains("PATH"),
            "{label}: {msg}"
        );
        assert!(
            !msg.contains(dir.to_string_lossy().as_ref()),
            "{label}: {msg}"
        );
    }
    assert!(fs::read_dir(&runs).is_ok_and(|d| d.count() == 0) || !runs.exists());
    assert!(log.lock().unwrap().is_empty());
    let _ = fs::remove_dir_all(&dir);
}
