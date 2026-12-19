use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::text::scrub;
use crate::{AirportError, Clock, Env};
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const NET_TIMEOUT: Duration = Duration::from_secs(120);
pub const TREE_TIMEOUT: Duration = Duration::from_secs(600);
pub const PATCH_DAYS: u64 = 30;
const PATCH_EXPIRY: Duration = Duration::from_secs(PATCH_DAYS * 86_400);

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Repo {
    pub main: PathBuf,
    pub label: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkingCopyKind {
    Full,
    Partial,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkingCopy {
    pub kind: WorkingCopyKind,
    pub path: PathBuf,
    pub branch: String,
    pub base: String,
    pub subfolder: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemoveResult {
    pub line: String,
    pub kept: bool,
}

pub trait UuidGen: Send + Sync {
    fn next_uuid_v4(&self) -> String;
}

pub struct RandomUuid;

impl UuidGen for RandomUuid {
    fn next_uuid_v4(&self) -> String {
        let mut b = [0u8; 16];
        getrandom::getrandom(&mut b).expect("getrandom");
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        let hex: String = b.iter().map(|byte| format!("{byte:02x}")).collect();
        format!(
            "{}-{}-{}-{}-{}",
            &hex[0..8],
            &hex[8..12],
            &hex[12..16],
            &hex[16..20],
            &hex[20..32]
        )
    }
}

pub struct CopyContext<'a> {
    pub runner: &'a dyn CommandRunner,
    pub env: &'a dyn Env,
    pub clock: &'a dyn Clock,
    pub uuid: &'a dyn UuidGen,
    pub user_home: PathBuf,
    pub shell: String,
}

pub(crate) fn first_line(text: &str) -> String {
    let lines: Vec<&str> = text.trim().split('\n').collect();
    let chosen = lines
        .iter()
        .copied()
        .find(|l| l.starts_with("fatal:") || l.starts_with("error:"))
        .or_else(|| lines.first().copied())
        .unwrap_or("");
    scrub(chosen).chars().take(200).collect()
}

pub(crate) fn real(target: &Path) -> PathBuf {
    fs::canonicalize(target).unwrap_or_else(|_| target.to_path_buf())
}

pub(crate) fn folder_name(label: &str) -> String {
    let mut out = String::with_capacity(label.len());
    let mut in_bad = false;
    for c in label.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
            out.push(c);
            in_bad = false;
        } else if !in_bad {
            out.push('-');
            in_bad = true;
        }
    }
    let trimmed = out.trim_start_matches(['.', '-']);
    if trimmed.is_empty() {
        "place".into()
    } else {
        trimmed.into()
    }
}

pub(crate) fn mkdir_0700(dir: &Path) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
    }
    #[cfg(not(unix))]
    fs::create_dir_all(dir)
}

pub(crate) fn stamp_of(now: SystemTime) -> String {
    let secs = now
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or_else(|e| -(e.duration().as_secs() as i64));
    #[cfg(unix)]
    {
        let t = secs as libc::time_t;
        let mut tm: libc::tm = unsafe { std::mem::zeroed() };
        if unsafe { !libc::localtime_r(&t, &mut tm).is_null() } {
            return format!(
                "{:04}{:02}{:02}-{:02}{:02}{:02}",
                tm.tm_year + 1900,
                tm.tm_mon + 1,
                tm.tm_mday,
                tm.tm_hour,
                tm.tm_min,
                tm.tm_sec
            );
        }
    }
    format!("19700101-{:06}", secs.unsigned_abs() % 86_400)
}

fn unix_ms(now: SystemTime) -> u128 {
    now.duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

pub(crate) struct Git<'a> {
    pub(crate) ctx: &'a CopyContext<'a>,
    pub(crate) dir: &'a Path,
}

impl<'a> Git<'a> {
    pub(crate) fn run(&self, args: &[&str]) -> CommandOutput {
        self.exec(args, None, &[])
    }
    pub(crate) fn timed(&self, args: &[&str], timeout: Duration) -> CommandOutput {
        self.exec(args, Some(timeout), &[])
    }
    pub(crate) fn exec(
        &self,
        args: &[&str],
        timeout: Option<Duration>,
        extra_env: &[(&str, String)],
    ) -> CommandOutput {
        let dir_s = self.dir.to_string_lossy();
        let mut full = Vec::with_capacity(args.len() + 2);
        full.extend_from_slice(&["-C", dir_s.as_ref()]);
        full.extend_from_slice(args);
        let mut env = Vec::with_capacity(extra_env.len() + 1);
        env.push(("LC_ALL", "C".into()));
        env.extend_from_slice(extra_env);
        self.ctx.runner.run(
            "git",
            &full,
            RunOptions {
                cwd: None,
                env: &env,
                timeout,
            },
        )
    }
}

/// Relative POSIX path of `target` strictly inside `root`, or `None` when equal or outside.
pub fn subfolder_of(root: &Path, target: &Path) -> Option<String> {
    let rel = real(target).strip_prefix(real(root)).ok()?.to_path_buf();
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(s) => parts.push(s.to_string_lossy().into_owned()),
            _ => return None,
        }
    }
    (!parts.is_empty()).then(|| parts.join("/"))
}

