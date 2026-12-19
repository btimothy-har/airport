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
    let store =
        Arc::new(Store::open(&db_dir.join("airport.db"), &db_dir, StoreConfig::default()).unwrap());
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
        quoted.starts_with('"') && quoted.ends_with("...\"") && quoted.len() == MAX_FIELD_BYTES + 5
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
