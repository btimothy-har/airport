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

fn split_rotated_name(name: &str) -> Option<(&str, u64)> {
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
    Some((stamp, seq))
}

fn prune_rotated(home: &Path, cfg: LogConfig) {
    let Ok(entries) = std::fs::read_dir(home) else {
        return;
    };
    let now = SystemTime::now();
    let now_stamp = format_file_stamp(now);
    let cutoff_stamp = format_file_stamp(
        now.checked_sub(Duration::from_secs(cfg.max_age_secs))
            .unwrap_or(UNIX_EPOCH),
    );
    let mut kept: Vec<(String, u64, PathBuf)> = Vec::new();

    for entry in entries.flatten() {
        let name_os = entry.file_name();
        let Some(name) = name_os.to_str() else {
            continue;
        };
        let Some((stamp, seq)) = split_rotated_name(name) else {
            continue;
        };
        let path = entry.path();
        // Never remove a file stamped in the future; age-prune only stamps older than the cutoff.
        if stamp <= now_stamp.as_str() && stamp < cutoff_stamp.as_str() {
            let _ = std::fs::remove_file(&path);
            continue;
        }
        kept.push((stamp.to_string(), seq, path));
    }

    // Order newest-first by fixed-width UTC filename stamp, then numeric seq.
    kept.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

    for (stamp, _, path) in kept.into_iter().skip(cfg.max_files) {
        if stamp.as_str() <= now_stamp.as_str() {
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

pub(crate) fn format_utc_ms(time: SystemTime) -> String {
    let (year, month, day, hour, min, sec, millis) = crate::utc::utc_parts(time);
    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}.{millis:03}Z")
}

fn format_file_stamp(time: SystemTime) -> String {
    let (year, month, day, hour, min, sec, millis) = crate::utc::utc_parts(time);
    format!("{year:04}{month:02}{day:02}T{hour:02}{min:02}{sec:02}{millis:03}Z")
}

#[cfg(test)]
mod tests;
