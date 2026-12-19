use super::{
    CopyContext, Git, Repo, TREE_TIMEOUT, WorkingCopy, WorkingCopyKind, first_line, folder_name,
    mkdir_0700,
};
use crate::AirportError;
use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const PATCH_DAYS: u64 = 30;
const PATCH_EXPIRY: Duration = Duration::from_secs(PATCH_DAYS * 86_400);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoveResult {
    pub line: String,
    pub kept: bool,
}

fn unix_ms(now: SystemTime) -> u128 {
    now.duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

/// Removes a flight's working copy after saving uncommitted work as a binary `.patch` file,
/// stopping `fsmonitor--daemon`, and expiring patches older than `PATCH_DAYS` days. Never deletes
/// a branch.
pub fn remove_copy(ctx: &CopyContext<'_>, place: &Repo, copy: &WorkingCopy) -> RemoveResult {
    let patch_dir = ctx
        .user_home
        .join(".airport/wt")
        .join(folder_name(&place.label));
    let mut done = save_and_remove(ctx, place, copy, &patch_dir);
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
        };
    }
    let stays = |why: String| RemoveResult {
        line: format!("Its working copy stays at {}: {why}", copy.path.display()),
        kept: true,
    };
    if !copy.path.join(".git").exists() {
        return stays("it is not a git working copy".into());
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
        branch = format!("{}-head-{}", copy.branch, unix_ms(ctx.clock.now_system()));
        if let Err(why) = step(&["branch", &branch, "HEAD"]) {
            return stays(why);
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
    let out_arg = format!("--output={}", patch_file.display());
    if let Err(why) = step(&["diff", "--cached", "--binary", &out_arg, "HEAD"]) {
        return stays(why);
    }
    let saving = fs::metadata(&patch_file)
        .map(|m| m.len() > 0)
        .unwrap_or(false);
    if !saving {
        let _ = fs::remove_file(&patch_file);
    }
    let patched = if saving {
        format!(
            "; what was not committed is in {}, kept for {PATCH_DAYS} days",
            patch_file.display()
        )
    } else {
        String::new()
    };
    let ignored = inside
        .timed(&["status", "--porcelain", "--ignored"], TREE_TIMEOUT)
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
        return stays(format!(
            "git worktree remove failed: {}",
            first_line(&removed.stderr)
        ));
    }
    let ignored_part = if ignored > 0 {
        format!("; {ignored} ignored file(s) or folder(s) went with it")
    } else {
        String::new()
    };
    RemoveResult {
        line: format!(
            "Its working copy {} was removed; its branch {branch} stays in the repository{patched}{ignored_part}",
            copy.path.display()
        ),
        kept: false,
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
    error: AirportError,
    still_running: bool,
) -> AirportError {
    if still_running {
        return error;
    }
    let removed = remove_copy(ctx, place, copy);
    if removed.kept {
        AirportError::new(format!("{}; {}", error.message, removed.line))
    } else {
        error
    }
}
