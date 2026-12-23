use super::{CopyError, TREE_TIMEOUT, first_line, git_exec, io_error_code, mkdir_0700, real};
use crate::run::{CommandOutput, CommandRunner};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

pub const CHECKER_DIR_NAME: &str = ".airport-check";
pub const CHECKER_EXCLUDE_LINE: &str = "/.airport-check/";

static EXCLUDE_LOCK: Mutex<()> = Mutex::new(());

fn io_err(action: &str, path: &Path, err: &io::Error) -> CopyError {
    CopyError::new(format!(
        "{action} {}: {}",
        path.display(),
        io_error_code(err)
    ))
}

fn git_safe(
    runner: &dyn CommandRunner,
    dir: &Path,
    args: &[&str],
    timeout: Option<Duration>,
) -> CommandOutput {
    let mut full = Vec::with_capacity(args.len() + 4);
    full.extend_from_slice(&[
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
    ]);
    full.extend_from_slice(args);
    git_exec(runner, dir, &full, timeout, &[], None)
}

fn validate_name(name: &str) -> Result<(), CopyError> {
    if name.is_empty() || name == "." || name == ".." {
        return Err(CopyError::new(format!("invalid checkout name: {name:?}")));
    }
    if !name
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(CopyError::new(format!("invalid checkout name: {name:?}")));
    }
    Ok(())
}

fn normalize_path(path: &Path) -> Option<PathBuf> {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Prefix(p) => out.push(p.as_os_str()),
            Component::RootDir => out.push(comp.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    return None;
                }
            }
            Component::Normal(s) => out.push(s),
        }
    }
    Some(out)
}

fn resolve_path(path: &Path) -> Option<PathBuf> {
    let norm = normalize_path(path)?;
    if let Ok(canon) = fs::canonicalize(&norm) {
        return Some(canon);
    }
    let mut tail = Vec::new();
    let mut cur = norm.as_path();
    while fs::symlink_metadata(cur).is_err() {
        tail.push(cur.file_name()?.to_os_string());
        cur = cur.parent()?;
    }
    let mut base = fs::canonicalize(cur).ok()?;
    for seg in tail.into_iter().rev() {
        base.push(seg);
    }
    Some(base)
}

fn direct_child_checkout(worktree: &Path, checkout: &Path) -> Result<(PathBuf, String), CopyError> {
    let check_root = real(worktree).join(CHECKER_DIR_NAME);
    if let Ok(meta) = fs::symlink_metadata(&check_root)
        && meta.file_type().is_symlink()
    {
        return Err(CopyError::new(format!(
            "checker directory is a symlink: {}",
            check_root.display()
        )));
    }
    let outside = || {
        CopyError::new(format!(
            "checkout path is not inside {}: {}",
            check_root.display(),
            checkout.display()
        ))
    };
    let resolved = resolve_path(checkout).ok_or_else(outside)?;
    let rel = resolved.strip_prefix(&check_root).map_err(|_| outside())?;
    let mut comps = rel.components();
    let seg = match (comps.next(), comps.next()) {
        (Some(Component::Normal(s)), None) => s,
        _ => return Err(outside()),
    };
    let name = seg.to_str().ok_or_else(outside)?;
    validate_name(name)?;
    let name = name.to_string();
    Ok((resolved, name))
}

fn common_git_dir(worktree: &Path, runner: &dyn CommandRunner) -> Option<PathBuf> {
    let out = git_safe(
        runner,
        worktree,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        None,
    );
    if out.code != 0 {
        return None;
    }
    let trimmed = out.stdout.trim();
    (!trimmed.is_empty()).then(|| PathBuf::from(trimmed))
}

