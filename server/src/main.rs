use airport_server::backup::{
    BackupConfig, backup_database, cleanup_stale_staging_dirs, spawn_backup_loop,
};
use airport_server::log::{LogConfig, RequestLog};
use airport_server::restart::{
    InFlightTracker, RestartConfig, TokioClock, wait_for_scheduled_restart,
};
use airport_server::routes::{AppState, build_router};
use airport_server::store::{HomeLock, Store, StoreConfig, server_home, set_mode};
use std::fs::{File, TryLockError};
use std::io::ErrorKind;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, watch};

fn write_server_url(home: &Path, addr: SocketAddr) -> Result<String, String> {
    let url = if addr.is_ipv6() {
        format!("http://[{}]:{}\n", addr.ip(), addr.port())
    } else {
        format!("http://{}:{}\n", addr.ip(), addr.port())
    };
    let tmp = home.join(format!("server.url.{}", std::process::id()));
    let dst = home.join("server.url");
    std::fs::write(&tmp, &url).map_err(|e| format!("write server.url: {e}"))?;
    set_mode(&tmp, 0o600)?;
    std::fs::rename(&tmp, &dst).map_err(|e| format!("rename server.url: {e}"))?;
    Ok(url)
}

fn remove_server_url_if_matches(home: &Path, expected: &str) {
    let dst = home.join("server.url");
    if let Ok(current) = std::fs::read_to_string(&dst)
        && current == expected
    {
        let _ = std::fs::remove_file(&dst);
    }
}

fn parse_loopback_url(raw: &str) -> Option<(String, SocketAddr)> {
    let trimmed = raw.trim();
    let authority = trimmed.strip_prefix("http://")?;
    let addr: SocketAddr = authority.parse().ok()?;
    if !addr.ip().is_loopback() {
        return None;
    }
    Some((trimmed.to_string(), addr))
}

async fn check_health(addr: SocketAddr) -> bool {
    let probe = async {
        let mut stream = TcpStream::connect(addr).await.ok()?;
        let req =
            format!("GET /api/v1/health HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n\r\n");
        stream.write_all(req.as_bytes()).await.ok()?;
        let mut buf = Vec::new();
        stream.take(8192).read_to_end(&mut buf).await.ok()?;
        let text = std::str::from_utf8(&buf).ok()?;
        let (head, body) = text.split_once("\r\n\r\n")?;
        let mut status_parts = head.lines().next()?.split_whitespace();
        if !matches!(
            (status_parts.next(), status_parts.next()),
            (Some("HTTP/1.1" | "HTTP/1.0"), Some("200"))
        ) {
            return None;
        }
        let parsed: airport_server::contract::HealthResponse =
            serde_json::from_str(body.trim()).ok()?;
        (parsed.status == "ok").then_some(())
    };
    tokio::time::timeout(Duration::from_secs(2), probe)
        .await
        .ok()
        .flatten()
        .is_some()
}

async fn status() -> Result<String, String> {
    let home = server_home()?;
    let lock_file = match File::open(home.join("server.lock")) {
        Ok(file) => file,
        Err(e) if e.kind() == ErrorKind::NotFound => return Err("not running".into()),
        Err(e) => return Err(format!("open server.lock: {e}")),
    };
    match lock_file.try_lock_shared() {
        Ok(()) => return Err("not running".into()),
        Err(TryLockError::WouldBlock) => {}
        Err(TryLockError::Error(e)) => return Err(format!("check server.lock: {e}")),
    }

    let raw_url =
        std::fs::read_to_string(home.join("server.url")).map_err(|_| "not running".to_string())?;
    let (url, addr) = parse_loopback_url(&raw_url).ok_or_else(|| "not running".to_string())?;
    if check_health(addr).await {
        Ok(url)
    } else {
        Err("not running".into())
    }
}
async fn shutdown_signal(
    shutdown_tx: watch::Sender<bool>,
    restart_cfg: Option<RestartConfig>,
    in_flight: InFlightTracker,
    request_log: RequestLog,
) {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    let scheduled = async {
        match restart_cfg {
            Some(cfg) => {
                wait_for_scheduled_restart(&cfg, &in_flight, &TokioClock, &request_log).await
            }
            None => std::future::pending().await,
        }
    };

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
        _ = scheduled => {
            eprintln!("airport-server serve: restarting on schedule");
            request_log.log_lifecycle("scheduled_restart", Some("restarting on schedule"));
        }
    }
    let _ = shutdown_tx.send_replace(true);
}

