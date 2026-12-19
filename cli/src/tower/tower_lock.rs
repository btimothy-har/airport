//! Directory lock serializing `open tower` and `choose` for one airport home,
//! matching `program/tower/tower-lock.ts` and `core/store/store.ts` (`tryLock`).

use crate::{AirportError, Clock};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, UNIX_EPOCH};
use std::{fs, io, thread};

pub const TOWER_LOCK_STALE_MS: u64 = 60_000;
pub const TOWER_LOCK_REFRESH_MS: u64 = 15_000;
pub const TOWER_LOCK_WAIT_MS: i64 = 30_000;
pub const TOWER_LOCK_POLL_MS: u64 = 200;

#[derive(Debug)]
pub struct TowerLockGuard {
    dir: PathBuf,
}

impl TowerLockGuard {
    pub fn dir(&self) -> &Path {
        &self.dir
    }
}

impl Drop for TowerLockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

fn dir_mtime_ms(dir: &Path) -> Option<i64> {
    let mtime = fs::metadata(dir).ok()?.modified().ok()?;
    mtime
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

#[cfg(unix)]
fn touch_mtime_now(dir: &Path) {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    if let Ok(c_path) = CString::new(dir.as_os_str().as_bytes()) {
        unsafe {
            libc::utimes(c_path.as_ptr(), std::ptr::null());
        }
    }
}

#[cfg(not(unix))]
fn touch_mtime_now(_dir: &Path) {}

/// Takes the lock directory `dir`, replacing one at least `stale_ms` old; `Ok(None)` while held.
pub fn try_lock(
    dir: &Path,
    stale_ms: u64,
    now_ms: i64,
) -> Result<Option<TowerLockGuard>, AirportError> {
    match fs::create_dir(dir) {
        Ok(()) => {
            return Ok(Some(TowerLockGuard {
                dir: dir.to_path_buf(),
            }));
        }
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {}
        Err(err) => return Err(AirportError::new(err.to_string())),
    }

    let Some(mtime_ms) = dir_mtime_ms(dir) else {
        return Ok(None);
    };
    if now_ms - mtime_ms < stale_ms as i64 {
        return Ok(None);
    }

    let stale = PathBuf::from(format!("{}.{}.stale", dir.display(), std::process::id()));
    let takeover = fs::rename(dir, &stale).and_then(|()| {
        let _ = fs::remove_dir_all(&stale);
        fs::create_dir(dir)
    });
    match takeover {
        Ok(()) => Ok(Some(TowerLockGuard {
            dir: dir.to_path_buf(),
        })),
        Err(err)
            if matches!(
                err.kind(),
                io::ErrorKind::NotFound | io::ErrorKind::AlreadyExists
            ) =>
        {
            Ok(None)
        }
        Err(err) => Err(AirportError::new(err.to_string())),
    }
}

/// The tower lock for `home`, or `Ok(None)` while another `open tower` or `choose` holds it.
pub fn take_tower_lock(
    home: &Path,
    stale_ms: u64,
    now_ms: i64,
) -> Result<Option<TowerLockGuard>, AirportError> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
        .create(home)
        .map_err(|e| AirportError::new(e.to_string()))?;
    try_lock(&home.join("tower.lock"), stale_ms, now_ms)
}

/// Runs `work` while holding `<home>/tower.lock`, waiting up to 30 s so concurrent `open tower`
/// and `choose` calls serialize. Refreshes the lock's mtime every `refresh_ms` while alive.
pub fn with_tower_lock<T, F>(
    home: &Path,
    clock: &dyn Clock,
    stale_ms: u64,
    refresh_ms: u64,
    work: F,
) -> Result<T, AirportError>
where
    F: FnOnce() -> Result<T, AirportError>,
{
    let began = clock.epoch_ms();
    loop {
        if let Some(guard) = take_tower_lock(home, stale_ms, clock.epoch_ms())? {
            let stop = Arc::new((Mutex::new(false), Condvar::new()));
            let stop_bg = Arc::clone(&stop);
            let dir_bg = guard.dir().to_path_buf();
            let interval = Duration::from_millis(refresh_ms.max(1));
            let refresher = thread::spawn(move || {
                let (lock, cvar) = &*stop_bg;
                let mut done = lock.lock().unwrap_or_else(|e| e.into_inner());
                while !*done {
                    let (next, _) = cvar
                        .wait_timeout(done, interval)
                        .unwrap_or_else(|e| e.into_inner());
                    done = next;
                    if !*done {
                        touch_mtime_now(&dir_bg);
                    }
                }
            });
            let result = work();
            {
                let (lock, cvar) = &*stop;
                let mut done = lock.lock().unwrap_or_else(|e| e.into_inner());
                *done = true;
                cvar.notify_all();
            }
            let _ = refresher.join();
            drop(guard);
            return result;
        }
        if clock.epoch_ms() - began >= TOWER_LOCK_WAIT_MS {
            return Err(AirportError::new(
                "another tower open is running: try again in a moment",
            ));
        }
        clock.sleep(Duration::from_millis(TOWER_LOCK_POLL_MS));
    }
}
