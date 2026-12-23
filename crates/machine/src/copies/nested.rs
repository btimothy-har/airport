use super::{CopyError, TREE_TIMEOUT, first_line, git_exec, io_error_code, mkdir_0700};
use crate::run::CommandRunner;
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Write};
#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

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
    action: &str,
    dir: &Path,
    args: &[&str],
    stdin_file: Option<&Path>,
) -> Result<String, CopyError> {
    let mut full = Vec::with_capacity(args.len() + 4);
    full.extend_from_slice(&[
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
    ]);
    full.extend_from_slice(args);
    let out = git_exec(runner, dir, &full, Some(TREE_TIMEOUT), &[], stdin_file);
    if out.code != 0 {
        return Err(CopyError::new(format!(
            "git {action} failed: {}",
            first_line(&out.stderr)
        )));
    }
    Ok(out.stdout)
}

pub fn is_valid_checkout_name(name: &str) -> bool {
    !matches!(name, "" | "." | "..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn check_dir_exists(check_dir: &Path) -> Result<bool, CopyError> {
    match fs::symlink_metadata(check_dir) {
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_dir() => Err(CopyError::new(
            format!("{} is not a real directory", check_dir.display()),
        )),
        Ok(_) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(io_err("inspect", check_dir, &e)),
    }
}

struct PackInput(PathBuf);

impl PackInput {
    fn new(objects: &str) -> Result<Self, CopyError> {
        let mut random = [0u8; 16];
        getrandom::getrandom(&mut random)
            .map_err(|e| CopyError::new(format!("create pack input: {e}")))?;
        let id = u128::from_ne_bytes(random);
        let path = std::env::temp_dir().join(format!("airport-pack-{id:032x}"));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options
            .open(&path)
            .map_err(|e| io_err("create", &path, &e))?;
        let input = Self(path);
        let result = file.write_all(objects.as_bytes());
        drop(file);
        result.map_err(|e| io_err("write", &input.0, &e))?;
        Ok(input)
    }
}

impl Drop for PackInput {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn remove_tree_writable(root: &Path) -> Result<(), CopyError> {
    let meta = match fs::symlink_metadata(root) {
        Ok(meta) => meta,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(io_err("inspect", root, &e)),
    };
    #[cfg(unix)]
    {
        let writable = if meta.is_dir() {
            0o700
        } else if meta.is_file() {
            0o200
        } else {
            0
        };
        let mode = meta.permissions().mode();
        if mode & writable != writable {
            let _ = fs::set_permissions(root, fs::Permissions::from_mode(mode | writable));
        }
    }
    if !meta.is_dir() {
        return fs::remove_file(root).map_err(|e| io_err("remove", root, &e));
    }

    let mut first_error = None;
    match fs::read_dir(root) {
        Ok(entries) => {
            for entry in entries {
                let result = match entry {
                    Ok(entry) => remove_tree_writable(&entry.path()),
                    Err(e) => Err(io_err("iterate", root, &e)),
                };
                if let Err(e) = result {
                    first_error.get_or_insert(e);
                }
            }
        }
        Err(e) => first_error = Some(io_err("read", root, &e)),
    }
    let removed = fs::remove_dir(root).map_err(|e| io_err("remove", root, &e));
    first_error.map_or(removed, Err)
}

pub fn ensure_local_exclude(worktree: &Path, runner: &dyn CommandRunner) -> Result<(), CopyError> {
    let out = git_safe(
        runner,
        "rev-parse info/exclude",
        worktree,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-path",
            "info/exclude",
        ],
        None,
    )?;
    let exclude_str = out.trim();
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
    if !is_valid_checkout_name(name) {
        return Err(CopyError::new(format!("invalid checkout name: {name:?}")));
    }
    let check_dir = worktree.join(CHECKER_DIR_NAME);
    check_dir_exists(&check_dir)?;
    ensure_local_exclude(worktree, runner)?;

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

    let pilot_git = |action: &str, args: &[&str]| git_safe(runner, action, worktree, args, None);
    let head = pilot_git("rev-parse HEAD", &["rev-parse", "--verify", "HEAD"])?;
    let head_oid = head.trim();
    mkdir_0700(&check_dir).map_err(|e| io_err("create", &check_dir, &e))?;
    let setup = (|| {
        pilot_git(
            "clone",
            &[
                "clone",
                "-q",
                "--shared",
                "--no-checkout",
                &worktree.to_string_lossy(),
                &checkout.to_string_lossy(),
            ],
        )?;
        let checker_git =
            |action: &str, args: &[&str]| git_safe(runner, action, &checkout, args, None);
        checker_git("remove remote", &["remote", "remove", "origin"])?;
        checker_git(
            "detach HEAD",
            &["update-ref", "--no-deref", "HEAD", head_oid],
        )?;

        // Objects in the snapshot but not HEAD can be pruned from the shared store.
        let objects = pilot_git(
            "rev-list snapshot objects",
            &["rev-list", "--objects", tree_oid, &format!("^{head_oid}")],
        )?;
        if !objects.is_empty() {
            let input = PackInput::new(&objects)?;
            let pack_prefix = checkout.join(".git/objects/pack/pack");
            git_safe(
                runner,
                "pack-objects",
                worktree,
                &["pack-objects", "-q", &pack_prefix.to_string_lossy()],
                Some(&input.0),
            )?;
        }
        checker_git(
            "pin snapshot",
            &["update-ref", "refs/airport/snapshot", tree_oid],
        )?;
        checker_git(
            "read-tree",
            &[
                "-c",
                "core.splitIndex=false",
                "read-tree",
                "-u",
                "--reset",
                tree_oid,
            ],
        )
        .map(|_| ())
    })();
    if let Err(e) = setup {
        let _ = remove_nested_checkout(worktree, &checkout, runner);
        return Err(e);
    }

    Ok(checkout)
}

pub fn remove_nested_checkout(
    worktree: &Path,
    checkout: &Path,
    _runner: &dyn CommandRunner,
) -> Result<(), CopyError> {
    let check_dir = worktree.join(CHECKER_DIR_NAME);
    let exists = check_dir_exists(&check_dir)?;
    let outside = || {
        CopyError::new(format!(
            "checkout path is not a direct child of {}: {}",
            check_dir.display(),
            checkout.display()
        ))
    };
    let child = checkout.strip_prefix(&check_dir).map_err(|_| outside())?;
    let mut components = child.components();
    let (Some(Component::Normal(name)), None) = (components.next(), components.next()) else {
        return Err(outside());
    };
    if !name.to_str().is_some_and(is_valid_checkout_name) {
        return Err(outside());
    }
    if exists {
        // Join the single component to drop trailing slashes before inspecting a symlink.
        let removed = remove_tree_writable(&check_dir.join(name));
        let _ = fs::remove_dir(&check_dir);
        removed?;
    }
    Ok(())
}

pub fn cleanup_nested_checkouts(
    worktree: &Path,
    keep_names: &HashSet<String>,
    _runner: &dyn CommandRunner,
) -> Result<(), CopyError> {
    let check_dir = worktree.join(CHECKER_DIR_NAME);
    if !check_dir_exists(&check_dir)? {
        return Ok(());
    }

    let entries = fs::read_dir(&check_dir).map_err(|e| io_err("read", &check_dir, &e))?;
    let mut errors = Vec::new();
    for entry in entries {
        let result = match entry {
            Ok(entry) => {
                if entry
                    .file_name()
                    .to_str()
                    .is_some_and(|name| keep_names.contains(name))
                {
                    continue;
                }
                remove_tree_writable(&entry.path())
            }
            Err(e) => Err(io_err("iterate", &check_dir, &e)),
        };
        if let Err(e) = result {
            errors.push(e.message);
        }
    }
    let _ = fs::remove_dir(&check_dir);
    if errors.is_empty() {
        Ok(())
    } else {
        Err(CopyError::new(errors.join("; ")))
    }
}

#[cfg(test)]
#[path = "nested_tests.rs"]
mod tests;
