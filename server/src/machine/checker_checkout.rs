//! Async server wrappers and run-directory helpers for per-launch nested checker checkouts.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use airport_machine::copies::{
    CHECKER_DIR_NAME, cleanup_nested_checkouts, create_nested_checkout, ensure_local_exclude,
    remove_nested_checkout,
};
use airport_machine::launch::new_run_id;
use airport_machine::run::SystemRunner;
use airport_machine::text::prompt_line;
pub(crate) fn checkout_name(check_id: &str) -> String {
    format!("check-{check_id}")
}

pub(crate) fn checkout_path(worktree: &Path, check_id: &str) -> PathBuf {
    worktree
        .join(CHECKER_DIR_NAME)
        .join(checkout_name(check_id))
}

/// Returns every `check-<id>` directory name currently tracked under a pending `-left-` folder
/// for `plan_id` inside `<server_home>/plan-checks`.
pub(crate) fn pending_leftover_names(server_home: &Path, plan_id: i64) -> HashSet<String> {
    let mut keep = HashSet::new();
    let plan_checks = server_home.join("plan-checks");
    let prefix = format!("p{plan_id}-");
    let Ok(entries) = fs::read_dir(&plan_checks) else {
        return keep;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if !name.starts_with(&prefix) || !name.contains("-left-") {
            continue;
        }
        let Ok(children) = fs::read_dir(&path) else {
            continue;
        };
        for child in children.flatten() {
            if !child.path().is_dir() {
                continue;
            }
            if let Some(child_name) = child.file_name().to_str()
                && child_name.starts_with("check-")
                && child_name.len() > "check-".len()
            {
                keep.insert(child_name.to_string());
            }
        }
    }
    keep
}

/// Returns every `<id>` from child directories named `check-<id>` inside `run_dir`.
pub(crate) fn check_ids_in_run_dir(run_dir: &Path) -> Vec<String> {
    let mut ids = Vec::new();
    let Ok(entries) = fs::read_dir(run_dir) else {
        return ids;
    };
    for entry in entries.flatten() {
        if !entry.path().is_dir() {
            continue;
        }
        if let Some(name) = entry.file_name().to_str()
            && let Some(id) = name.strip_prefix("check-")
            && !id.is_empty()
        {
            ids.push(id.to_string());
        }
    }
    ids
}

fn warn_checkout(action: &str, err: &str) {
    eprintln!(
        "airport-server checker checkout: {action}: {}",
        prompt_line(err)
    );
}

pub(crate) fn entries(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.path())
        .collect()
}

pub(crate) fn find_disk_result(run_dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(run_dir).ok()?;
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with("check-") && entry.path().is_dir() {
            return Some(entry.path().join("result.json"));
        }
    }
    None
}

pub(crate) async fn ensure_exclude(worktree: PathBuf) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        ensure_local_exclude(&worktree, &SystemRunner).map_err(|e| e.message)
    })
    .await
    .map_err(|e| format!("exclude setup join: {e}"))?
}

pub(crate) async fn prepare_checkout(
    worktree: PathBuf,
    check_id: String,
    tree_oid: String,
    keep_names: HashSet<String>,
) -> Result<PathBuf, String> {
    cleanup_leftovers(worktree.clone(), keep_names).await;
    let name = checkout_name(&check_id);
    tokio::task::spawn_blocking(move || {
        create_nested_checkout(&worktree, &name, &tree_oid, &SystemRunner).map_err(|e| e.message)
    })
    .await
    .map_err(|e| format!("prepare checker checkout join: {e}"))?
}

pub(crate) async fn allocate_checkout(
    server_home: &Path,
    plan_id: i64,
    worktree: &Path,
    tree_oid: &str,
) -> Result<(String, PathBuf), String> {
    let check_id = new_run_id()?;
    let keep_names = pending_leftover_names(server_home, plan_id);
    let checkout_dir = prepare_checkout(
        worktree.to_path_buf(),
        check_id.clone(),
        tree_oid.to_string(),
        keep_names,
    )
    .await?;
    Ok((check_id, checkout_dir))
}

pub(crate) async fn replace_checkout(
    server_home: &Path,
    plan_id: i64,
    worktree: &Path,
    tree_oid: &str,
    old_per_run_dir: &Path,
    old_check_id: String,
    req: &mut crate::machine::checker::CheckRequest,
) -> Result<String, String> {
    let _ = fs::remove_dir_all(old_per_run_dir);
    remove_checkout(worktree.to_path_buf(), old_check_id).await;
    let (check_id, checkout_dir) =
        allocate_checkout(server_home, plan_id, worktree, tree_oid).await?;
    req.worktree = checkout_dir;
    req.check_id = Some(check_id.clone());
    Ok(check_id)
}

