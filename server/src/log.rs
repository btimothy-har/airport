use crate::auth::{AuthIdentity, TokenRole};
use std::fs::{File, OpenOptions};
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, SyncSender};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_LOG_MAX_BYTES: u64 = 10 * 1024 * 1024;
pub const DEFAULT_LOG_MAX_FILES: usize = 5;
pub const DEFAULT_LOG_MAX_AGE_SECS: u64 = 14 * 86_400;

const CHANNEL_CAPACITY: usize = 1024;
const MAX_FIELD_BYTES: usize = 256;
const LOG_FILE_NAME: &str = "requests.log";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LogConfig {
    pub max_bytes: u64,
    pub max_files: usize,
    pub max_age_secs: u64,
}

impl Default for LogConfig {
    fn default() -> Self {
        Self {
            max_bytes: DEFAULT_LOG_MAX_BYTES,
            max_files: DEFAULT_LOG_MAX_FILES,
            max_age_secs: DEFAULT_LOG_MAX_AGE_SECS,
        }
    }
}

impl LogConfig {
    pub fn from_env() -> Self {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    pub(crate) fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Self {
        let max_bytes = lookup("AIRPORT_LOG_MAX_BYTES")
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(DEFAULT_LOG_MAX_BYTES);
        let max_files = lookup("AIRPORT_LOG_MAX_FILES")
            .and_then(|v| v.trim().parse::<usize>().ok())
            .unwrap_or(DEFAULT_LOG_MAX_FILES);
        let max_age_secs = lookup("AIRPORT_LOG_MAX_AGE_SECS")
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(DEFAULT_LOG_MAX_AGE_SECS);
        Self {
            max_bytes,
            max_files,
            max_age_secs,
        }
    }
}

/// Request extension populated by `AuthUser` so outer logging middleware observes caller identity.
#[derive(Clone, Default)]
pub(crate) struct CallerSlot(pub(crate) Arc<OnceLock<AuthIdentity>>);

/// Response extension attached by `api_error` for 5xx responses carrying a safe category only.
#[derive(Clone, Copy, Debug)]
pub(crate) struct ServerErrorReason(pub(crate) &'static str);

/// Response extension attached by `stream_events` on a 200 SSE response so the middleware skips a duplicate `request` line.
#[derive(Clone, Copy, Debug)]
pub(crate) struct SseLogged;

/// Maps a 5xx error message to a safe static category so stored text or file paths never reach the log.
pub(crate) fn classify_server_error(status: axum::http::StatusCode, msg: &str) -> &'static str {
    if status == axum::http::StatusCode::NOT_IMPLEMENTED {
        return "not_implemented";
    }
    let lower = msg.to_ascii_lowercase();
    const RULES: &[(&str, &[&str])] = &[
        ("lock_poisoned", &["poison"]),
        (
            "json_decode_error",
            &[
                "eof while parsing",
                "expected value",
                "expected ident",
                "invalid type",
                "missing field",
                "unknown variant",
                "trailing characters",
                "key must be a string",
                "serde",
                "json",
            ],
        ),
        (
            "io_error",
            &[
                "os error",
                "no such file",
                "permission denied",
                "chmod ",
                "write ",
                "rename ",
                "create ",
                "mkdir",
            ],
        ),
        (
            "sqlite_error",
            &[
                "sqlite",
                "database",
                "no such table",
                "no such column",
                "constraint",
                "disk i/o",
                "readonly",
                "locked",
                "busy",
                "corrupt",
                "malformed",
                "foreign key",
                "datatype mismatch",
                "unable to open",
            ],
        ),
    ];
    RULES
        .iter()
        .find(|(_, markers)| markers.iter().any(|m| lower.contains(m)))
        .map_or("internal_error", |(cat, _)| *cat)
}

pub(crate) fn classify_store_error(err: &crate::store::StoreError) -> &'static str {
    match err {
        crate::store::StoreError::Internal(m) => {
            classify_server_error(axum::http::StatusCode::INTERNAL_SERVER_ERROR, m)
        }
        crate::store::StoreError::BadRequest(_) => "bad_request",
        crate::store::StoreError::Forbidden(_) => "forbidden",
        crate::store::StoreError::NotFound(_) => "not_found",
        crate::store::StoreError::Conflict(_) => "conflict",
    }
}
enum LogMsg {
    Line(String),
    Flush(SyncSender<()>),
}

