use crate::auth::store::random_hex;
use crate::store::{now_ms, set_mode};
use rusqlite::{Connection, OpenFlags, params};
use std::ffi::OsString;
use std::fs::{self, DirBuilder, File};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::watch;

pub const DEFAULT_BACKUP_KEEP: usize = 7;
// Wake hourly while awake so macOS system sleep cannot skip a UTC date and transient
// failures retry promptly; run_daily_backup_once is a stat no-op once today's copy exists.
const CHECK_INTERVAL: Duration = Duration::from_secs(3_600);
const STAGING_PREFIX: &str = ".airport-backup-";
const SIDECARS: [&str; 3] = ["-wal", "-shm", "-journal"];

#[derive(Debug, Clone, Copy)]
pub struct BackupConfig {
    pub keep: usize,
    /// Optional fixed UTC Unix epoch timestamp for deterministic tests only.
    pub now_secs: Option<i64>,
}

impl BackupConfig {
    pub fn from_env() -> Self {
        let keep = std::env::var("AIRPORT_BACKUP_KEEP")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(DEFAULT_BACKUP_KEEP);
        let now_secs = std::env::var("AIRPORT_BACKUP_NOW_SECS")
            .ok()
            .and_then(|v| v.parse::<i64>().ok());
        Self { keep, now_secs }
    }

    pub fn is_enabled(&self) -> bool {
        self.keep > 0
    }
}

struct StagingDirGuard(PathBuf);