fn remove_matching_admin_dirs(
    worktree: &Path,
    target_name: Option<&str>,
    keep_names: Option<&HashSet<String>>,
    runner: &dyn CommandRunner,
) -> Result<(), CopyError> {
    let Some(common_dir) = common_git_dir(worktree, runner) else {
        return Ok(());
    };
    let worktrees_dir = common_dir.join("worktrees");
    let entries = match fs::read_dir(&worktrees_dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(io_err("read worktrees admin dir", &worktrees_dir, &e)),
    };
    let check_root = real(worktree).join(CHECKER_DIR_NAME);
    for entry in entries {
        let entry = entry.map_err(|e| io_err("iterate worktrees admin dir", &worktrees_dir, &e))?;
        let admin_dir = entry.path();
        let Ok(raw) = fs::read_to_string(admin_dir.join("gitdir")) else {
            continue;
        };
        let trimmed = raw.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            continue;
        }
        let raw_path = Path::new(trimmed);
        let full_path = if raw_path.is_relative() {
            admin_dir.join(raw_path)
        } else {
            raw_path.to_path_buf()
        };
        let Some(resolved) = resolve_path(&full_path) else {
            continue;
        };
        let Ok(rel) = resolved.strip_prefix(&check_root) else {
            continue;
        };
        let mut comps = rel.components();
        let child_name = match (comps.next(), comps.next(), comps.next()) {
            (Some(Component::Normal(name)), Some(Component::Normal(dot_git)), None)
                if dot_git == ".git" =>
            {
                name.to_string_lossy()
            }
            _ => continue,
        };
        let should_remove = if let Some(want) = target_name {
            child_name.as_ref() == want
        } else if let Some(keep) = keep_names {
            !keep.contains(child_name.as_ref())
        } else {
            false
        };
        if should_remove {
            match fs::remove_dir_all(&admin_dir) {
                Ok(()) => {}
                Err(e) if e.kind() == ErrorKind::NotFound => {}
                Err(e) => return Err(io_err("remove worktree admin dir", &admin_dir, &e)),
            }
        }
    }
    Ok(())
}

pub fn ensure_local_exclude(worktree: &Path, runner: &dyn CommandRunner) -> Result<(), CopyError> {
    let out = git_safe(
        runner,
        worktree,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "info/exclude",
        ],
        None,
    );
    if out.code != 0 {
        return Err(CopyError::new(format!(
            "git rev-parse info/exclude failed: {}",
            first_line(&out.stderr)
        )));
    }
    let exclude_str = out.stdout.trim();
    if exclude_str.is_empty() {
        return Err(CopyError::new(
            "git rev-parse info/exclude returned empty path",
        ));
    }
    let exclude_path = PathBuf::from(exclude_str);

    let _guard = EXCLUDE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(parent) = exclude_path.parent() {
        fs::create_dir_all(parent).map_err(|e| io_err("create exclude dir", parent, &e))?;
    }
    let existing = match fs::read(&exclude_path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(io_err("read", &exclude_path, &e)),
    };
    let want = CHECKER_EXCLUDE_LINE.as_bytes();
    if existing
        .split(|&b| b == b'\n')
        .any(|line| line.strip_suffix(b"\r").unwrap_or(line) == want)
    {
        return Ok(());
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&exclude_path)
        .map_err(|e| io_err("open", &exclude_path, &e))?;
    let mut buf = Vec::with_capacity(want.len() + 2);
    if !existing.is_empty() && !existing.ends_with(b"\n") {
        buf.push(b'\n');
    }
    buf.extend_from_slice(want);
    buf.push(b'\n');
    file.write_all(&buf)
        .map_err(|e| io_err("write", &exclude_path, &e))
}