#[derive(Clone)]
pub struct RequestLog {
    tx: Option<SyncSender<LogMsg>>,
}

impl RequestLog {
    pub fn noop() -> Self {
        Self { tx: None }
    }

    pub fn open(home: &Path, cfg: LogConfig) -> Self {
        Self::open_with_prune_interval(home, cfg, Duration::from_secs(3600))
    }

    pub(crate) fn open_with_prune_interval(
        home: &Path,
        cfg: LogConfig,
        prune_interval: Duration,
    ) -> Self {
        let home_dir = home.to_path_buf();
        let (tx, rx) = mpsc::sync_channel::<LogMsg>(CHANNEL_CAPACITY);
        let _ = std::thread::Builder::new()
            .name("airport-request-log".into())
            .spawn(move || {
                let mut writer = FileWriter::new(home_dir, cfg);
                loop {
                    match rx.recv_timeout(prune_interval) {
                        Ok(LogMsg::Line(line)) => writer.write_line(&line),
                        Ok(LogMsg::Flush(ack)) => {
                            let _ = ack.try_send(());
                        }
                        Err(mpsc::RecvTimeoutError::Timeout) => writer.prune_now(),
                        Err(mpsc::RecvTimeoutError::Disconnected) => break,
                    }
                }
            });
        Self { tx: Some(tx) }
    }

    fn emit(&self, line: String) {
        // Never block the request path: drop the line if the writer queue is full.
        if let Some(tx) = &self.tx {
            let _ = tx.try_send(LogMsg::Line(line));
        }
    }

