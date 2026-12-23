use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use airport_machine::host::env_of;
use serde_json::json;

use super::tests::sample_request;
use super::{CheckerError, start_check};
use crate::machine::test_support::{spawn_herdr, unique_temp_dir, wire_terminal};

pub(super) fn write_script(path: &Path, body: &str) -> PathBuf {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, body).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
    }
    path.to_path_buf()
}

pub(super) fn write_decoy_shell_path(decoy_dir: &Path) -> String {
    write_script(
        &decoy_dir.join("omp"),
        "#!/bin/sh\necho 'shell decoy omp ran' >&2\nexit 42\n",
    );
    format!("{}:/usr/bin:/bin", decoy_dir.display())
}
#[tokio::test]
async fn start_check_passes_server_path_for_omp_and_checker_tools_including_spaces() {
    let dir = unique_temp_dir("checker-omp-path");
    let wt = dir.join("wt");
    let runs = dir.join("runs");
    let omp_dir = dir.join("bin with 'spaces' and $var");
    let tools_dir = dir.join("tools with 'spaces'");
    let shell_path = write_decoy_shell_path(&dir.join("shell-decoy"));
    fs::create_dir_all(&wt).unwrap();
    write_script(
        &tools_dir.join("repo-helper"),
        "#!/bin/sh\nprintf 'HELPER_OK\\n'\n",
    );
    write_script(
        &omp_dir.join("omp"),
        "#!/bin/sh\nif [ \"$1\" = config ] && [ \"$2\" = get ] && [ \"$3\" = modelRoles ]; then printf '%s\\n' \"$FAKE_ROLES_JSON\"; exit 0; fi\nrepo-helper\nprintf '%s\\n' \"$@\"\n",
    );
    let path_var = std::env::join_paths([omp_dir.as_path(), tools_dir.as_path()]).unwrap();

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
    // Execute the exact command Herdr would run, with a failing decoy omp on the shell's PATH.
    let out = Command::new(&argv[0])
        .args(&argv[1..])
        .env_clear()
        .env("PATH", &shell_path)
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
    assert!(args.iter().any(|a| a == "HELPER_OK"), "{args:?}");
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
        ("PATH empty", env_of(&[("PATH", "")])),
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