impl Drop for StagingDirGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Converts Unix epoch seconds to a UTC `YYYY-MM-DD` date string (Howard Hinnant's civil-from-days).
fn utc_date_string(unix_secs: i64) -> String {
    let days = unix_secs.div_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!("{y:04}-{m:02}-{d:02}")
}

fn is_daily_backup_name(name: &str) -> bool {
    let bytes = name.as_bytes();
    bytes.len() == 13
        && bytes[0..4].iter().all(u8::is_ascii_digit)
        && bytes[4] == b'-'
        && bytes[5..7].iter().all(u8::is_ascii_digit)
        && bytes[7] == b'-'
        && bytes[8..10].iter().all(u8::is_ascii_digit)
        && &bytes[10..13] == b".db"
}

fn create_staging_dir(parent: &Path) -> Result<StagingDirGuard, String> {
    let suffix = random_hex(8).map_err(|e| format!("generate staging name: {e:?}"))?;
    let candidate = parent.join(format!("{STAGING_PREFIX}{suffix}"));
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(&candidate)
        .map_err(|e| format!("create staging dir in {}: {e}", parent.display()))?;
    set_mode(&candidate, 0o700)?;
    Ok(StagingDirGuard(candidate))
}

fn require_no_sidecars(destination: &Path) -> Result<(), String> {
    for suffix in SIDECARS {
        let mut sidecar = OsString::from(destination.as_os_str());
        sidecar.push(suffix);
        let sidecar_path = PathBuf::from(sidecar);
        match fs::symlink_metadata(&sidecar_path) {
            Ok(_) => {
                return Err(format!(
                    "destination sidecar already exists: {}",
                    sidecar_path.display()
                ));
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {}
            Err(e) => {
                return Err(format!(
                    "inspect destination sidecar {}: {e}",
                    sidecar_path.display()
                ));
            }
        }
    }
    Ok(())
}

/// Removes leftover `.airport-backup-*` staging directories in `<home_dir>/backups/` after a crash.
/// Call on `serve` startup while `HomeLock` is held, before starting the backup loop.
pub fn cleanup_stale_staging_dirs(home_dir: &Path, log: &crate::log::RequestLog) {
    let Ok(entries) = fs::read_dir(home_dir.join("backups")) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry.file_type().is_ok_and(|ft| ft.is_dir()) {
            continue;
        }
        let name = entry.file_name();
        if name.to_str().is_some_and(|s| s.starts_with(STAGING_PREFIX))
            && let Err(e) = fs::remove_dir_all(entry.path())
        {
            let msg = format!(
                "remove leftover staging dir {}: {e}",
                entry.path().display()
            );
            eprintln!("airport-server backup: {}", format_single_line_error(&msg));
            log.log_job_error("backup", "io_error");
        }
    }
}

/// Writes a consistent, standalone, mode-0600 SQLite backup of `source_db` to `destination`.
/// Safe whether or not a server is running against `source_db`. Refuses an existing destination.
/// Requires `destination` to reside on a filesystem that supports hard links.
pub fn backup_database(source_db: &Path, destination: &Path) -> Result<(), String> {
    let parent = match destination.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };

    match fs::symlink_metadata(destination) {
        Ok(_) => {
            return Err(format!(
                "destination already exists: {}",
                destination.display()
            ));
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => {
            return Err(format!(
                "inspect destination {}: {e}",
                destination.display()
            ));
        }
    }
    require_no_sidecars(destination)?;

    // Open READ_WRITE without CREATE so a missing database is refused instead of created,
    // while an existing database with an uncheckpointed WAL after a crash is recovered.
    let conn = Connection::open_with_flags(
        source_db,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| format!("open source db {}: {e}", source_db.display()))?;
    conn.execute_batch("PRAGMA busy_timeout = 5000;")
        .map_err(|e| format!("set busy_timeout: {e}"))?;

    let staging = create_staging_dir(parent)?;
    let staged_file = staging.0.join("backup.db");
    let staged_str = staged_file
        .to_str()
        .ok_or_else(|| format!("non-UTF-8 staging path: {}", staged_file.display()))?;

    conn.execute("VACUUM INTO ?1", params![staged_str])
        .map_err(|e| format!("vacuum into {}: {e}", destination.display()))?;
    drop(conn);

    set_mode(&staged_file, 0o600)?;
    File::open(&staged_file)
        .and_then(|f| f.sync_all())
        .map_err(|e| format!("sync staged backup {}: {e}", destination.display()))?;

    // Publish with hard_link so a concurrently created destination fails atomically with EEXIST.
    fs::hard_link(&staged_file, destination).map_err(|e| match e.kind() {
        ErrorKind::AlreadyExists => {
            format!("destination already exists: {}", destination.display())
        }
        ErrorKind::Unsupported | ErrorKind::CrossesDevices => format!(
            "publish backup to {}: destination filesystem must support hard links ({e})",
            destination.display()
        ),
        _ => format!("publish backup to {}: {e}", destination.display()),
    })?;
    if let Ok(dir) = File::open(parent) {
        let _ = dir.sync_all();
    }

    Ok(())
}

/// Ensures today's UTC-dated backup exists in `<home_dir>/backups/` and prunes older dated
/// regular files beyond the newest `keep`. Leaves today's existing backup and non-matching entries untouched.
pub fn run_daily_backup_once(
    source_db: &Path,
    home_dir: &Path,
    keep: usize,
    now_secs: i64,
) -> Result<(), String> {
    if keep == 0 {
        return Ok(());
    }
    let backups_dir = home_dir.join("backups");
    match fs::symlink_metadata(&backups_dir) {
        Ok(meta) if meta.is_dir() => {
            set_mode(&backups_dir, 0o700)?;
        }
        Ok(_) => {
            return Err(format!(
                "backups path is not a directory: {}",
                backups_dir.display()
            ));
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {
            let mut builder = DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder
                .create(&backups_dir)
                .map_err(|e| format!("create {}: {e}", backups_dir.display()))?;
            set_mode(&backups_dir, 0o700)?;
        }
        Err(e) => return Err(format!("inspect {}: {e}", backups_dir.display())),
    }

    let today_name = format!("{}.db", utc_date_string(now_secs));
    let today_path = backups_dir.join(&today_name);
    match fs::symlink_metadata(&today_path) {
        Ok(_) => {}
        Err(e) if e.kind() == ErrorKind::NotFound => {
            backup_database(source_db, &today_path)?;
        }
        Err(e) => return Err(format!("inspect {}: {e}", today_path.display())),
    }

    let mut dated: Vec<String> = Vec::new();
    let entries =
        fs::read_dir(&backups_dir).map_err(|e| format!("read {}: {e}", backups_dir.display()))?;
    for entry in entries {
        let entry = entry.map_err(|e| format!("read entry in {}: {e}", backups_dir.display()))?;
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }
        if let Some(name) = entry.file_name().to_str()
            && is_daily_backup_name(name)
            && name <= today_name.as_str()
        {
            dated.push(name.to_string());
        }
    }
    dated.sort();
    let to_remove = dated.len().saturating_sub(keep);
    let mut first_err: Option<String> = None;
    for old_name in dated.into_iter().take(to_remove) {
        let old_path = backups_dir.join(&old_name);
        if let Err(e) = fs::remove_file(&old_path)
            && first_err.is_none()
        {
            first_err = Some(format!("remove old backup {}: {e}", old_path.display()));
        }
    }
    if let Some(err) = first_err {
        return Err(err);
    }

    Ok(())
}

fn format_single_line_error(msg: &str) -> String {
    msg.replace(['\r', '\n'], " ")
}

/// Spawns the background daily backup loop while `serve` runs. Returns `None` when disabled.
pub fn spawn_backup_loop(
    source_db: PathBuf,
    home_dir: PathBuf,
    cfg: BackupConfig,
    shutdown_rx: watch::Receiver<bool>,
    log: crate::log::RequestLog,
) -> Option<tokio::task::JoinHandle<()>> {
    if !cfg.is_enabled() {
        return None;
    }
    let now_secs = cfg.now_secs;
    Some(spawn_backup_loop_with_clock(
        source_db,
        home_dir,
        CHECK_INTERVAL,
        cfg.keep,
        move || now_secs.unwrap_or_else(|| now_ms() / 1000),
        shutdown_rx,
        log,
    ))
}

fn spawn_backup_loop_with_clock(
    source_db: PathBuf,
    home_dir: PathBuf,
    interval: Duration,
    keep: usize,
    clock: impl Fn() -> i64 + Send + Sync + 'static,
    mut shutdown_rx: watch::Receiver<bool>,
    log: crate::log::RequestLog,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            if *shutdown_rx.borrow() {
                break;
            }
            let db = source_db.clone();
            let home = home_dir.clone();
            let now = clock();
            let outcome =
                tokio::task::spawn_blocking(move || run_daily_backup_once(&db, &home, keep, now))
                    .await;
            match outcome {
                Ok(Ok(())) => {}
                Ok(Err(err)) => {
                    eprintln!("airport-server backup: {}", format_single_line_error(&err));
                    log.log_job_error(
                        "backup",
                        crate::log::classify_server_error(
                            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
                            &err,
                        ),
                    );
                }
                Err(err) => {
                    eprintln!(
                        "airport-server backup: {}",
                        format_single_line_error(&err.to_string())
                    );
                    log.log_job_error("backup", "task_failed");
                }
            }
            tokio::select! {
                _ = tokio::time::sleep(interval) => {}
                _ = shutdown_rx.changed() => break,
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Store, StoreConfig};
    use std::sync::Arc;
    use std::sync::atomic::{AtomicI64, Ordering};

    #[tokio::test]
    async fn backup_loop_recovers_after_error_repeats_across_days_and_stops_on_shutdown() {
        let suffix = random_hex(6).expect("random hex");
        let home = std::env::temp_dir().join(format!(
            "airport-backup-loop-{}-{suffix}",
            std::process::id()
        ));
        fs::create_dir_all(&home).expect("create temp dir");
        let db_path = home.join("airport.db");
        let _store = Store::open(&db_path, &home, StoreConfig::default()).expect("open store");

        // Block backups/ initially so the first pass fails, then unblock and verify recovery + next day.
        let backups_dir = home.join("backups");
        fs::write(&backups_dir, "blocking-file").expect("write blocking file");

        let day = Arc::new(AtomicI64::new(1_797_552_000)); // 2026-12-18T00:00:00Z
        let day_clone = Arc::clone(&day);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);
        let log = crate::log::RequestLog::open(&home, crate::log::LogConfig::default());

        let handle = spawn_backup_loop_with_clock(
            db_path,
            home.clone(),
            Duration::from_millis(10),
            7,
            move || day_clone.fetch_add(86_400, Ordering::SeqCst),
            shutdown_rx,
            log.clone(),
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
        fs::remove_file(&backups_dir).expect("remove blocking file");

        let mut created = Vec::new();
        for _ in 0..200 {
            if let Ok(entries) = fs::read_dir(&backups_dir) {
                created = entries
                    .flatten()
                    .filter_map(|e| e.file_name().to_str().map(str::to_owned))
                    .collect();
                if created.len() >= 2 {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let _ = shutdown_tx.send(true);
        tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .expect("backup loop stopped within 2s")
            .expect("loop exited cleanly");

        assert!(
            created.len() >= 2,
            "expected >=2 daily backups, got {created:?}"
        );
        assert!(log.flush());
        let log_text = fs::read_to_string(home.join("requests.log")).expect("read requests.log");
        assert!(
            log_text.contains(r#" job_error job=backup reason=""#),
            "expected backup job_error line in requests.log, got:\n{log_text}"
        );
        assert!(
            !log_text.contains(&home.display().to_string()),
            "backup job_error must not leak file paths into requests.log:\n{log_text}"
        );
        let _ = fs::remove_dir_all(&home);
    }
}