fn server_db_path(home: &Path) -> PathBuf {
    std::env::var("AIRPORT_SERVER_DB_PATH")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join("airport.db"))
}
fn resolve_abs(path: PathBuf) -> Result<PathBuf, String> {
    if path.is_absolute() {
        Ok(path)
    } else {
        let cwd = std::env::current_dir().map_err(|e| format!("current_dir: {e}"))?;
        Ok(cwd.join(path))
    }
}

fn resolve_human_token_path(home: &Path) -> Result<PathBuf, String> {
    if let Ok(v) = std::env::var("AIRPORT_ADMIN_TOKEN_FILE")
        && !v.trim().is_empty()
    {
        return resolve_abs(PathBuf::from(v.trim()));
    }
    if let Ok(v) = std::env::var("XDG_CONFIG_HOME")
        && !v.trim().is_empty()
    {
        return Ok(resolve_abs(PathBuf::from(v.trim()))?
            .join("airport")
            .join("human-token"));
    }
    let user_home = std::env::var("HOME")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .ok_or("AIRPORT_ADMIN_TOKEN_FILE, XDG_CONFIG_HOME, or HOME must be set")?;
    let default_home = PathBuf::from(&user_home).join(".local/state/airport-server");
    if home != default_home {
        return Err(format!(
            "server home {} is not ~/.local/state/airport-server; set AIRPORT_ADMIN_TOKEN_FILE or XDG_CONFIG_HOME to tell airport-server where to read/write human-token",
            home.display()
        ));
    }
    Ok(PathBuf::from(user_home)
        .join(".config")
        .join("airport")
        .join("human-token"))
}

async fn serve() -> Result<(), String> {
    let bind_raw = std::env::var("AIRPORT_BIND").unwrap_or_else(|_| "127.0.0.1:7420".into());
    let bind_addr: SocketAddr = bind_raw
        .parse()
        .map_err(|e| format!("invalid AIRPORT_BIND '{bind_raw}': {e}"))?;
    if !bind_addr.ip().is_loopback() {
        return Err(format!("refusing non-loopback AIRPORT_BIND '{bind_raw}'"));
    }

    let home = server_home()?;
    let human_token_path = resolve_human_token_path(&home)?;
    let db_path = server_db_path(&home);
    let retention_secs = std::env::var("AIRPORT_EVENT_RETENTION_SECS")
        .ok()
        .and_then(|v| v.parse::<i64>().ok())
        .unwrap_or(86_400);
    let max_rows = std::env::var("AIRPORT_EVENT_MAX_ROWS")
        .ok()
        .and_then(|v| v.parse::<i64>().ok());
    let cfg = StoreConfig {
        retention_secs,
        max_rows,
    };

    // Lock the home before opening SQLite; keep an existing home's permissions untouched until Store::open succeeds.
    let home_existed = home.exists();
    if !home_existed {
        std::fs::create_dir_all(&home).map_err(|e| format!("create AIRPORT_SERVER_HOME: {e}"))?;
        set_mode(&home, 0o700)?;
    }
    let mut home_lock = HomeLock::acquire(&home)?;
    let store = Arc::new(Store::open(&db_path, &home, &human_token_path, cfg)?);
    if home_existed {
        set_mode(&home, 0o700)?;
    }

    let listener = TcpListener::bind(bind_addr)
        .await
        .map_err(|e| format!("bind {bind_addr}: {e}"))?;
    let actual_addr = listener
        .local_addr()
        .map_err(|e| format!("local_addr: {e}"))?;
    let url_file_contents = write_server_url(&home, actual_addr)?;
    home_lock.keep();

    let action = if store.database_created() {
        "created new empty database"
    } else {
        "opened existing database"
    };
    if db_path == home.join("airport.db") {
        println!("airport-server serve: {action} in {}", home.display());
    } else {
        println!(
            "airport-server serve: {action} at {} (server home: {})",
            db_path.display(),
            home.display()
        );
    }

    let request_log = RequestLog::open(&home, LogConfig::from_env());
    request_log.log_start(actual_addr, store.database_created());

    let (events_tx, _) = broadcast::channel(256);
    let (shutdown_tx, _) = watch::channel(false);
    cleanup_stale_staging_dirs(&home, &request_log);
    let backup_cfg = BackupConfig::from_env();
    let backup_task = spawn_backup_loop(
        db_path,
        home.clone(),
        backup_cfg,
        shutdown_tx.subscribe(),
        request_log.clone(),
    );
    let in_flight = InFlightTracker::new();
    let restart_cfg = RestartConfig::from_env();
    let connections = airport_server::connections::ConnectionRegistry::new();
    let presence = airport_server::connections::PresenceConfig::from_env();
    airport_server::agents::sessions::store::transition_sessions_on_boot(
        Arc::clone(&store),
        &events_tx,
        Arc::clone(&connections),
        shutdown_tx.clone(),
        request_log.clone(),
        presence.restart_grace_ms,
    )?;
    let inbox_notifier = Arc::new(airport_server::agents::towers::InboxNotifier::new(
        Arc::clone(&store),
        events_tx.clone(),
    ));
    inbox_notifier.seed_at_boot();
    let inbox_watcher = Arc::clone(&inbox_notifier)
        .spawn_event_watcher(events_tx.subscribe(), shutdown_tx.subscribe());
    let app = build_router(AppState {
        store,
        events_tx,
        shutdown_tx: shutdown_tx.clone(),
        on_delivery_acked: None,
        request_log: request_log.clone(),
        in_flight: in_flight.clone(),
        connections,
        presence,
        inbox_notifier,
    });
    let serve_result = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal(
            shutdown_tx,
            restart_cfg,
            in_flight,
            request_log.clone(),
        ))
        .await
        .map_err(|e| format!("serve: {e}"));
    if let Some(handle) = backup_task {
        let _ = handle.await;
    }
    let _ = inbox_watcher.await;
    request_log.log_stop(serve_result.as_ref().err().map(String::as_str));
    request_log.flush();
    // Remove server.url before home_lock drops at scope end: a successor on the same fixed port
    // writes identical content, so removing after lock release could delete the new server's address.
    remove_server_url_if_matches(&home, &url_file_contents);
    serve_result
}

