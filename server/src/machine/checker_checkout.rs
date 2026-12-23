//! Async server wrappers and run-directory helpers for per-launch nested checker checkouts.

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use airport_machine::copies::{
    CHECKER_DIR_NAME, cleanup_nested_checkouts, create_nested_checkout, ensure_local_exclude,
    remove_nested_checkout,
};
use airport_machine::run::SystemRunner;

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
    let name = checkout_name(&check_id);
    tokio::task::spawn_blocking(move || {
        cleanup_nested_checkouts(&worktree, &keep_names, &SystemRunner).map_err(|e| e.message)?;
        create_nested_checkout(&worktree, &name, &tree_oid, &SystemRunner).map_err(|e| e.message)
    })
    .await
    .map_err(|e| format!("prepare checker checkout join: {e}"))?
}

pub(crate) async fn remove_checkout(worktree: PathBuf, check_id: String) {
    if check_id.is_empty() {
        return;
    }
    let path = checkout_path(&worktree, &check_id);
    let _ = tokio::task::spawn_blocking(move || {
        let _ = remove_nested_checkout(&worktree, &path, &SystemRunner);
    })
    .await;
}

pub(crate) async fn cleanup_leftovers(worktree: PathBuf, keep_names: HashSet<String>) {
    let _ = tokio::task::spawn_blocking(move || {
        let _ = cleanup_nested_checkouts(&worktree, &keep_names, &SystemRunner);
    })
    .await;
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
}
