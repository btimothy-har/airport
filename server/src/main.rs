use airport_server::routes::{AppState, build_router};
use airport_server::store::{Store, StoreConfig, set_mode};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use tokio::net::TcpListener;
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

fn write_server_url(home: &Path, addr: SocketAddr) -> Result<(), String> {
    let url = if addr.is_ipv6() {
        format!("http://[{}]:{}\n", addr.ip(), addr.port())
    } else {
        format!("http://{}:{}\n", addr.ip(), addr.port())
    };
    let tmp = home.join(format!("server.url.{}", std::process::id()));
    let dst = home.join("server.url");
    std::fs::write(&tmp, url).map_err(|e| format!("write server.url: {e}"))?;
    set_mode(&tmp, 0o600)?;
    std::fs::rename(&tmp, &dst).map_err(|e| format!("rename server.url: {e}"))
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

    // Validate an existing database before touching the folder's permissions so a foreign state folder stays untouched.
    let store = if db_path.exists() {
        let store = Store::open(&db_path, &home, cfg)?;
        std::fs::create_dir_all(&home).map_err(|e| format!("create AIRPORT_SERVER_HOME: {e}"))?;
        set_mode(&home, 0o700)?;
        Arc::new(store)
    } else {
        std::fs::create_dir_all(&home).map_err(|e| format!("create AIRPORT_SERVER_HOME: {e}"))?;
        set_mode(&home, 0o700)?;
        Arc::new(Store::open(&db_path, &home, cfg)?)
    };
    let listener = TcpListener::bind(bind_addr)
        .await
        .map_err(|e| format!("bind {bind_addr}: {e}"))?;
    let actual_addr = listener
        .local_addr()
        .map_err(|e| format!("local_addr: {e}"))?;
    write_server_url(&home, actual_addr)?;

    let (events_tx, _) = broadcast::channel(256);
    let (shutdown_tx, _) = watch::channel(false);
    let app = build_router(AppState {
        store,
        events_tx,
        shutdown_tx: shutdown_tx.clone(),
        on_delivery_acked: None,
    });

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal(shutdown_tx))
        .await
        .map_err(|e| format!("serve: {e}"))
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
                eprintln!("airport serve: {e}");
                ExitCode::FAILURE
            }
        },
        #[cfg(unix)]
        Some("migrate") => match airport_server::import::migrate(args, server_home().ok()) {
            Ok(report) => {
                for warning in report.warnings {
                    eprintln!("airport migrate: warning: {warning}");
                }
                print!("{}", report.proof);
                ExitCode::SUCCESS
            }
            Err(err) => {
                for warning in err.warnings {
                    eprintln!("airport migrate: warning: {warning}");
                }
                eprintln!("airport migrate: {}", err.message);
                ExitCode::FAILURE
            }
        },
        #[cfg(not(unix))]
        Some("migrate") => {
            eprintln!("airport migrate: offline migration is supported on Unix only");
            ExitCode::FAILURE
        }
        _ => {
            eprintln!("usage: airport <serve|openapi|migrate>");
            ExitCode::FAILURE
        }
    }
}
