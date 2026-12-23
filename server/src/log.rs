use crate::auth::{AuthIdentity, TokenRole};
use crate::store::set_mode;
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use time::OffsetDateTime;
use tracing_appender::non_blocking::{NonBlocking, NonBlockingBuilder, WorkerGuard};
use tracing_appender::rolling::{RollingFileAppender, Rotation};

pub const DEFAULT_LOG_MAX_DAYS: usize = 7;

const MAX_FIELD_BYTES: usize = 256;
const LOG_FILE_PREFIX: &str = "requests.log";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LogConfig {
    pub max_days: usize,
}

impl Default for LogConfig {
    fn default() -> Self {
        Self {
            max_days: DEFAULT_LOG_MAX_DAYS,
        }
    }
}

impl LogConfig {
    pub fn from_env() -> Self {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    pub(crate) fn from_lookup(lookup: impl Fn(&str) -> Option<String>) -> Self {
        let max_days = lookup("AIRPORT_LOG_MAX_DAYS")
            .and_then(|v| v.trim().parse::<usize>().ok())
            .filter(|&v| v > 0)
            .unwrap_or(DEFAULT_LOG_MAX_DAYS);
        Self { max_days }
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
    if status == axum::http::StatusCode::SERVICE_UNAVAILABLE {
        return "herdr_unavailable";
    }
    if status == axum::http::StatusCode::BAD_GATEWAY {
        return if msg.contains("herdr-app") {
            "herdr_app_error"
        } else if msg.contains("could not make") || msg.contains("worktree") {
            "worktree_failed"
        } else if msg.contains("did not start") {
            "launch_failed"
        } else {
            "herdr_error"
        };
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

/// Ensures daily rolling log files created by `tracing-appender` have mode 0600 on Unix.
struct Mode0600Rolling {
    inner: RollingFileAppender,
    home: PathBuf,
    last_date: (i32, u8, u8),
}

impl Mode0600Rolling {
    fn new(inner: RollingFileAppender, home: PathBuf) -> Self {
        let mut this = Self {
            inner,
            home,
            last_date: (0, 0, 0),
        };
        this.enforce_mode_for_today();
        this
    }

    fn enforce_mode_for_today(&mut self) {
        let now = OffsetDateTime::now_utc();
        let today = (now.year(), now.month() as u8, now.day());
        if today != self.last_date {
            let path = self.home.join(format!(
                "{LOG_FILE_PREFIX}.{:04}-{:02}-{:02}",
                today.0, today.1, today.2
            ));
            if path.exists() {
                let _ = set_mode(&path, 0o600);
                self.last_date = today;
            }
        }
    }
}

impl Write for Mode0600Rolling {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(buf)?;
        self.enforce_mode_for_today();
        Ok(n)
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

#[derive(Clone)]
pub struct RequestLog {
    writer: Option<NonBlocking>,
    guard: Arc<Mutex<Option<WorkerGuard>>>,
}

impl RequestLog {
    pub fn noop() -> Self {
        Self {
            writer: None,
            guard: Arc::new(Mutex::new(None)),
        }
    }

    pub fn open(home: &Path, cfg: LogConfig) -> Self {
        let Ok(rolling) = RollingFileAppender::builder()
            .rotation(Rotation::DAILY)
            .filename_prefix(LOG_FILE_PREFIX)
            .max_log_files(cfg.max_days)
            .build(home)
        else {
            return Self::noop();
        };
        // Non-blocking and lossy: drops lines when the queue is full so logging never blocks a request.
        let (writer, guard) = NonBlockingBuilder::default()
            .lossy(true)
            .finish(Mode0600Rolling::new(rolling, home.to_path_buf()));
        Self {
            writer: Some(writer),
            guard: Arc::new(Mutex::new(Some(guard))),
        }
    }

    fn emit(&self, line: &str) {
        if let Some(mut writer) = self.writer.clone() {
            let _ = writer.write_all(line.as_bytes());
        }
    }

    /// Flushes all buffered lines by dropping the background worker guard before shutdown exits.
    pub fn flush(&self) {
        if let Ok(mut guard) = self.guard.lock() {
            drop(guard.take());
        }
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
        let ts = format_utc_now();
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
        self.emit(&line);
    }

    pub fn log_sse_open(
        &self,
        method: &str,
        path: &str,
        status: u16,
        elapsed_ms: u128,
        caller: Option<&AuthIdentity>,
    ) {
        let ts = format_utc_now();
        let mut line = format!(
            "{ts} sse_open method={} path={} status={status} ms={elapsed_ms}",
            sanitize_token(method, 32),
            sanitize_token(path, MAX_FIELD_BYTES),
        );
        append_caller(&mut line, caller);
        line.push('\n');
        self.emit(&line);
    }

    pub fn log_sse_close(&self, path: &str, elapsed_ms: u128, caller: Option<&AuthIdentity>) {
        let ts = format_utc_now();
        let mut line = format!(
            "{ts} sse_close path={} ms={elapsed_ms}",
            sanitize_token(path, MAX_FIELD_BYTES),
        );
        append_caller(&mut line, caller);
        line.push('\n');
        self.emit(&line);
    }

    pub fn log_start(&self, addr: SocketAddr, db_created: bool) {
        let ts = format_utc_now();
        let db = if db_created { "created" } else { "opened" };
        self.emit(&format!("{ts} start addr={addr} db={db}\n"));
    }

    pub fn log_stop(&self, error: Option<&str>) {
        let ts = format_utc_now();
        let line = match error {
            None => format!("{ts} stop reason=graceful\n"),
            Some(err) => format!(
                "{ts} stop reason=error detail={}\n",
                format_quoted(err, MAX_FIELD_BYTES)
            ),
        };
        self.emit(&line);
    }

    pub fn log_job_error(&self, job: &str, reason: &str) {
        let ts = format_utc_now();
        self.emit(&format!(
            "{ts} job_error job={} reason={}\n",
            sanitize_token(job, 64),
            format_quoted(reason, MAX_FIELD_BYTES),
        ));
    }

    pub fn log_lifecycle(&self, event: &str, detail: Option<&str>) {
        let ts = format_utc_now();
        let mut line = format!("{ts} {}", sanitize_token(event, 64));
        if let Some(d) = detail {
            line.push_str(" detail=");
            line.push_str(&format_quoted(d, MAX_FIELD_BYTES));
        }
        line.push('\n');
        self.emit(&line);
    }
}

fn format_utc_now() -> String {
    let now = OffsetDateTime::now_utc();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        now.year(),
        now.month() as u8,
        now.day(),
        now.hour(),
        now.minute(),
        now.second(),
        now.millisecond(),
    )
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
            if let Some(flight) = id
                .flight_callsign
                .as_ref()
                .map(airport_protocol::Callsign::as_str)
                .filter(|s| !s.is_empty())
            {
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

#[cfg(test)]
pub(crate) fn read_daily_logs(dir: &Path) -> String {
    let mut files: Vec<PathBuf> = std::fs::read_dir(dir)
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("requests.log."))
        })
        .collect();
    files.sort();
    files
        .into_iter()
        .map(|p| std::fs::read_to_string(p).unwrap())
        .collect::<Vec<_>>()
        .join("")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "airport-log-unit-{tag}-{}-{}",
            std::process::id(),
            OffsetDateTime::now_utc().unix_timestamp_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn config_from_env_parses_max_days_and_falls_back_on_invalid_or_zero() {
        let empty = HashMap::<&str, &str>::new();
        assert_eq!(
            LogConfig::from_lookup(|k| empty.get(k).map(|s| (*s).to_string())),
            LogConfig::default()
        );
        for bad in ["0", "abc", ""] {
            let m = HashMap::from([("AIRPORT_LOG_MAX_DAYS", bad)]);
            assert_eq!(
                LogConfig::from_lookup(|k| m.get(k).map(|s| (*s).to_string())),
                LogConfig::default()
            );
        }
        let valid = HashMap::from([("AIRPORT_LOG_MAX_DAYS", "3")]);
        assert_eq!(
            LogConfig::from_lookup(|k| valid.get(k).map(|s| (*s).to_string())),
            LogConfig { max_days: 3 }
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

        let text = read_daily_logs(&dir);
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
            Store::open_for_test(&db_dir.join("airport.db"), &db_dir, StoreConfig::default())
                .unwrap(),
        );
        let blocking_file = dir.join("not-a-directory");
        std::fs::write(&blocking_file, b"file").unwrap();

        let log = RequestLog::open(&blocking_file, LogConfig::default());
        let (events_tx, _) = broadcast::channel(8);
        let (shutdown_tx, _) = watch::channel(false);
        let herdr = crate::machine::HerdrFeed::new();
        let inbox_notifier = std::sync::Arc::new(crate::agents::towers::InboxNotifier::new(
            std::sync::Arc::clone(&store),
            events_tx.clone(),
            crate::agents::towers::store::ClockConfig::default(),
            std::sync::Arc::clone(&herdr),
        ));
        let app = build_router(AppState {
            store: std::sync::Arc::clone(&store),
            events_tx: events_tx.clone(),
            shutdown_tx: shutdown_tx.clone(),
            on_delivery_acked: None,
            request_log: log.clone(),
            in_flight: crate::restart::InFlightTracker::new(),
            connections: crate::connections::ConnectionRegistry::new(),
            inbox_notifier,
            clock: crate::agents::towers::store::ClockConfig::default(),
            herdr: std::sync::Arc::clone(&herdr),
            machine: std::sync::Arc::new(crate::machine::MachineRuntime::for_tests()),
            plan_checks: crate::machine::plan_checks::PlanCheckCoordinator::new(
                std::sync::Arc::clone(&store),
                events_tx.clone(),
                shutdown_tx.clone(),
                herdr,
                std::sync::Arc::new(crate::machine::MachineRuntime::for_tests()),
            ),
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
        log.flush();
        let _ = std::fs::remove_dir_all(&dir);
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
                S::SERVICE_UNAVAILABLE,
                "cannot reach Herdr core: try again shortly",
                "herdr_unavailable",
            ),
            (
                S::BAD_GATEWAY,
                "herdr-app terminal.park failed: no such tab",
                "herdr_app_error",
            ),
            (
                S::BAD_GATEWAY,
                "flight hawk-1: terminal t1 could not be ended (unavailable)",
                "herdr_error",
            ),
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
}
