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
pub struct CallerSlot(pub Arc<OnceLock<AuthIdentity>>);

/// Response extension attached by `api_error` for 5xx responses so the middleware logs the reason.
#[derive(Clone, Debug)]
pub struct ServerErrorReason(pub String);

/// Response extension attached by `stream_events` on a 200 SSE response so the middleware skips a duplicate `request` line.
#[derive(Clone, Copy, Debug)]
pub struct SseLogged;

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
        let home_dir = home.to_path_buf();
        let (tx, rx) = mpsc::sync_channel::<LogMsg>(CHANNEL_CAPACITY);
        let _ = std::thread::Builder::new()
            .name("airport-request-log".into())
            .spawn(move || {
                let mut writer = FileWriter::new(home_dir, cfg);
                while let Ok(msg) = rx.recv() {
                    match msg {
                        LogMsg::Line(line) => writer.write_line(&line),
                        LogMsg::Flush(ack) => {
                            let _ = ack.try_send(());
                        }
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

    pub fn flush(&self) -> bool {
        let Some(tx) = &self.tx else {
            return true;
        };
        let (ack_tx, ack_rx) = mpsc::sync_channel(1);
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        loop {
            match tx.try_send(LogMsg::Flush(ack_tx.clone())) {
                Ok(()) => break,
                Err(mpsc::TrySendError::Full(_)) => {
                    if std::time::Instant::now() >= deadline {
                        return false;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(mpsc::TrySendError::Disconnected(_)) => return false,
            }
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
        self.emit(line);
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
        }
    }

    fn write_line(&mut self, line: &str) {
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
        if self.cfg.max_files == 0 {
            let _ = std::fs::remove_file(&active);
        } else {
            let stamp = format_file_stamp(SystemTime::now());
            for seq in 0u64..1000 {
                let candidate = self.home.join(format!("{LOG_FILE_NAME}.{stamp}-{seq}"));
                if !candidate.exists() {
                    let _ = std::fs::rename(&active, &candidate);
                    break;
                }
            }
        }
        prune_rotated(&self.home, self.cfg);
        let (file, size) = open_and_measure(&active);
        self.file = file;
        self.current_size = size;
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

fn is_rotated_name(name: &str) -> bool {
    let Some(rest) = name.strip_prefix("requests.log.") else {
        return false;
    };
    let Some((stamp, seq)) = rest.split_once('-') else {
        return false;
    };
    if seq.is_empty() || !seq.bytes().all(|b| b.is_ascii_digit()) {
        return false;
    }
    let b = stamp.as_bytes();
    b.len() == 19
        && b[..8].iter().all(u8::is_ascii_digit)
        && b[8] == b'T'
        && b[9..18].iter().all(u8::is_ascii_digit)
        && b[18] == b'Z'
}

fn rotated_sort_key(name: &str) -> (&str, u64) {
    match name.rsplit_once('-') {
        Some((prefix, tail)) => (prefix, tail.parse::<u64>().unwrap_or(0)),
        None => (name, 0),
    }
}

fn prune_rotated(home: &Path, cfg: LogConfig) {
    let Ok(entries) = std::fs::read_dir(home) else {
        return;
    };
    let now = SystemTime::now();
    let max_age = Duration::from_secs(cfg.max_age_secs);
    let mut kept: Vec<(Option<SystemTime>, String, PathBuf)> = Vec::new();

    for entry in entries.flatten() {
        let name_os = entry.file_name();
        let Some(name) = name_os.to_str() else {
            continue;
        };
        if !is_rotated_name(name) {
            continue;
        }
        let path = entry.path();
        let mtime = entry.metadata().and_then(|m| m.modified()).ok();
        if let Some(mt) = mtime
            && now.duration_since(mt).is_ok_and(|age| age > max_age)
        {
            let _ = std::fs::remove_file(&path);
            continue;
        }
        kept.push((mtime, name.to_string(), path));
    }

    // Sort newest-first by mtime, then by (timestamp prefix, numeric seq) descending.
    kept.sort_by(|a, b| {
        b.0.cmp(&a.0)
            .then_with(|| rotated_sort_key(&b.1).cmp(&rotated_sort_key(&a.1)))
    });

    for (_, _, path) in kept.into_iter().skip(cfg.max_files) {
        let _ = std::fs::remove_file(path);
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
        if ch.is_ascii_control() || ch.is_ascii_whitespace() {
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
            c if c.is_ascii_control() => out.push(' '),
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
    fn formats_utc_timestamps_and_file_stamps() {
        assert_eq!(format_utc_ms(UNIX_EPOCH), "1970-01-01T00:00:00.000Z");
        assert_eq!(format_file_stamp(UNIX_EPOCH), "19700101T000000000Z");
        // 2024-02-29T23:59:59.456Z (leap day)
        let leap = UNIX_EPOCH + Duration::new(1_709_251_199, 456_000_000);
        assert_eq!(format_utc_ms(leap), "2024-02-29T23:59:59.456Z");
        assert_eq!(format_file_stamp(leap), "20240229T235959456Z");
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

    #[test]
    fn truncates_long_paths_and_reasons_on_utf8_boundaries() {
        let long_path = format!("/{}", "é".repeat(200));
        let tok = sanitize_token(&long_path, MAX_FIELD_BYTES);
        assert!(tok.ends_with("..."));
        assert!(tok.len() <= MAX_FIELD_BYTES + 3);

        let long_reason = "x".repeat(300);
        let quoted = format_quoted(&long_reason, MAX_FIELD_BYTES);
        assert!(quoted.starts_with('"') && quoted.ends_with("...\""));
        assert_eq!(quoted.len(), MAX_FIELD_BYTES + 5);
    }

    #[test]
    fn writes_oversized_single_line_without_spinning_and_prunes_excess_files_on_startup() {
        let dir = temp_dir("oversize-startup");
        // Plant 4 leftover rotated files before open with max_files=2.
        for i in 0..4 {
            std::fs::write(
                dir.join(format!("requests.log.20261219T00000000{i}Z-0")),
                "old\n",
            )
            .unwrap();
        }
        let log = RequestLog::open(
            &dir,
            LogConfig {
                max_bytes: 20,
                max_files: 2,
                max_age_secs: 86_400,
            },
        );
        log.log_lifecycle("single_long_event", Some("longer than twenty bytes"));
        log.flush();

        let mut rotated: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with("requests.log."))
            .collect();
        rotated.sort();
        assert_eq!(
            rotated,
            vec![
                "requests.log.20261219T000000002Z-0",
                "requests.log.20261219T000000003Z-0",
            ]
        );
        for name in &rotated {
            assert_eq!(std::fs::read_to_string(dir.join(name)).unwrap(), "old\n");
        }
        let active = std::fs::read_to_string(dir.join(LOG_FILE_NAME)).unwrap();
        assert_eq!(active.lines().count(), 1);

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
        });

        let req = Request::builder()
            .uri("/api/v1/health")
            .body(Body::empty())
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = resp.into_body().collect().await.unwrap().to_bytes();
        assert_eq!(&body[..], br#"{"status":"ok"}"#);

        log.log_job_error("backup", "failed");
        assert!(
            log.flush(),
            "writer thread must stay alive and drop I/O errors instead of panicking"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn flush_drains_queued_lines_before_returning() {
        let dir = temp_dir("flush-drain");
        let log = RequestLog::open(&dir, LogConfig::default());
        for i in 0..200 {
            log.log_request("GET", &format!("/api/v1/item-{i}"), 200, 1, None, None);
        }
        log.log_stop(None);
        assert!(log.flush());

        let text = std::fs::read_to_string(dir.join(LOG_FILE_NAME)).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 201);
        assert!(lines[200].ends_with(" stop reason=graceful"));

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
}