#[tokio::main]
async fn main() -> ExitCode {
    let mut args = std::env::args_os().skip(1);
    match args.next().as_deref().and_then(std::ffi::OsStr::to_str) {
        Some("openapi") => {
            print!("{}", airport_server::openapi::openapi_json());
            ExitCode::SUCCESS
        }
        Some("serve") => match serve().await {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("airport-server serve: {e}");
                ExitCode::FAILURE
            }
        },
        Some("status") => {
            if args.next().is_some() {
                eprintln!("usage: airport-server status");
                return ExitCode::FAILURE;
            }
            match status().await {
                Ok(url) => {
                    println!("{url}");
                    ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("airport-server status: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        #[cfg(unix)]
        Some("migrate") => match airport_server::import::migrate(args, server_home()) {
            Ok(report) => {
                for warning in report.warnings {
                    eprintln!("airport-server migrate: warning: {warning}");
                }
                print!("{}", report.proof);
                ExitCode::SUCCESS
            }
            Err(err) => {
                for warning in err.warnings {
                    eprintln!("airport-server migrate: warning: {warning}");
                }
                eprintln!("airport-server migrate: {}", err.message);
                ExitCode::FAILURE
            }
        },
        #[cfg(not(unix))]
        Some("migrate") => {
            eprintln!("airport-server migrate: offline migration is supported on Unix only");
            ExitCode::FAILURE
        }
        Some("backup") => {
            let dest = match (args.next(), args.next()) {
                (Some(d), None) if !d.is_empty() => PathBuf::from(d),
                _ => {
                    eprintln!("usage: airport-server backup <destination>");
                    return ExitCode::FAILURE;
                }
            };
            match server_home().and_then(|home| backup_database(&server_db_path(&home), &dest)) {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("airport-server backup: {e}");
                    ExitCode::FAILURE
                }
            }
        }
        _ => {
            eprintln!("usage: airport-server <serve|status|openapi|migrate|backup>");
            ExitCode::FAILURE
        }
    }
}
