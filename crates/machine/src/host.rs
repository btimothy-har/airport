use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub trait Env {
    fn get(&self, key: &str) -> Option<String>;
}

pub struct ProcessEnv;

impl Env for ProcessEnv {
    fn get(&self, key: &str) -> Option<String> {
        std::env::var(key).ok()
    }
}

impl Env for HashMap<String, String> {
    fn get(&self, key: &str) -> Option<String> {
        HashMap::get(self, key).cloned()
    }
}

pub fn env_of(pairs: &[(&str, &str)]) -> HashMap<String, String> {
    pairs
        .iter()
        .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
        .collect()
}

#[cfg(unix)]
pub fn user_home_dir() -> Option<PathBuf> {
    use std::ffi::CStr;
    use std::os::unix::ffi::OsStrExt;
    unsafe {
        let pw = libc::getpwuid(libc::geteuid());
        if pw.is_null() || (*pw).pw_dir.is_null() {
            return None;
        }
        let bytes = CStr::from_ptr((*pw).pw_dir).to_bytes();
        (!bytes.is_empty()).then(|| PathBuf::from(std::ffi::OsStr::from_bytes(bytes)))
    }
}

#[cfg(not(unix))]
pub fn user_home_dir() -> Option<PathBuf> {
    None
}

/// Looks up the user's home directory from `HOME` or the system passwd database.
pub fn user_home_from_env(env: &dyn Env) -> Option<PathBuf> {
    env.get("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(user_home_dir)
}

/// Minimal clock seam so HTTP retries, flight liveness, and plan formatting can be unit-tested deterministically.
pub trait Clock {
    fn now(&self) -> Instant;
    fn sleep(&self, duration: Duration);
    fn epoch_ms(&self) -> i64;
    fn now_system(&self) -> SystemTime {
        let ms = self.epoch_ms();
        if ms >= 0 {
            UNIX_EPOCH + Duration::from_millis(ms as u64)
        } else {
            UNIX_EPOCH - Duration::from_millis(ms.unsigned_abs())
        }
    }
}

impl<C: Clock + ?Sized> Clock for &C {
    fn now(&self) -> Instant {
        (*self).now()
    }

    fn sleep(&self, duration: Duration) {
        (*self).sleep(duration);
    }

    fn epoch_ms(&self) -> i64 {
        (*self).epoch_ms()
    }
}

#[derive(Debug, Default, Clone, Copy)]
pub struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> Instant {
        Instant::now()
    }

    fn sleep(&self, duration: Duration) {
        std::thread::sleep(duration);
    }

    fn epoch_ms(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }
}

pub fn write_file_0600(path: &std::path::Path, content: impl AsRef<[u8]>) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        crate::copies::mkdir_0700(parent)?;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    std::io::Write::write_all(&mut opts.open(path)?, content.as_ref())
}

pub fn atomic_symlink(
    target: &std::path::Path,
    link_path: &std::path::Path,
) -> std::io::Result<()> {
    if let Some(parent) = link_path.parent() {
        crate::copies::mkdir_0700(parent)?;
    }
    let tmp = link_path.with_extension(format!("token.tmp.{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, &tmp)?;
    std::fs::rename(&tmp, link_path)
}

/// Returns `SHELL` from `env`, falling back to `/bin/zsh` only when unset or empty.
pub fn user_shell(env: &dyn Env) -> String {
    env.get("SHELL")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "/bin/zsh".to_string())
}