    fn send_bounded(&self, mut msg: LogMsg, deadline: std::time::Instant) -> bool {
        let Some(tx) = &self.tx else {
            return true;
        };
        loop {
            match tx.try_send(msg) {
                Ok(()) => return true,
                Err(mpsc::TrySendError::Full(returned)) => {
                    if std::time::Instant::now() >= deadline {
                        return false;
                    }
                    msg = returned;
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(mpsc::TrySendError::Disconnected(_)) => return false,
            }
        }
    }

    pub fn flush(&self) -> bool {
        if self.tx.is_none() {
            return true;
        }
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        if !self.send_bounded(LogMsg::Flush(ack_tx), deadline) {
            return false;
        }
        let remaining = deadline.saturating_duration_since(std::time::Instant::now());
        ack_rx.recv_timeout(remaining).is_ok()
    }

    pub fn log_request(
        &self,
        method: &str,
        path: &str,
        status: u16,
        elapsed_ms: u128,
        caller: Option<&AuthIdentity>,
        server_error_reason: Option<&str>,
    ) {
        let ts = format_utc_ms(SystemTime::now());
        let mut line = format!(
            "{ts} request method={} path={} status={status} ms={elapsed_ms}",
            sanitize_token(method, 32),
            sanitize_token(path, MAX_FIELD_BYTES),
        );
        append_caller(&mut line, caller);
        if status >= 500 {
            let reason = server_error_reason
                .filter(|s| !s.is_empty())
                .unwrap_or("internal_error");
            line.push_str(" reason=");
            line.push_str(&format_quoted(reason, MAX_FIELD_BYTES));
        }
        line.push('\n');
        self.emit(line);
    }

    pub fn log_sse_open(
        &self,
        method: &str,
        path: &str,
        status: u16,
        elapsed_ms: u128,
        caller: Option<&AuthIdentity>,
    ) {
        let ts = format_utc_ms(SystemTime::now());
        let mut line = format!(
            "{ts} sse_open method={} path={} status={status} ms={elapsed_ms}",
            sanitize_token(method, 32),
            sanitize_token(path, MAX_FIELD_BYTES),
        );
        append_caller(&mut line, caller);
        line.push('\n');
        self.emit(line);
    }

    pub fn log_sse_close(&self, path: &str, elapsed_ms: u128, caller: Option<&AuthIdentity>) {
        let ts = format_utc_ms(SystemTime::now());
        let mut line = format!(
            "{ts} sse_close path={} ms={elapsed_ms}",
            sanitize_token(path, MAX_FIELD_BYTES),
        );
        append_caller(&mut line, caller);
        line.push('\n');
        self.emit(line);
    }

    pub fn log_start(&self, addr: SocketAddr, db_created: bool) {
        let ts = format_utc_ms(SystemTime::now());
        let db = if db_created { "created" } else { "opened" };
        self.emit(format!("{ts} start addr={addr} db={db}\n"));
    }

    pub fn log_stop(&self, error: Option<&str>) {
        let ts = format_utc_ms(SystemTime::now());
        let line = match error {
            None => format!("{ts} stop reason=graceful\n"),
            Some(err) => format!(
                "{ts} stop reason=error detail={}\n",
                format_quoted(err, MAX_FIELD_BYTES)
            ),
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        let _ = self.send_bounded(LogMsg::Line(line), deadline);
    }

    pub fn log_job_error(&self, job: &str, reason: &str) {
        let ts = format_utc_ms(SystemTime::now());
        self.emit(format!(
            "{ts} job_error job={} reason={}\n",
            sanitize_token(job, 64),
            format_quoted(reason, MAX_FIELD_BYTES),
        ));
    }

    pub fn log_lifecycle(&self, event: &str, detail: Option<&str>) {
        let ts = format_utc_ms(SystemTime::now());
        let mut line = format!("{ts} {}", sanitize_token(event, 64));
        if let Some(d) = detail {
            line.push_str(" detail=");
            line.push_str(&format_quoted(d, MAX_FIELD_BYTES));
        }
        line.push('\n');
        self.emit(line);
    }
}

struct FileWriter {
    home: PathBuf,
    cfg: LogConfig,
    file: Option<File>,
    current_size: u64,
    disabled: bool,
}

impl FileWriter {
    fn new(home: PathBuf, cfg: LogConfig) -> Self {
        prune_rotated(&home, cfg);
        let (file, current_size) = open_and_measure(&home.join(LOG_FILE_NAME));
        Self {
            home,
            cfg,
            file,
            current_size,
            disabled: false,
        }
    }

    fn prune_now(&self) {
        prune_rotated(&self.home, self.cfg);
    }

    fn write_line(&mut self, line: &str) {
        if self.disabled {
            return;
        }
        if self.file.is_none() {
            let (file, size) = open_and_measure(&self.home.join(LOG_FILE_NAME));
            self.file = file;
            self.current_size = size;
        }
        if self.file.is_none() {
            return;
        }
        let bytes = line.as_bytes();
        if self.current_size > 0
            && self.current_size.saturating_add(bytes.len() as u64) > self.cfg.max_bytes
        {
            self.rotate();
            if self.disabled {
                return;
            }
        }
        if let Some(file) = self.file.as_mut() {
            if file.write_all(bytes).is_ok() {
                self.current_size = self.current_size.saturating_add(bytes.len() as u64);
            } else {
                self.file = None;
                self.current_size = 0;
            }
        }
    }

    fn rotate(&mut self) {
        self.file = None;
        self.current_size = 0;
        let active = self.home.join(LOG_FILE_NAME);
        let rotated = if self.cfg.max_files == 0 {
            std::fs::remove_file(&active).is_ok()
        } else {
            let stamp = format_file_stamp(SystemTime::now());
            let mut ok = false;
            for seq in 0u64..1000 {
                let candidate = self.home.join(format!("{LOG_FILE_NAME}.{stamp}-{seq}"));
                if !candidate.exists() {
                    ok = std::fs::rename(&active, &candidate).is_ok();
                    break;
                }
            }
            ok
        };
        if rotated {
            prune_rotated(&self.home, self.cfg);
            let (file, size) = open_and_measure(&active);
            self.file = file;
            self.current_size = size;
        } else if let Ok(file) = truncate_log_file(&active) {
            // Rename failed: truncate in place rather than reopening the oversized file.
            self.file = Some(file);
            self.current_size = 0;
        } else {
            // Both rename and truncate failed: stop writing to prevent unbounded growth.
            self.disabled = true;
        }
    }
}

fn open_and_measure(path: &Path) -> (Option<File>, u64) {
    match open_log_file(path) {
        Ok(file) => {
            let size = file.metadata().map(|m| m.len()).unwrap_or(0);
            (Some(file), size)
        }
        Err(_) => (None, 0),
    }
}

fn truncate_log_file(path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.write(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = (y - era * 400) as u64;
    let m = month as u64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + day as u64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe as i64 - 719_468
}

fn parse_file_stamp(name: &str) -> Option<(SystemTime, u64)> {
    let rest = name.strip_prefix("requests.log.")?;
    let (stamp, seq_str) = rest.split_once('-')?;
    if seq_str.is_empty() || !seq_str.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let seq = seq_str.parse::<u64>().ok()?;
    let b = stamp.as_bytes();
    if b.len() != 19
        || !b[..8].iter().all(u8::is_ascii_digit)
        || b[8] != b'T'
        || !b[9..18].iter().all(u8::is_ascii_digit)
        || b[18] != b'Z'
    {
        return None;
    }
    let year: i64 = stamp[0..4].parse().ok()?;
    let month: u32 = stamp[4..6].parse().ok()?;
    let day: u32 = stamp[6..8].parse().ok()?;
    let hour: u64 = stamp[9..11].parse().ok()?;
    let min: u64 = stamp[11..13].parse().ok()?;
    let sec: u64 = stamp[13..15].parse().ok()?;
    let millis: u32 = stamp[15..18].parse().ok()?;
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || min > 59
        || sec > 59
        || millis > 999
    {
        return None;
    }
    let days = days_from_civil(year, month, day);
    if days < 0 {
        return None;
    }
    let secs = (days as u64).checked_mul(86_400)? + hour * 3600 + min * 60 + sec;
    let time = UNIX_EPOCH.checked_add(Duration::new(secs, millis * 1_000_000))?;
    Some((time, seq))
}

fn prune_rotated(home: &Path, cfg: LogConfig) {
    let Ok(entries) = std::fs::read_dir(home) else {
        return;
    };
    let now = SystemTime::now();
    let max_age = Duration::from_secs(cfg.max_age_secs);
    let mut kept: Vec<(SystemTime, u64, PathBuf)> = Vec::new();

    for entry in entries.flatten() {
        let name_os = entry.file_name();
        let Some(name) = name_os.to_str() else {
            continue;
        };
        let Some((stamp_time, seq)) = parse_file_stamp(name) else {
            continue;
        };
        let path = entry.path();
        // Never remove a file stamped in the future; age-prune only expired past stamps.
        if let Ok(age) = now.duration_since(stamp_time)
            && age > max_age
        {
            let _ = std::fs::remove_file(&path);
            continue;
        }
        kept.push((stamp_time, seq, path));
    }

    // Order newest-first by filename stamp, then numeric seq.
    kept.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    for (stamp_time, _, path) in kept.into_iter().skip(cfg.max_files) {
        if stamp_time <= now {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn open_log_file(path: &Path) -> std::io::Result<File> {
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)
}

fn role_str(role: TokenRole) -> &'static str {
    match role {
        TokenRole::Human => "human",
        TokenRole::Controller => "controller",
        TokenRole::Pilot => "pilot",
    }
}

fn append_caller(line: &mut String, caller: Option<&AuthIdentity>) {
    match caller {
        Some(id) => {
            line.push_str(" role=");
            line.push_str(role_str(id.role));
            if let Some(tower) = id.tower_id.as_deref().filter(|s| !s.is_empty()) {
                line.push_str(" tower=");
                line.push_str(&sanitize_token(tower, 128));
            }
            if let Some(flight) = id.flight_id.as_deref().filter(|s| !s.is_empty()) {
                line.push_str(" flight=");
                line.push_str(&sanitize_token(flight, 128));
            }
        }
        None => {
            line.push_str(" role=anonymous");
        }
    }
}

fn truncate_utf8(s: &str, max_bytes: usize) -> (&str, bool) {
    if s.len() <= max_bytes {
        return (s, false);
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    (&s[..end], true)
}

fn sanitize_token(raw: &str, max_bytes: usize) -> String {
    let (slice, truncated) = truncate_utf8(raw, max_bytes);
    let mut out = String::with_capacity(slice.len() + if truncated { 3 } else { 0 });
    for ch in slice.chars() {
        if ch.is_control() || ch.is_whitespace() {
            out.push('_');
        } else {
            out.push(ch);
        }
    }
    if truncated {
        out.push_str("...");
    }
    out
}

fn format_quoted(raw: &str, max_bytes: usize) -> String {
    let (slice, truncated) = truncate_utf8(raw, max_bytes);
    let mut out = String::with_capacity(slice.len() + 8);
    out.push('"');
    for ch in slice.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if c.is_control() || c == '\u{2028}' || c == '\u{2029}' => out.push(' '),
            c => out.push(c),
        }
    }
    if truncated {
        out.push_str("...");
    }
    out.push('"');
    out
}

fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    (y, m as u32, d as u32)
}

fn utc_parts(time: SystemTime) -> (i64, u32, u32, u64, u64, u64, u32) {
    let dur = time.duration_since(UNIX_EPOCH).unwrap_or_default();
    let total_secs = dur.as_secs();
    let millis = dur.subsec_millis();
    let days = (total_secs / 86_400) as i64;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3600;
    let min = (secs_of_day % 3600) / 60;
    let sec = secs_of_day % 60;
    let (year, month, day) = civil_from_days(days);
    (year, month, day, hour, min, sec, millis)
}

pub(crate) fn format_utc_ms(time: SystemTime) -> String {
    let (year, month, day, hour, min, sec, millis) = utc_parts(time);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

fn format_file_stamp(time: SystemTime) -> String {
    let (year, month, day, hour, min, sec, millis) = utc_parts(time);
    format!("{year:04}{month:02}{day:02}T{hour:02}{min:02}{sec:02}{millis:03}Z")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "airport-log-unit-{tag}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn config_from_env_parses_overrides_and_falls_back_on_invalid_or_zero() {
        let empty = HashMap::<&str, &str>::new();
        assert_eq!(
            LogConfig::from_lookup(|k| empty.get(k).map(|s| (*s).to_string())),
            LogConfig::default()
        );

        let invalid = HashMap::from([
            ("AIRPORT_LOG_MAX_BYTES", "0"),
            ("AIRPORT_LOG_MAX_FILES", "abc"),
            ("AIRPORT_LOG_MAX_AGE_SECS", "0"),
        ]);
        assert_eq!(
            LogConfig::from_lookup(|k| invalid.get(k).map(|s| (*s).to_string())),
            LogConfig::default()
        );

        let valid = HashMap::from([
            ("AIRPORT_LOG_MAX_BYTES", "4096"),
            ("AIRPORT_LOG_MAX_FILES", "0"),
            ("AIRPORT_LOG_MAX_AGE_SECS", "300"),
        ]);
        assert_eq!(
            LogConfig::from_lookup(|k| valid.get(k).map(|s| (*s).to_string())),
            LogConfig {
                max_bytes: 4096,
                max_files: 0,
                max_age_secs: 300,
            }
        );
    }

    #[test]
    fn logs_job_error_lifecycle_and_error_stop_as_single_sanitized_lines() {
        let dir = temp_dir("helpers");
        let log = RequestLog::open(&dir, LogConfig::default());
        log.log_job_error("backup", "disk \"full\"\nretry\tsoon");
        log.log_lifecycle("scheduled_restart", Some("idle"));
        log.log_stop(Some("listener failed\r\nnow"));
        log.flush();

        let text = std::fs::read_to_string(dir.join(LOG_FILE_NAME)).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 3);
        assert!(lines[0].ends_with(r#" job_error job=backup reason="disk \"full\"\nretry\tsoon""#));
        assert!(lines[1].ends_with(r#" scheduled_restart detail="idle""#));
        assert!(lines[2].ends_with(r#" stop reason=error detail="listener failed\r\nnow""#));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn unwritable_log_home_drops_writes_without_panicking() {
        use crate::routes::{AppState, build_router};
        use crate::store::{Store, StoreConfig};
        use axum::body::Body;
        use axum::http::{Request, StatusCode};
        use http_body_util::BodyExt;
        use tokio::sync::{broadcast, watch};
        use tower::ServiceExt;

        let dir = temp_dir("unwritable");
        let db_dir = dir.join("store");
        std::fs::create_dir_all(&db_dir).unwrap();
        let store = Arc::new(
            Store::open(&db_dir.join("airport.db"), &db_dir, StoreConfig::default()).unwrap(),
        );
        let blocking_file = dir.join("not-a-directory");
        std::fs::write(&blocking_file, b"file").unwrap();

        let log = RequestLog::open(&blocking_file, LogConfig::default());
        let (events_tx, _) = broadcast::channel(8);
        let (shutdown_tx, _) = watch::channel(false);
        let app = build_router(AppState {
            store,
            events_tx,
            shutdown_tx,
            on_delivery_acked: None,
            request_log: log.clone(),
            in_flight: crate::restart::InFlightTracker::new(),
        });

        let req = Request::builder()
            .uri("/api/v1/health")
            .body(Body::empty())
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        let parsed: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["status"], "ok");

        log.log_job_error("backup", "failed");
        assert!(
            log.flush(),
            "writer thread must stay alive and drop I/O errors instead of panicking"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn full_queue_drops_lines_without_blocking_request_thread() {
        let (tx, _rx) = mpsc::sync_channel::<LogMsg>(4);
        let log = RequestLog { tx: Some(tx) };
        let started = std::time::Instant::now();
        for i in 0..500 {
            log.log_request("GET", &format!("/api/v1/flood-{i}"), 200, 0, None, None);
        }
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "emit must drop excess lines instead of blocking"
        );
    }

    #[test]
    fn sanitizes_unicode_controls_line_separators_and_utf8_truncation() {
        assert_eq!(
            sanitize_token("t-1\u{2028}evil\u{2029}line\u{0085}\u{00A0}end", 128),
            "t-1_evil_line__end"
        );
        assert_eq!(
            format_quoted("bad\u{2028}row\u{2029}ctrl\u{009B}ok", 128),
            "\"bad row ctrl ok\""
        );
        let tok = sanitize_token(&format!("/{}", "é".repeat(200)), MAX_FIELD_BYTES);
        assert!(tok.ends_with("...") && tok.len() <= MAX_FIELD_BYTES + 3);
        let quoted = format_quoted(&"x".repeat(300), MAX_FIELD_BYTES);
        assert!(
            quoted.starts_with('"')
                && quoted.ends_with("...\"")
                && quoted.len() == MAX_FIELD_BYTES + 5
        );
    }

    #[test]
    fn classifies_server_errors_to_safe_categories_without_raw_text() {
        use axum::http::StatusCode as S;
        for (status, msg, want) in [
            (S::NOT_IMPLEMENTED, "not implemented", "not_implemented"),
            (
                S::INTERNAL_SERVER_ERROR,
                "invalid type: string \"SECRET_USER_NOTE\", expected u64",
                "json_decode_error",
            ),
            (
                S::INTERNAL_SERVER_ERROR,
                "write /private/home/tokens/tok_1.tok: Permission denied (os error 13)",
                "io_error",
            ),
            (
                S::INTERNAL_SERVER_ERROR,
                "database is locked",
                "sqlite_error",
            ),
            (S::INTERNAL_SERVER_ERROR, "mutex poisoned", "lock_poisoned"),
            (
                S::INTERNAL_SERVER_ERROR,
                "SECRET_STORED_TEXT_999",
                "internal_error",
            ),
        ] {
            assert_eq!(classify_server_error(status, msg), want);
        }
    }

    #[cfg(unix)]
    #[test]
    fn failed_rename_during_rotation_never_reopens_oversized_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = temp_dir("rename-fail");
        let log = RequestLog::open(
            &dir,
            LogConfig {
                max_bytes: 120,
                max_files: 3,
                max_age_secs: 86_400,
            },
        );
        log.log_request("GET", "/api/v1/first-line-before-lock", 200, 1, None, None);
        assert!(log.flush());

        // Make directory read-only so fs::rename fails during rotation.
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
        for i in 0..10 {
            log.log_request(
                "GET",
                &format!("/api/v1/after-lock-{i}"),
                200,
                1,
                None,
                None,
            );
        }
        assert!(log.flush());
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();

        let size = std::fs::metadata(dir.join(LOG_FILE_NAME)).unwrap().len();
        assert!(
            size <= 200,
            "requests.log must not keep growing when rename fails (got {size} bytes)"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pruning_orders_and_ages_by_filename_stamp_and_keeps_future_stamps() {
        let dir = temp_dir("stamp-prune");
        let old_stamp_fresh_mtime = dir.join("requests.log.20200101T000000000Z-0");
        let future_stamp = dir.join("requests.log.20990101T000000000Z-0");
        std::fs::write(&old_stamp_fresh_mtime, "old\n").unwrap();
        std::fs::write(&future_stamp, "future\n").unwrap();

        let log = RequestLog::open(
            &dir,
            LogConfig {
                max_bytes: DEFAULT_LOG_MAX_BYTES,
                max_files: 5,
                max_age_secs: 60,
            },
        );
        assert!(log.flush());

        assert!(
            !old_stamp_fresh_mtime.exists(),
            "expired filename stamp must be pruned even when file mtime is fresh"
        );
        assert!(
            future_stamp.exists(),
            "future-stamped rotated file must never be removed by age pruning"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stop_line_is_delivered_when_queue_is_full_and_flush_succeeds() {
        let (tx, rx) = mpsc::sync_channel::<LogMsg>(1);
        tx.try_send(LogMsg::Line("filler\n".into())).unwrap();
        let log = RequestLog { tx: Some(tx) };

        let drainer = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(20));
            let mut lines = Vec::new();
            while let Ok(msg) = rx.recv_timeout(Duration::from_millis(200)) {
                match msg {
                    LogMsg::Line(l) => lines.push(l),
                    LogMsg::Flush(ack) => {
                        let _ = ack.try_send(());
                        break;
                    }
                }
            }
            lines
        });

        log.log_stop(None);
        assert!(log.flush());
        let lines = drainer.join().unwrap();
        assert!(
            lines.iter().any(|l| l.ends_with(" stop reason=graceful\n")),
            "stop line must not be dropped on a full queue when flush succeeds: {lines:?}"
        );
    }

    #[test]
    fn idle_writer_thread_prunes_expired_files_on_periodic_wake() {
        let dir = temp_dir("periodic-prune");
        let log = RequestLog::open_with_prune_interval(
            &dir,
            LogConfig {
                max_bytes: DEFAULT_LOG_MAX_BYTES,
                max_files: 5,
                max_age_secs: 60,
            },
            Duration::from_millis(30),
        );
        assert!(log.flush());

        let stale = dir.join("requests.log.20200101T000000000Z-0");
        std::fs::write(&stale, "stale\n").unwrap();

        let deadline = std::time::Instant::now() + Duration::from_millis(400);
        while std::time::Instant::now() < deadline && stale.exists() {
            std::thread::sleep(Duration::from_millis(15));
        }
        assert!(
            !stale.exists(),
            "idle writer thread must prune expired rotated files on periodic wake"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }
}
