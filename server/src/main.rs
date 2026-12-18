use airport_server::routes::{AppState, build_router};
use airport_server::store::{Store, StoreConfig, set_mode};
use std::fs::{File, OpenOptions, TryLockError};
use std::io::ErrorKind;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, watch};

fn server_home() -> Result<PathBuf, String> {
    if let Ok(v) = std::env::var("AIRPORT_SERVER_HOME")
        && !v.trim().is_empty()
    {
        return Ok(PathBuf::from(v));
    }
    if let Ok(v) = std::env::var("XDG_STATE_HOME")
        && !v.trim().is_empty()
    {
        return Ok(PathBuf::from(v).join("airport-server"));
    }
    let home = std::env::var("HOME")
        .map_err(|_| "AIRPORT_SERVER_HOME, XDG_STATE_HOME, or HOME must be set")?;
    Ok(PathBuf::from(home).join(".local/state/airport-server"))
}

struct HomeLock {
    _file: File,
    path: PathBuf,
    remove_on_drop: bool,
}

impl HomeLock {
    fn acquire(home: &Path) -> Result<Self, String> {
        let path = home.join("server.lock");
        let mut opts = OpenOptions::new();
        opts.read(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let (file, created) = match opts.create_new(true).open(&path) {
            Ok(file) => (file, true),
            Err(e) if e.kind() == ErrorKind::AlreadyExists => {
                let file = OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(&path)
                    .map_err(|e| format!("open server.lock: {e}"))?;
                (file, false)
            }
            Err(e) => return Err(format!("create server.lock: {e}")),
        };
        for attempt in 0..5 {
            match file.try_lock() {
                Ok(()) => {
                    return Ok(Self {
                        _file: file,
                        path,
                        remove_on_drop: created,
                    });
                }
                // Retry briefly so a momentary `status` shared-lock probe cannot falsely refuse `serve`.
                Err(TryLockError::WouldBlock) if attempt < 4 => {
                    std::thread::sleep(Duration::from_millis(20));
                }
                Err(TryLockError::WouldBlock) => {
                    return Err("server already running for this home".into());
                }
                Err(TryLockError::Error(e)) => return Err(format!("lock server.lock: {e}")),
            }
        }
        Err("server already running for this home".into())
    }
}
impl Drop for HomeLock {
    fn drop(&mut self) {
        if self.remove_on_drop {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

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
async fn shutdown_signal(shutdown_tx: watch::Sender<bool>) {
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

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }
    let _ = shutdown_tx.send_replace(true);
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
    let db_path = std::env::var("AIRPORT_SERVER_DB_PATH")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join("airport.db"));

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
    let store = Arc::new(Store::open(&db_path, &home, cfg)?);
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
    home_lock.remove_on_drop = false;

    let (events_tx, _) = broadcast::channel(256);
    let (shutdown_tx, _) = watch::channel(false);
    let app = build_router(AppState {
        store,
        events_tx,
        shutdown_tx: shutdown_tx.clone(),
        on_delivery_acked: None,
    });

    let serve_result = axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal(shutdown_tx))
        .await
        .map_err(|e| format!("serve: {e}"));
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
        Some("migrate") => match airport_server::import::migrate(args, server_home().ok()) {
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
        _ => {
            eprintln!("usage: airport-server <serve|status|openapi|migrate>");
            ExitCode::FAILURE
        }
    }
}