pub fn create_nested_checkout(
    worktree: &Path,
    name: &str,
    tree_oid: &str,
    runner: &dyn CommandRunner,
) -> Result<PathBuf, CopyError> {
    validate_name(name)?;
    ensure_local_exclude(worktree, runner)?;

    let check_dir = worktree.join(CHECKER_DIR_NAME);
    if let Ok(meta) = fs::symlink_metadata(&check_dir)
        && (meta.file_type().is_symlink() || !meta.is_dir())
    {
        return Err(CopyError::new(format!(
            "{} is not a real directory",
            check_dir.display()
        )));
    }
    mkdir_0700(&check_dir).map_err(|e| io_err("create", &check_dir, &e))?;

    let checkout = check_dir.join(name);
    match fs::symlink_metadata(&checkout) {
        Ok(_) => {
            return Err(CopyError::new(format!(
                "nested checkout already exists: {}",
                checkout.display()
            )));
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(io_err("inspect", &checkout, &e)),
    }

    let checkout_s = checkout.to_string_lossy().into_owned();
    let added = git_safe(
        runner,
        worktree,
        &[
            "worktree",
            "add",
            "--detach",
            "--no-checkout",
            &checkout_s,
            "HEAD",
        ],
        Some(TREE_TIMEOUT),
    );
    if added.code != 0 {
        let _ = remove_nested_checkout(worktree, &checkout, runner);
        return Err(CopyError::new(format!(
            "git worktree add failed: {}",
            first_line(&added.stderr)
        )));
    }

    let populated = git_safe(
        runner,
        &checkout,
        &[
            "-c",
            "core.splitIndex=false",
            "read-tree",
            "-u",
            "--reset",
            tree_oid,
        ],
        Some(TREE_TIMEOUT),
    );
    if populated.code != 0 {
        let _ = remove_nested_checkout(worktree, &checkout, runner);
        return Err(CopyError::new(format!(
            "git read-tree failed: {}",
            first_line(&populated.stderr)
        )));
    }

    Ok(checkout)
}

pub fn remove_nested_checkout(
    worktree: &Path,
    checkout: &Path,
    runner: &dyn CommandRunner,
) -> Result<(), CopyError> {
    let (canonical_checkout, name) = direct_child_checkout(worktree, checkout)?;

    if canonical_checkout.exists() {
        let _ = git_safe(
            runner,
            &canonical_checkout,
            &["fsmonitor--daemon", "stop"],
            Some(TREE_TIMEOUT),
        );
    }

    let checkout_s = canonical_checkout.to_string_lossy().into_owned();
    let _ = git_safe(
        runner,
        worktree,
        &["worktree", "remove", "--force", &checkout_s],
        Some(TREE_TIMEOUT),
    );

    if fs::symlink_metadata(&canonical_checkout).is_ok() {
        fs::remove_dir_all(&canonical_checkout)
            .map_err(|e| io_err("remove", &canonical_checkout, &e))?;
    }

    remove_matching_admin_dirs(worktree, Some(&name), None, runner)?;
    let _ = fs::remove_dir(worktree.join(CHECKER_DIR_NAME));
    Ok(())
}

pub fn cleanup_nested_checkouts(
    worktree: &Path,
    keep_names: &HashSet<String>,
    runner: &dyn CommandRunner,
) -> Result<(), CopyError> {
    let check_dir = worktree.join(CHECKER_DIR_NAME);
    match fs::symlink_metadata(&check_dir) {
        Ok(meta) if !meta.is_dir() => {
            return Err(CopyError::new(format!(
                "{} exists and is not a directory",
                check_dir.display()
            )));
        }
        Ok(_) => {
            let entries = fs::read_dir(&check_dir).map_err(|e| io_err("read", &check_dir, &e))?;
            for entry in entries {
                let entry = entry.map_err(|e| io_err("iterate", &check_dir, &e))?;
                let fname = entry.file_name();
                let name_str = fname.to_string_lossy();
                if keep_names.contains(name_str.as_ref()) {
                    continue;
                }
                let path = entry.path();
                let ftype = entry.file_type().map_err(|e| io_err("stat", &path, &e))?;
                if ftype.is_dir() {
                    if validate_name(name_str.as_ref()).is_ok() {
                        remove_nested_checkout(worktree, &path, runner)?;
                    } else {
                        fs::remove_dir_all(&path).map_err(|e| io_err("remove", &path, &e))?;
                    }
                } else {
                    fs::remove_file(&path).map_err(|e| io_err("remove", &path, &e))?;
                }
            }
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(io_err("inspect", &check_dir, &e)),
    }

    remove_matching_admin_dirs(worktree, None, Some(keep_names), runner)?;
    let _ = fs::remove_dir(&check_dir);
    Ok(())
}

#[cfg(test)]
#[path = "nested_tests.rs"]
mod tests;
