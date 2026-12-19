use crate::auth::store::random_hex;
use crate::store::{now_ms, set_mode};
use rusqlite::{Connection, OpenFlags, params};
use std::ffi::OsString;
use std::fs::{self, DirBuilder, File};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::Duration;
use tokio::sync::watch;

pub const DEFAULT_BACKUP_INTERVAL_SECS: u64 = 86_400;
pub const DEFAULT_BACKUP_KEEP: usize = 7;
const MAX_CHECK_SLEEP_SECS: u64 = 3_600;
const SIDECARS: [&str; 3] = ["-wal", "-shm", "-journal"];

#[derive(Debug, Clone, Copy)]
pub struct BackupConfig {
    pub interval_secs: u64,
    pub keep: usize,
    /// Optional fixed UTC Unix epoch timestamp for deterministic tests only.
    pub now_secs: Option<i64>,
}

impl BackupConfig {
    pub fn from_env() -> Self {
        let interval_secs = std::env::var("AIRPORT_BACKUP_INTERVAL_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(DEFAULT_BACKUP_INTERVAL_SECS);
        let keep = std::env::var("AIRPORT_BACKUP_KEEP")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(DEFAULT_BACKUP_KEEP);
        let now_secs = std::env::var("AIRPORT_BACKUP_NOW_SECS")
            .ok()
            .and_then(|v| v.parse::<i64>().ok());
        Self {
            interval_secs,
            keep,
            now_secs,
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.interval_secs > 0 && self.keep > 0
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
    let candidate = parent.join(format!(".airport-backup-{suffix}"));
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

/// Writes a consistent, standalone, mode-0600 SQLite backup of `source_db` to `destination`.
/// Safe whether or not a server is running against `source_db`. Refuses an existing destination.
pub fn backup_database(source_db: &Path, destination: &Path) -> Result<(), String> {
    if destination.as_os_str().is_empty() {
        return Err("destination path is empty".into());
    }
    let parent = match destination.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    let parent_meta = fs::metadata(parent)
        .map_err(|e| format!("destination parent {}: {e}", parent.display()))?;
    if !parent_meta.is_dir() {
        return Err(format!(
            "destination parent is not a directory: {}",
            parent.display()
        ));
    }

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
    // while an existing database with an uncheckpointed WAL after a crash can still be recovered.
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
    fs::hard_link(&staged_file, destination).map_err(|e| {
        if e.kind() == ErrorKind::AlreadyExists {
            format!("destination already exists: {}", destination.display())
        } else {
            format!("publish backup to {}: {e}", destination.display())
        }
    })?;
    if let Ok(dir) = File::open(parent) {
        let _ = dir.sync_all();
    }

    Ok(())
}

/// Ensures today's UTC-dated backup exists in `<home_dir>/backups/` and prunes older dated copies
/// beyond the newest `keep`. Leaves today's existing backup and unrelated files untouched.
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
        if let Some(name) = entry.file_name().to_str()
            && is_daily_backup_name(name)
            && name <= today_name.as_str()
        {
            dated.push(name.to_string());
        }
    }
    dated.sort();
    let to_remove = dated.len().saturating_sub(keep);
    for old_name in dated.into_iter().take(to_remove) {
        let old_path = backups_dir.join(&old_name);
        fs::remove_file(&old_path)
            .map_err(|e| format!("remove old backup {}: {e}", old_path.display()))?;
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
) -> Option<tokio::task::JoinHandle<()>> {
    if !cfg.is_enabled() {
        return None;
    }
    let now_secs = cfg.now_secs;
    // Cap the sleep step to an hour so macOS system sleep cannot skip a UTC date
    // and transient backup errors are retried promptly, while honouring shorter intervals.
    let sleep_interval = Duration::from_secs(cfg.interval_secs.min(MAX_CHECK_SLEEP_SECS));
    Some(spawn_backup_loop_with_clock(
        source_db,
        home_dir,
        sleep_interval,
        cfg.keep,
        move || now_secs.unwrap_or_else(|| now_ms() / 1000),
        shutdown_rx,
    ))
}

fn spawn_backup_loop_with_clock(
    source_db: PathBuf,
    home_dir: PathBuf,
    interval: Duration,
    keep: usize,
    clock: impl Fn() -> i64 + Send + Sync + 'static,
    mut shutdown_rx: watch::Receiver<bool>,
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
                }
                Err(err) => {
                    eprintln!(
                        "airport-server backup: {}",
                        format_single_line_error(&err.to_string())
                    );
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

    fn mk_temp_dir(label: &str) -> PathBuf {
        let suffix = random_hex(6).expect("random hex");
        let dir = std::env::temp_dir().join(format!(
            "airport-backup-unit-{label}-{}-{suffix}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn utc_date_string_handles_epoch_and_leap_years() {
        assert_eq!(utc_date_string(0), "1970-01-01");
        assert_eq!(utc_date_string(951_782_400), "2000-02-29");
        assert_eq!(utc_date_string(1_709_164_800), "2024-02-29");
        assert_eq!(utc_date_string(1_797_638_400), "2026-12-19");
        assert_eq!(utc_date_string(4_107_542_400), "2100-03-01");
    }

    #[test]
    fn daily_backup_filename_matcher_is_strict() {
        assert!(is_daily_backup_name("2026-12-19.db"));
        assert!(!is_daily_backup_name("notes.txt"));
        assert!(!is_daily_backup_name(".airport-backup-123-abcd"));
        assert!(!is_daily_backup_name("2026-12-9.db"));
        assert!(!is_daily_backup_name("2026-12-19.db-wal"));
        assert!(!is_daily_backup_name("2026-12-19.bak"));
    }

    #[test]
    fn format_single_line_error_collapses_line_breaks() {
        let formatted = format_single_line_error("first\nsecond\r\nthird");
        assert!(!formatted.contains('\n'));
        assert!(!formatted.contains('\r'));
        assert_eq!(formatted, "first second  third");
    }

    #[test]
    fn future_dated_files_do_not_cause_todays_backup_to_be_pruned() {
        let home = mk_temp_dir("future-dated");
        let db_path = home.join("airport.db");
        let _store = Store::open(&db_path, &home, StoreConfig::default()).expect("open store");
        let backups_dir = home.join("backups");
        fs::create_dir_all(&backups_dir).expect("create backups dir");
        fs::write(backups_dir.join("2030-01-01.db"), "future").expect("write future file");

        run_daily_backup_once(&db_path, &home, 1, 1_797_638_400).expect("daily backup");
        assert!(backups_dir.join("2026-12-19.db").exists());
        assert!(backups_dir.join("2030-01-01.db").exists());

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn sequential_daily_backups_over_nine_days_keep_newest_seven_valid_databases() {
        let home = mk_temp_dir("nine-days");
        let db_path = home.join("airport.db");
        let _store = Store::open(&db_path, &home, StoreConfig::default()).expect("open store");

        // 2026-12-10T00:00:00Z through 2026-12-18T00:00:00Z (9 consecutive days).
        let day_zero = 1_796_860_800i64;
        for offset in 0..9 {
            run_daily_backup_once(&db_path, &home, 7, day_zero + offset * 86_400)
                .expect("daily backup");
        }

        let backups_dir = home.join("backups");
        let mut names: Vec<String> = fs::read_dir(&backups_dir)
            .expect("read backups dir")
            .map(|e| e.expect("entry").file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(
            names,
            vec![
                "2026-12-12.db",
                "2026-12-13.db",
                "2026-12-14.db",
                "2026-12-15.db",
                "2026-12-16.db",
                "2026-12-17.db",
                "2026-12-18.db",
            ]
        );
        for name in &names {
            let conn = Connection::open_with_flags(
                backups_dir.join(name),
                OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .expect("open backup");
            let status: String = conn
                .query_row("PRAGMA integrity_check", [], |r| r.get(0))
                .expect("integrity check");
            assert_eq!(status, "ok");
        }

        let _ = fs::remove_dir_all(&home);
    }

    #[tokio::test]
    async fn backup_loop_repeats_on_interval_and_stops_on_shutdown() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicI64, Ordering};

        let home = mk_temp_dir("loop-repeat");
        let db_path = home.join("airport.db");
        let _store = Store::open(&db_path, &home, StoreConfig::default()).expect("open store");

        let day = Arc::new(AtomicI64::new(1_797_552_000)); // 2026-12-18T00:00:00Z
        let day_clone = Arc::clone(&day);
        let (shutdown_tx, shutdown_rx) = watch::channel(false);

        let handle = spawn_backup_loop_with_clock(
            db_path,
            home.clone(),
            Duration::from_millis(10),
            7,
            move || day_clone.fetch_add(86_400, Ordering::SeqCst),
            shutdown_rx,
        );

        let backups_dir = home.join("backups");
        let second_file = backups_dir.join("2026-12-19.db");
        for _ in 0..200 {
            if second_file.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let _ = shutdown_tx.send(true);
        tokio::time::timeout(Duration::from_secs(2), handle)
            .await
            .expect("backup loop stopped within 2s")
            .expect("loop exited cleanly");

        assert!(backups_dir.join("2026-12-18.db").exists());
        assert!(second_file.exists());
        let _ = fs::remove_dir_all(&home);
    }
}
