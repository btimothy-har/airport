use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::text::scrub;
use crate::{Clock, Env};
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const NET_TIMEOUT: Duration = Duration::from_secs(120);
pub const TREE_TIMEOUT: Duration = Duration::from_secs(600);
pub(crate) const BINARY_DIFF_FLAGS: &[&str] = &[
    "--binary",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--no-relative",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CopyError {
    pub message: String,
}

impl CopyError {
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

impl std::fmt::Display for CopyError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CopyError {}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Repo {
    pub main: PathBuf,
    pub label: String,
}

pub use airport_protocol::WorkingCopyKind;

/// Local working-copy metadata using `PathBuf`; becomes `airport_protocol::WorkingCopyRecord` at the server boundary.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkingCopy {
    pub kind: WorkingCopyKind,
    pub path: PathBuf,
    pub branch: String,
    pub base: String,
    pub subfolder: Option<String>,
}

impl From<&WorkingCopy> for airport_protocol::WorkingCopyRecord {
    fn from(copy: &WorkingCopy) -> Self {
        Self {
            kind: copy.kind,
            path: copy.path.to_string_lossy().into_owned(),
            branch: copy.branch.clone(),
            base: copy.base.clone(),
            subfolder: copy.subfolder.clone(),
        }
    }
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

pub fn real(target: &Path) -> PathBuf {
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

pub fn mkdir_0700(dir: &Path) -> io::Result<()> {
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

/// Returns the POSIX errno name if known, else the numeric errno (never raw `io::Error` text,
/// matching TypeScript's `error.code`).
pub fn io_error_code(err: &io::Error) -> String {
    #[cfg(unix)]
    if let Some(code) = err.raw_os_error() {
        return match code {
            libc::EACCES => "EACCES".into(),
            libc::EEXIST => "EEXIST".into(),
            libc::ELOOP => "ELOOP".into(),
            libc::ENAMETOOLONG => "ENAMETOOLONG".into(),
            libc::ENOENT => "ENOENT".into(),
            libc::ENOSPC => "ENOSPC".into(),
            libc::ENOTDIR => "ENOTDIR".into(),
            libc::EPERM => "EPERM".into(),
            libc::EROFS => "EROFS".into(),
            other => format!("errno {other}"),
        };
    }
    format!("{:?}", err.kind())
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
        assert!(
            unsafe { !libc::localtime_r(&t, &mut tm).is_null() },
            "localtime_r failed for timestamp {secs}"
        );
        format!(
            "{:04}{:02}{:02}-{:02}{:02}{:02}",
            tm.tm_year + 1900,
            tm.tm_mon + 1,
            tm.tm_mday,
            tm.tm_hour,
            tm.tm_min,
            tm.tm_sec
        )
    }
    #[cfg(not(unix))]
    format!("19700101-{:06}", secs.unsigned_abs() % 86_400)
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
        git_exec(self.ctx.runner, self.dir, args, timeout, extra_env, None)
    }
}

pub(crate) fn git_exec(
    runner: &dyn CommandRunner,
    dir: &Path,
    args: &[&str],
    timeout: Option<Duration>,
    extra_env: &[(&str, String)],
    stdin_file: Option<&Path>,
) -> CommandOutput {
    let dir_s = dir.to_string_lossy();
    let mut full = Vec::with_capacity(args.len() + 2);
    full.extend_from_slice(&["-C", dir_s.as_ref()]);
    full.extend_from_slice(args);
    let mut env = Vec::with_capacity(extra_env.len() + 1);
    env.push(("LC_ALL", "C".into()));
    env.extend_from_slice(extra_env);
    runner.run(
        "git",
        &full,
        RunOptions {
            cwd: None,
            env: &env,
            env_remove: &[],
            timeout,
            stdin_file,
        },
    )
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

pub(crate) fn start_point(ctx: &CopyContext<'_>, place: &Repo) -> Result<String, CopyError> {
    with_repo_fetch_lock(&place.main, || start_point_locked(ctx, place))
}

fn start_point_locked(ctx: &CopyContext<'_>, place: &Repo) -> Result<String, CopyError> {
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
        return Err(CopyError::new(format!(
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
            return Err(CopyError::new(format!(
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
            return Err(CopyError::new("origin has no default branch to start from"));
        }
    }
    let refspec = format!("+refs/heads/{branch}:refs/remotes/origin/{branch}");
    let fetched = git.exec(&["fetch", "origin", &refspec], Some(NET_TIMEOUT), &quiet);
    if fetched.code != 0 {
        return Err(CopyError::new(format!(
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
) -> Result<(PathBuf, String), CopyError> {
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
                let code = io_error_code(&e);
                let msg = match custom_root {
                    Some(r) => format!(
                        "cannot use worktree_folder {} from place settings: {code}",
                        r.display()
                    ),
                    None => format!(
                        "cannot create working copy folder {}: {code}",
                        folder.display()
                    ),
                };
                return Err(CopyError::new(msg));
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

/// Makes an ordinary full Git working copy at `<user_home>/.airport/wt/<folder_name(label)>/<stamp>`
/// on `wt/<stamp>`, cut from the freshly fetched default branch (or local `main`/`master` with no
/// origin).
pub fn make_full_copy(
    ctx: &CopyContext<'_>,
    place: &Repo,
    tower_dir: &Path,
) -> Result<WorkingCopy, CopyError> {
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
        CopyError::new(format!(
            "cannot create working copy folder {}: {}",
            dir.display(),
            io_error_code(&e)
        ))
    })?;
    let ts = stamp_of(ctx.clock.now_system());
    let (folder, branch) = claim_folder(ctx, place, &dir, &dir, &ts, None)?;
    let folder_s = folder.to_string_lossy();
    let added = with_repo_worktree_lock(&place.main, || {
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
        }
        added
    });
    if added.code != 0 {
        let _ = fs::remove_dir_all(&folder);
        return Err(CopyError::new(format!(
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

pub fn could_not_make(id: &str, error: CopyError) -> CopyError {
    CopyError::new(format!(
        "flight {id}: could not make its working copy: {}",
        error.message
    ))
}

#[cfg(test)]
pub(crate) mod test_support;
#[cfg(test)]
mod tests;

mod remove;
pub use remove::{PATCH_DAYS, RemoveResult, drop_fresh, remove_copy};

#[cfg(test)]
mod remove_tests;

mod controller;
pub use controller::{
    ControllerCheckout, ControllerCheckoutState, check_controller_checkout,
    controller_checkout_path, make_controller_checkout, remove_controller_checkout_on_abort,
};
mod controller_reset;
pub use controller_reset::{ResetCheckoutError, ResetCheckoutOutcome, reset_controller_checkout};

mod controller_fetch;
pub use controller_fetch::{
    CheckoutStatus, DefaultBranchTarget, fetch_default_branch, inspect_checkout_status,
    read_checkout_head,
};

mod partial;
pub use partial::{PlaceSettings, ServerCopyOptions, make_copy};

#[cfg(test)]
mod partial_tests;

#[cfg(test)]
mod setup_rollback_tests;

#[cfg(test)]
mod gap_tests;
mod worktree_lock;
use worktree_lock::{with_repo_fetch_lock, with_repo_worktree_lock};

pub mod nested;
pub use nested::{
    CHECKER_DIR_NAME, CHECKER_EXCLUDE_LINE, cleanup_nested_checkouts, create_nested_checkout,
    ensure_local_exclude, is_valid_checkout_name, remove_nested_checkout,
};