pub(crate) fn start_point(ctx: &CopyContext<'_>, place: &Repo) -> Result<String, AirportError> {
    let git = Git {
        ctx,
        dir: &place.main,
    };
    if git.run(&["remote", "get-url", "origin"]).code != 0 {
        for name in ["main", "master"] {
            let r = format!("refs/heads/{name}");
            if git.run(&["show-ref", "--verify", "--quiet", &r]).code == 0 {
                return Ok(r);
            }
        }
        return Err(AirportError::new(format!(
            "{} has no origin and no local main or master branch to start from",
            place.main.display()
        )));
    }
    let sym = git.run(&["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
    let mut branch = sym
        .stdout
        .trim()
        .strip_prefix("origin/")
        .unwrap_or(sym.stdout.trim())
        .to_string();
    let ssh_base = ctx
        .env
        .get("GIT_SSH_COMMAND")
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let cfg = git.run(&["config", "--get", "core.sshCommand"]);
            let val = cfg.stdout.trim();
            (cfg.code == 0 && !val.is_empty()).then(|| val.to_string())
        })
        .unwrap_or_else(|| "ssh".into());
    let quiet = [("GIT_SSH_COMMAND", format!("{ssh_base} -o BatchMode=yes"))];
    if branch.is_empty() {
        let asked = git.exec(
            &["ls-remote", "--symref", "origin", "HEAD"],
            Some(NET_TIMEOUT),
            &quiet,
        );
        if asked.code != 0 {
            return Err(AirportError::new(format!(
                "git ls-remote --symref origin HEAD failed: {}",
                first_line(&asked.stderr)
            )));
        }
        branch = asked
            .stdout
            .lines()
            .find_map(|l| l.strip_prefix("ref: refs/heads/")?.strip_suffix("\tHEAD"))
            .unwrap_or("")
            .to_string();
        if branch.is_empty() {
            return Err(AirportError::new(
                "origin has no default branch to start from",
            ));
        }
    }
    let refspec = format!("+refs/heads/{branch}:refs/remotes/origin/{branch}");
    let fetched = git.exec(&["fetch", "origin", &refspec], Some(NET_TIMEOUT), &quiet);
    if fetched.code != 0 {
        return Err(AirportError::new(format!(
            "git fetch origin {refspec} failed: {}",
            first_line(&fetched.stderr)
        )));
    }
    Ok(format!("refs/remotes/origin/{branch}"))
}

pub(crate) fn claim_folder(
    ctx: &CopyContext<'_>,
    place: &Repo,
    dir: &Path,
    patch_dir: &Path,
    timestamp: &str,
    custom_root: Option<&Path>,
) -> Result<(PathBuf, String), AirportError> {
    let git = Git {
        ctx,
        dir: &place.main,
    };
    loop {
        let stamp = format!("{timestamp}-{}", ctx.uuid.next_uuid_v4());
        let folder = dir.join(&stamp);
        let branch = format!("wt/{stamp}");
        if patch_dir.join(format!("{stamp}.patch")).exists() {
            continue;
        }
        match fs::create_dir(&folder) {
            Ok(()) => {}
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => {
                let msg = match custom_root {
                    Some(r) => format!(
                        "cannot use worktree_folder {} from place settings: {e}",
                        r.display()
                    ),
                    None => format!(
                        "cannot create working copy folder {}: {e}",
                        folder.display()
                    ),
                };
                return Err(AirportError::new(msg));
            }
        }
        let r = format!("refs/heads/{branch}");
        if git.run(&["show-ref", "--verify", "--quiet", &r]).code == 0 {
            let _ = fs::remove_dir(&folder);
            continue;
        }
        return Ok((folder, branch));
    }
}

/// Makes an ordinary full Git working copy at `<user_home>/.airport/wt/<label>/<stamp>` on
/// `wt/<stamp>`, cut from the freshly fetched default branch (or local `main`/`master` with no
/// origin).
pub fn make_full_copy(
    ctx: &CopyContext<'_>,
    place: &Repo,
    tower_dir: &Path,
) -> Result<WorkingCopy, AirportError> {
    let rel = subfolder_of(&place.main, tower_dir);
    let git = Git {
        ctx,
        dir: &place.main,
    };
    let base = start_point(ctx, place)?;
    let dir = ctx
        .user_home
        .join(".airport/wt")
        .join(folder_name(&place.label));
    mkdir_0700(&dir).map_err(|e| {
        AirportError::new(format!(
            "cannot create working copy folder {}: {e}",
            dir.display()
        ))
    })?;
    let ts = stamp_of(ctx.clock.now_system());
    let (folder, branch) = claim_folder(ctx, place, &dir, &dir, &ts, None)?;
    let folder_s = folder.to_string_lossy();
    let added = git.timed(
        &[
            "worktree",
            "add",
            "--no-track",
            "-b",
            &branch,
            &folder_s,
            &base,
        ],
        TREE_TIMEOUT,
    );
    if added.code != 0 {
        let _ = git.timed(&["worktree", "remove", "--force", &folder_s], TREE_TIMEOUT);
        let _ = fs::remove_dir_all(&folder);
        return Err(AirportError::new(format!(
            "git worktree add {} failed: {}",
            folder.display(),
            first_line(&added.stderr)
        )));
    }
    let has_sub = rel.as_ref().is_some_and(|r| folder.join(r).is_dir());
    Ok(WorkingCopy {
        kind: WorkingCopyKind::Full,
        path: real(&folder),
        branch,
        base,
        subfolder: has_sub.then_some(rel).flatten(),
    })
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

pub fn could_not_make(id: &str, error: AirportError) -> AirportError {
    AirportError::new(format!(
        "flight {id}: could not make its working copy: {}",
        error.message
    ))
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

#[cfg(test)]
mod tests;
