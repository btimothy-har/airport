//! Directory lock serializing `airport tower end` for one airport home (`open tower` and `choose` serialize in `airport-server` under `MachineRuntime::open_tower_lock()`).

use crate::AirportError;
use airport_machine::Clock;
use airport_machine::launch::{LockGuard, try_lock_at};
use std::fs;
use std::path::Path;
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const TOWER_LOCK_STALE_MS: u64 = 60_000;
pub const TOWER_LOCK_REFRESH_MS: u64 = 15_000;
pub const TOWER_LOCK_WAIT_MS: i64 = 30_000;
pub const TOWER_LOCK_POLL_MS: u64 = 200;

fn time_from_ms(ms: i64) -> SystemTime {
    if ms >= 0 {
        UNIX_EPOCH + Duration::from_millis(ms as u64)
    } else {
        UNIX_EPOCH - Duration::from_millis(ms.unsigned_abs())
    }
}

/// The tower lock for `home`, or `Ok(None)` while another `airport tower end` holds it.
pub(crate) fn take_tower_lock(
    home: &Path,
    stale_ms: u64,
    now_ms: i64,
) -> Result<Option<LockGuard>, AirportError> {
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder
        .create(home)
        .map_err(|e| AirportError::new(e.to_string()))?;
    try_lock_at(
        &home.join("tower.lock"),
        Duration::from_millis(stale_ms),
        time_from_ms(now_ms),
    )
    .map_err(|e| AirportError::new(e.to_string()))
}

/// Runs `work` while holding `<home>/tower.lock`, waiting up to 30 s so concurrent `airport tower end`
/// calls serialize. Refreshes the lock's mtime every `refresh_ms` while alive.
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
                    if !*done && let Ok(f) = fs::File::open(&dir_bg) {
                        let _ = f.set_modified(SystemTime::now());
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
