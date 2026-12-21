//! Git repository and plain-folder place discovery.

use crate::run::{CommandOutput, CommandRunner, RunOptions};
use airport_protocol::PlaceRef;
use regex::Regex;
use std::path::Path;
use std::sync::LazyLock;
use std::{fs, io};

static NOT_A_GIT_REPO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)not a git repository \(or any (of the parent directories|parent up to mount point)",
    )
    .expect("valid NOT_A_GIT_REPO")
});
pub fn path_label(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| path.display().to_string())
}

fn git_cannot_read(cwd: &Path, result: &CommandOutput) -> String {
    let first = result
        .stderr
        .trim()
        .lines()
        .next()
        .filter(|s| !s.is_empty())
        .map(String::from)
        .unwrap_or_else(|| format!("it ended with {}", result.code));
    format!("git cannot read {}: {first}", cwd.display())
}

fn is_missing_dir_error(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::NotFound | io::ErrorKind::PermissionDenied
    ) || matches!(
        err.raw_os_error(),
        Some(libc::ENOTDIR | libc::ELOOP | libc::ENAMETOOLONG | libc::EACCES | libc::EPERM)
    )
}

/// The place `cwd` is in: the git repository named by its main checkout, else the folder itself
/// labelled `~` when it is `user_home`.
/// Returns `Ok(None)` when `cwd` is missing, not a directory, or a bare repository.
pub fn repo_for(
    cwd: &Path,
    runner: &dyn CommandRunner,
    user_home: &Path,
) -> Result<Option<PlaceRef>, String> {
    let meta = match fs::metadata(cwd) {
        Ok(m) => m,
        Err(err) if is_missing_dir_error(&err) => return Ok(None),
        Err(err) => return Err(err.to_string()),
    };
    if !meta.is_dir() {
        return Ok(None);
    }

    let c_locale = [("LC_ALL", "C".to_string())];
    let common = runner.run(
        "git",
        &["rev-parse", "--git-common-dir"],
        RunOptions {
            cwd: Some(cwd),
            env: &c_locale,
            ..RunOptions::default()
        },
    );
    if common.code != 0 {
        if common.stderr.contains("cannot use bare repository") {
            return Ok(None);
        }
        if !NOT_A_GIT_REPO.is_match(&common.stderr) {
            return Err(git_cannot_read(cwd, &common));
        }
        let real = fs::canonicalize(cwd).map_err(|e| e.to_string())?;
        let home_real = fs::canonicalize(user_home).ok();
        let label = if home_real.as_deref() == Some(real.as_path()) {
            "~".to_string()
        } else {
            path_label(&real)
        };
        let main = real.display().to_string();
        return Ok(Some(PlaceRef {
            key: format!("folder:{main}"),
            label,
            main,
            folder: Some(true),
        }));
    }

    let list = runner.run(
        "git",
        &["worktree", "list", "--porcelain"],
        RunOptions {
            cwd: Some(cwd),
            ..RunOptions::default()
        },
    );
    if list.code != 0 {
        return Err(git_cannot_read(cwd, &list));
    }
    let first = list.stdout.split("\n\n").next().unwrap_or("");
    let main = first
        .lines()
        .find_map(|line| line.strip_prefix("worktree "))
        .filter(|s| !s.is_empty());
    let is_bare = first.lines().any(|line| line == "bare");
    let Some(main) = main.filter(|_| !is_bare) else {
        return Ok(None);
    };
    let common_dir = cwd.join(common.stdout.trim());
    let key = fs::canonicalize(&common_dir)
        .map_err(|e| e.to_string())?
        .display()
        .to_string();
    Ok(Some(PlaceRef {
        key,
        label: path_label(Path::new(main)),
        main: main.to_string(),
        folder: None,
    }))
}

pub fn server_plain_place_text(dir: &Path) -> String {
    format!(
        "{} is plain omp, not an airport: it is not in a git repository with a main checkout. Put it in a git repository to make it one.",
        dir.display()
    )
}
