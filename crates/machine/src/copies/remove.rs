use super::CopyError;
use super::worktree_lock::with_repo_worktree_lock;
use super::{
    CopyContext, Git, Repo, TREE_TIMEOUT, WorkingCopy, WorkingCopyKind, first_line, folder_name,
    io_error_code, mkdir_0700, real,
};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const PATCH_DAYS: u64 = 30;
const PATCH_EXPIRY: Duration = Duration::from_secs(PATCH_DAYS * 86_400);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoveResult {
    pub line: String,
    pub kept: bool,
    pub patch_path: Option<PathBuf>,
}

fn unix_ms(now: SystemTime) -> u128 {
    now.duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

/// Returns true only when `copy_path` is a real directory (not a symlink) whose `.git` entry is a
/// regular file (not a symlink) and whose canonical path appears as a linked (non-main) working
/// tree of `place.main`.
pub(super) fn is_linked_worktree(
    ctx: &CopyContext<'_>,
    place: &Repo,
    copy_path: &Path,
) -> Result<bool, String> {
    match fs::symlink_metadata(copy_path) {
        Ok(meta) if meta.file_type().is_dir() => {}
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(e) => {
            return Err(format!(
                "cannot inspect {}: {}",
                copy_path.display(),
                io_error_code(&e)
            ));
        }
    }
    let dot_git = copy_path.join(".git");
    match fs::symlink_metadata(&dot_git) {
        Ok(meta) if meta.file_type().is_file() => {}
        Ok(_) => return Ok(false),
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(false),
        Err(e) => {
            return Err(format!(
                "cannot inspect {}: {}",
                dot_git.display(),
                io_error_code(&e)
            ));
        }
    }
    let listed = Git {
        ctx,
        dir: &place.main,
    }
    .timed(&["worktree", "list", "--porcelain"], TREE_TIMEOUT);
    if listed.code != 0 {
        return Err(format!(
            "git worktree list failed: {}",
            first_line(&listed.stderr)
        ));
    }
    let target = real(copy_path);
    if target == real(&place.main) {
        return Ok(false);
    }
    Ok(listed
        .stdout
        .lines()
        .filter_map(|l| l.strip_prefix("worktree "))
        .skip(1)
        .any(|wt| real(Path::new(wt)) == target))
}

/// Saves uncommitted work as a binary `.patch` before removing the working copy under the
/// repository worktree lock. Stops `fsmonitor--daemon` and expires patches older than
/// `PATCH_DAYS` days. Never deletes a branch.
pub fn remove_copy(ctx: &CopyContext<'_>, place: &Repo, copy: &WorkingCopy) -> RemoveResult {
    let patch_dir = ctx
        .user_home
        .join(".airport/wt")
        .join(folder_name(&place.label));
    let mut done = with_repo_worktree_lock(&place.main, || {
        save_and_remove(ctx, place, copy, &patch_dir)
    });
    let expired = expire_patches(ctx, &patch_dir);
    if expired > 0 {
        done.line.push_str(&format!(
            "; {expired} patch file(s) older than {PATCH_DAYS} days were deleted"
        ));
    }
    done
}

fn save_and_remove(
    ctx: &CopyContext<'_>,
    place: &Repo,
    copy: &WorkingCopy,
    patch_dir: &Path,
) -> RemoveResult {
    if !copy.path.exists() {
        return RemoveResult {
            line: format!(
                "Its working copy {} was gone already; its branches stay in the repository",
                copy.path.display()
            ),
            kept: false,
            patch_path: None,
        };
    }
    let stays = |why: String| RemoveResult {
        line: format!("Its working copy stays at {}: {why}", copy.path.display()),
        kept: true,
        patch_path: None,
    };
    match is_linked_worktree(ctx, place, &copy.path) {
        Ok(true) => {}
        Ok(false) => return stays("it is not a linked working copy of this repository".into()),
        Err(why) => return stays(why),
    }
    let inside = Git {
        ctx,
        dir: &copy.path,
    };
    let step = |args: &[&str]| {
        let out = inside.timed(args, TREE_TIMEOUT);
        if out.code == 0 {
            Ok(())
        } else {
            Err(format!(
                "git {} failed: {}",
                args[0],
                first_line(&out.stderr)
            ))
        }
    };
    let mut branch = inside
        .run(&["symbolic-ref", "--short", "-q", "HEAD"])
        .stdout
        .trim()
        .to_string();
    if branch.is_empty() {
        let reachable = inside.timed(
            &[
                "for-each-ref",
                "--contains",
                "HEAD",
                "refs/heads",
                "refs/remotes",
            ],
            TREE_TIMEOUT,
        );
        if reachable.code != 0 {
            return stays(format!(
                "git for-each-ref failed: {}",
                first_line(&reachable.stderr)
            ));
        }
        if reachable.stdout.trim().is_empty() {
            branch = format!("{}-head-{}", copy.branch, unix_ms(ctx.clock.now_system()));
            if let Err(why) = step(&["branch", &branch, "HEAD"]) {
                return stays(why);
            }
        }
    }
    let add_args: &[&str] = if copy.kind == WorkingCopyKind::Partial {
        &["add", "--sparse", "-A"]
    } else {
        &["add", "-A"]
    };
    if let Err(why) = step(add_args) {
        return stays(why);
    }
    let _ = mkdir_0700(patch_dir);
    let base_name = copy
        .path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "copy".into());
    let patch_file = patch_dir.join(format!("{base_name}.patch"));
    match fs::symlink_metadata(&patch_file) {
        Ok(_) => {
            return stays(format!(
                "patch file {} already exists",
                patch_file.display()
            ));
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => {
            return stays(format!(
                "cannot inspect patch file {}: {}",
                patch_file.display(),
                io_error_code(&e)
            ));
        }
    }
    // Write into a fresh sibling temp file and hard-link into place so nothing already at
    // `patch_file` (including a symlink) is ever overwritten.
    let temp = patch_dir.join(format!(
        ".{base_name}.patch.{}-{}.tmp",
        std::process::id(),
        ctx.uuid.next_uuid_v4()
    ));
    let out_arg = format!("--output={}", temp.display());
    let mut diff_args = vec!["diff", "--cached"];
    diff_args.extend_from_slice(super::BINARY_DIFF_FLAGS);
    diff_args.extend_from_slice(&[out_arg.as_str(), "HEAD"]);
    if let Err(why) = step(&diff_args) {
        let _ = fs::remove_file(&temp);
        return stays(why);
    }
    let saving = fs::metadata(&temp).map(|m| m.len() > 0).unwrap_or(false);
    if saving && let Err(e) = fs::hard_link(&temp, &patch_file) {
        let _ = fs::remove_file(&temp);
        return stays(if e.kind() == ErrorKind::AlreadyExists {
            format!("patch file {} already exists", patch_file.display())
        } else {
            format!(
                "could not save patch file {}: {}",
                patch_file.display(),
                io_error_code(&e)
            )
        });
    }
    let _ = fs::remove_file(&temp);
    let patched = if saving {
        format!(
            "; what was not committed is in {}, kept for {PATCH_DAYS} days",
            patch_file.display()
        )
    } else {
        String::new()
    };
    let ignored = inside
        .run(&["status", "--porcelain", "--ignored"])
        .stdout
        .lines()
        .filter(|l| l.starts_with("!!"))
        .count();
    let _ = inside.timed(&["fsmonitor--daemon", "stop"], TREE_TIMEOUT);
    let copy_s = copy.path.to_string_lossy();
    let removed = Git {
        ctx,
        dir: &place.main,
    }
    .timed(&["worktree", "remove", "--force", &copy_s], TREE_TIMEOUT);
    if removed.code != 0 {
        let mut res = stays(format!(
            "git worktree remove failed: {}",
            first_line(&removed.stderr)
        ));
        res.patch_path = saving.then_some(patch_file);
        return res;
    }
    let ignored_part = if ignored > 0 {
        format!("; {ignored} ignored file(s) or folder(s) went with it")
    } else {
        String::new()
    };
    let branch_part = if branch.is_empty() {
        String::new()
    } else {
        format!("; its branch {branch} stays in the repository")
    };
    RemoveResult {
        line: format!(
            "Its working copy {} was removed{branch_part}{patched}{ignored_part}",
            copy.path.display()
        ),
        kept: false,
        patch_path: saving.then_some(patch_file),
    }
}

fn expire_patches(ctx: &CopyContext<'_>, dir: &Path) -> usize {
    let now = ctx.clock.now_system();
    let Ok(entries) = fs::read_dir(dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|e| {
            let p = e.path();
            e.file_type().is_ok_and(|t| t.is_file())
                && p.extension().and_then(|x| x.to_str()) == Some("patch")
                && fs::metadata(&p)
                    .and_then(|m| m.modified())
                    .ok()
                    .and_then(|mt| now.duration_since(mt).ok())
                    .is_some_and(|age| age > PATCH_EXPIRY)
                && fs::remove_file(&p).is_ok()
        })
        .count()
}

pub fn drop_fresh(
    ctx: &CopyContext<'_>,
    place: &Repo,
    copy: &WorkingCopy,
    error: CopyError,
    still_running: bool,
) -> CopyError {
    if still_running {
        return error;
    }
    let removed = remove_copy(ctx, place, copy);
    if removed.kept {
        CopyError::new(format!("{}; {}", error.message, removed.line))
    } else {
        error
    }
}