pub(crate) async fn remove_checkout(worktree: PathBuf, check_id: String) {
    if check_id.is_empty() {
        return;
    }
    let path = checkout_path(&worktree, &check_id);
    match tokio::task::spawn_blocking(move || {
        remove_nested_checkout(&worktree, &path, &SystemRunner).map_err(|e| e.message)
    })
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(err)) => warn_checkout("remove checker checkout warning", &err),
        Err(err) => warn_checkout("remove checker checkout join warning", &err.to_string()),
    }
}

pub(crate) async fn cleanup_leftovers(worktree: PathBuf, keep_names: HashSet<String>) {
    match tokio::task::spawn_blocking(move || {
        cleanup_nested_checkouts(&worktree, &keep_names, &SystemRunner).map_err(|e| e.message)
    })
    .await
    {
        Ok(Ok(())) => {}
        Ok(Err(err)) => warn_checkout("leftover checker checkout cleanup warning", &err),
        Err(err) => warn_checkout(
            "leftover checker checkout cleanup join warning",
            &err.to_string(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::machine::test_support::unique_temp_dir;

    #[test]
    fn pending_leftover_names_collects_only_matching_plan_left_check_dirs() {
        let home = unique_temp_dir("checker-checkout-leftovers");
        let base = home.join("plan-checks");
        fs::create_dir_all(base.join("p7-build-l1-a1-left-100/check-run_1")).unwrap();
        fs::create_dir_all(base.join("p7-build-l1-a1-left-200/check-run_2")).unwrap();
        fs::create_dir_all(base.join("p7-build-l1-a1-left-200/other")).unwrap();
        fs::write(base.join("p7-build-l1-a1-left-200/check-file"), "x").unwrap();
        fs::create_dir_all(base.join("p7-build-l1-a1/check-active")).unwrap();
        fs::create_dir_all(base.join("p70-build-l1-a1-left-100/check-other_plan")).unwrap();
        fs::create_dir_all(base.join("p8-build-l1-a1-left-100/check-plan8")).unwrap();

        let keep = pending_leftover_names(&home, 7);
        assert_eq!(
            keep,
            HashSet::from(["check-run_1".to_string(), "check-run_2".to_string()])
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn check_ids_in_run_dir_extracts_ids_from_check_subdirs_only() {
        let dir = unique_temp_dir("checker-checkout-ids");
        fs::create_dir_all(dir.join("check-abc")).unwrap();
        fs::create_dir_all(dir.join("check-def_1")).unwrap();
        fs::create_dir_all(dir.join("check-")).unwrap();
        fs::create_dir_all(dir.join("other")).unwrap();
        fs::write(dir.join("check-notdir"), "x").unwrap();

        let mut ids = check_ids_in_run_dir(&dir);
        ids.sort();
        assert_eq!(ids, vec!["abc".to_string(), "def_1".to_string()]);
        let _ = fs::remove_dir_all(&dir);
    }
    #[tokio::test]
    async fn start_check_uses_explicit_check_id_for_folder_handle_and_label() {
        use crate::machine::checker::{CheckRequest, start_check};
        use crate::machine::test_support::{spawn_herdr, wire_terminal};
        use airport_machine::host::{ProcessEnv, env_of, user_shell};
        use serde_json::json;
        use std::collections::BTreeMap;

        let dir = unique_temp_dir("checker-explicit-id");
        let wt = dir.join("wt");
        let runs = dir.join("runs");
        let bin = dir.join("bin");
        fs::create_dir_all(&wt).unwrap();
        fs::create_dir_all(&bin).unwrap();
        let fake_omp = bin.join("omp");
        fs::write(&fake_omp, "#!/bin/sh\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&fake_omp, fs::Permissions::from_mode(0o700)).unwrap();
        }

        let (client, log) = spawn_herdr(&dir, |method, _| {
            assert_eq!(method, "terminal.run");
            json!({"result": wire_terminal("t77")})
        })
        .await;
        let shell = user_shell(&ProcessEnv);
        let server_env = env_of(&[("PATH", bin.to_str().unwrap()), ("SHELL", &shell)]);
        let req = CheckRequest {
            worktree: wt,
            run_dir: runs.clone(),
            check_id: Some("valid-id".into()),
            instructions: "check the repo".into(),
            schema: json!({"type": "object"}),
            tools: vec!["read".into()],
            model: None,
            config: None,
            labels: BTreeMap::new(),
            env: BTreeMap::new(),
        };
        let handle = start_check(&client, &req, &server_env).await.unwrap();

        assert_eq!(handle.check_id, "valid-id");
        assert_eq!(
            handle.result_file,
            fs::canonicalize(&runs)
                .unwrap()
                .join("check-valid-id")
                .join("result.json")
        );
        assert!(handle.result_file.parent().unwrap().is_dir());
        let calls = log.lock().unwrap();
        assert_eq!(calls[0].1["labels"]["airport.check"], "valid-id");
        let _ = fs::remove_dir_all(&dir);
    }
}
