use crate::{AirportError, Clock, Env, SystemClock, normalize_line};
use airport_protocol::{ErrorResponse, HealthResponse};
use serde::de::DeserializeOwned;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::time::Duration;

pub const SERVER_URL_ENV: &str = "AIRPORT_SERVER_URL";
pub const SERVER_URL_FILE_ENV: &str = "AIRPORT_SERVER_URL_FILE";
pub const TOKEN_FILE_ENV: &str = "AIRPORT_TOKEN_FILE";
pub const ADMIN_TOKEN_FILE_ENV: &str = "AIRPORT_ADMIN_TOKEN_FILE";
pub const SERVER_HOME_ENV: &str = "AIRPORT_SERVER_HOME";

/// Retry budget for pre-connect failures across a 1–2 s server restart; fits under the 5 s
/// delivery TTL (each attempt carries its own connect/receive timeout).
pub const CONNECT_RETRY_WINDOW: Duration = Duration::from_millis(3_000);
pub const INITIAL_RETRY_DELAY: Duration = Duration::from_millis(50);
pub const MAX_RETRY_DELAY: Duration = Duration::from_millis(250);

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const RECV_TIMEOUT: Duration = Duration::from_secs(30);

fn trimmed_env(env: &dyn Env, key: &str) -> Option<String> {
    env.get(key)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClientError {
    pub status: u16,
    pub code: String,
    pub message: String,
}

impl ClientError {
    pub fn new(status: u16, code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            code: code.into(),
            message: normalize_line(&message.into()),
        }
    }
}

impl From<ClientError> for AirportError {
    fn from(err: ClientError) -> Self {
        AirportError::with_code(err.message, err.code)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerConfig {
    pub url: Option<String>,
    pub url_file: Option<PathBuf>,
    pub token_file: Option<PathBuf>,
    pub admin_token_file: Option<PathBuf>,
}

impl ServerConfig {
    /// Reads explicit server-mode environment variables; returns `None` when not configured.
    /// Never reads `AIRPORT_HOME`.
    pub fn from_env(env: &dyn Env) -> Option<Self> {
        let url = trimmed_env(env, SERVER_URL_ENV);
        let url_file = trimmed_env(env, SERVER_URL_FILE_ENV).map(PathBuf::from);
        if url.is_none() && url_file.is_none() {
            return None;
        }
        Some(Self {
            url,
            url_file,
            token_file: trimmed_env(env, TOKEN_FILE_ENV).map(PathBuf::from),
            admin_token_file: trimmed_env(env, ADMIN_TOKEN_FILE_ENV).map(PathBuf::from),
        })
    }

    pub fn resolve_host_token_file(&self, env: &dyn Env) -> Result<PathBuf, AirportError> {
        if self.url_file.is_none()
            && self.admin_token_file.is_none()
            && trimmed_env(env, SERVER_HOME_ENV).is_none()
            && env.get("AIRPORT_FLIGHT").is_none_or(|v| v.is_empty())
        {
            return Err(AirportError::new(format!(
                "{SERVER_URL_ENV} requires {SERVER_URL_FILE_ENV} or {SERVER_HOME_ENV} so the host token can be found"
            )));
        }
        if let Some(file) = &self.admin_token_file {
            return Ok(file.clone());
        }
        if let Some(url_file) = &self.url_file
            && let Some(parent) = url_file.parent()
        {
            let sibling = parent.join("human-token");
            if sibling.exists() {
                return Ok(sibling);
            }
        }
        if let Some(home) = trimmed_env(env, SERVER_HOME_ENV) {
            let candidate = PathBuf::from(home).join("human-token");
            if candidate.exists() {
                return Ok(candidate);
            }
        }
        Err(AirportError::new(format!(
            "{ADMIN_TOKEN_FILE_ENV} or human-token under the server home is required for host operations"
        )))
    }
}

#[derive(Debug, Clone)]
pub enum BaseUrl {
    Static(String),
    File(PathBuf),
}

#[derive(Debug, Clone, Copy)]
pub struct RetryPolicy {
    pub window: Duration,
    pub initial_delay: Duration,
    pub max_delay: Duration,
}

impl Default for RetryPolicy {
    fn default() -> Self {
        Self {
            window: CONNECT_RETRY_WINDOW,
            initial_delay: INITIAL_RETRY_DELAY,
            max_delay: MAX_RETRY_DELAY,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawResponse {
    pub status: u16,
    pub reason: String,
    pub body: String,
}

/// Only failures before a TCP connection is established are classified `PreConnect`, so a
/// non-idempotent request the server may have received is never sent twice.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportError {
    PreConnect(ClientError),
    Fatal(ClientError),
}

/// Minimal HTTP transport seam so callers and unit tests can inject faults without a socket.
pub trait Transport {
    fn send(
        &self,
        method: &str,
        url: &str,
        bearer: Option<&str>,
    ) -> Result<RawResponse, TransportError>;
}

pub struct UreqTransport {
    agent: ureq::Agent,
}

impl Default for UreqTransport {
    fn default() -> Self {
        let config = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .proxy(None)
            .timeout_connect(Some(CONNECT_TIMEOUT))
            .timeout_recv_response(Some(RECV_TIMEOUT))
            .build();
        Self {
            agent: ureq::Agent::new_with_config(config),
        }
    }
}

impl Transport for UreqTransport {
    fn send(
        &self,
        method: &str,
        url: &str,
        bearer: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        let mut req = ureq::http::Request::builder().method(method).uri(url);
        if let Some(tok) = bearer {
            req = req.header("authorization", format!("Bearer {tok}"));
        }
        let built = req.body(()).map_err(|e| {
            TransportError::Fatal(ClientError::new(0, "network_error", e.to_string()))
        })?;
        let mut resp = self.agent.run(built).map_err(classify_transport_error)?;
        let status = resp.status().as_u16();
        let reason = resp.status().canonical_reason().unwrap_or("").to_string();
        let body = if (200..300).contains(&status) {
            resp.body_mut().read_to_string().map_err(|e| {
                TransportError::Fatal(ClientError::new(0, "network_error", e.to_string()))
            })?
        } else {
            // Fall back to HTTP status text if an error response body cannot be read.
            resp.body_mut().read_to_string().unwrap_or_default()
        };
        Ok(RawResponse {
            status,
            reason,
            body,
        })
    }
}

pub struct HttpClient<T = UreqTransport, C = SystemClock> {
    transport: T,
    clock: C,
    base_url: BaseUrl,
    token_file: Option<PathBuf>,
    retry: RetryPolicy,
}

impl HttpClient<UreqTransport, SystemClock> {
    pub fn new(base_url: BaseUrl, token_file: Option<PathBuf>) -> Self {
        Self::with_parts(
            UreqTransport::default(),
            SystemClock,
            base_url,
            token_file,
            RetryPolicy::default(),
        )
    }
}

impl<T: Transport, C: Clock> HttpClient<T, C> {
    pub fn with_parts(
        transport: T,
        clock: C,
        base_url: BaseUrl,
        token_file: Option<PathBuf>,
        retry: RetryPolicy,
    ) -> Self {
        Self {
            transport,
            clock,
            base_url,
            token_file,
            retry,
        }
    }

    fn resolve_base_url(&self) -> Result<String, TransportError> {
        match &self.base_url {
            BaseUrl::Static(url) => Ok(url.trim().trim_end_matches('/').to_string()),
            BaseUrl::File(path) => match fs::read_to_string(path) {
                Ok(text) => {
                    let trimmed = text.trim();
                    if trimmed.is_empty() {
                        return Err(TransportError::Fatal(ClientError::new(
                            0,
                            "url_unavailable",
                            format!("server URL file is empty: {}", path.display()),
                        )));
                    }
                    Ok(trimmed.trim_end_matches('/').to_string())
                }
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    Err(TransportError::PreConnect(ClientError::new(
                        0,
                        "network_error",
                        format!("server URL file not found: {}", path.display()),
                    )))
                }
                Err(_) => Err(TransportError::Fatal(ClientError::new(
                    0,
                    "url_unavailable",
                    format!("could not read server URL file: {}", path.display()),
                ))),
            },
        }
    }

    fn resolve_token(&self) -> Result<Option<String>, TransportError> {
        let Some(path) = &self.token_file else {
            return Ok(None);
        };
        match fs::read_to_string(path) {
            Ok(text) => {
                let trimmed = text.trim();
                if trimmed.is_empty() {
                    return Err(TransportError::Fatal(ClientError::new(
                        0,
                        "token_unavailable",
                        format!("token file is empty: {}", path.display()),
                    )));
                }
                Ok(Some(trimmed.to_string()))
            }
            Err(_) => Err(TransportError::Fatal(ClientError::new(
                0,
                "token_unavailable",
                format!("could not read token file: {}", path.display()),
            ))),
        }
    }

    fn send_with_retry(
        &self,
        method: &str,
        path: &str,
        auth: bool,
    ) -> Result<RawResponse, ClientError> {
        let deadline = self.clock.now() + self.retry.window;
        let mut delay = self.retry.initial_delay;
        loop {
            let attempt = (|| {
                let url = format!("{}{}", self.resolve_base_url()?, path);
                let token = if auth { self.resolve_token()? } else { None };
                self.transport.send(method, &url, token.as_deref())
            })();
            match attempt {
                Ok(resp) => return Ok(resp),
                Err(TransportError::Fatal(err)) => return Err(err),
                Err(TransportError::PreConnect(err)) => {
                    let now = self.clock.now();
                    if now >= deadline {
                        return Err(err);
                    }
                    self.clock.sleep(delay.min(deadline - now));
                    delay = (delay * 2).min(self.retry.max_delay);
                }
            }
        }
    }

    pub fn request_json<R: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        auth: bool,
    ) -> Result<R, ClientError> {
        let resp = self.send_with_retry(method, path, auth)?;
        if !(200..300).contains(&resp.status) {
            return Err(parse_error_response(resp.status, &resp.reason, &resp.body));
        }
        let body = if resp.body.is_empty() {
            "null"
        } else {
            &resp.body
        };
        serde_json::from_str(body).map_err(|e| ClientError::new(0, "network_error", e.to_string()))
    }

    pub fn health(&self) -> Result<HealthResponse, ClientError> {
        self.request_json("GET", "/api/v1/health", false)
    }
}

fn classify_transport_error(err: ureq::Error) -> TransportError {
    if let ureq::Error::Io(io_err) = &err
        && io_err.kind() == io::ErrorKind::ConnectionRefused
    {
        return TransportError::PreConnect(ClientError::new(0, "network_error", err.to_string()));
    }
    TransportError::Fatal(ClientError::new(0, "network_error", err.to_string()))
}

pub fn parse_error_response(status: u16, reason: &str, body: &str) -> ClientError {
    let mut code = if status == 501 {
        "not_implemented".to_string()
    } else {
        "http_error".to_string()
    };
    let mut message = if reason.is_empty() {
        format!("HTTP {status}")
    } else {
        reason.to_string()
    };

    let trimmed = body.trim();
    if !trimmed.is_empty() {
        if let Ok(parsed) = serde_json::from_str::<ErrorResponse>(trimmed) {
            if status != 501 && !parsed.error.is_empty() {
                code = parsed.error;
            }
            if !parsed.message.is_empty() {
                message = parsed.message;
            }
        } else {
            message = trimmed.to_string();
        }
    }
    ClientError::new(status, code, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_env::env_of;
    use std::cell::{Cell, RefCell};
    use std::collections::VecDeque;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::thread;
    use std::time::{Instant, SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "airport-cli-http-{tag}-{}-{nanos}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    struct FakeClock {
        now: Cell<Instant>,
        sleeps: RefCell<Vec<Duration>>,
    }

    impl FakeClock {
        fn new() -> Self {
            Self {
                now: Cell::new(Instant::now()),
                sleeps: RefCell::new(Vec::new()),
            }
        }
    }

    impl Clock for FakeClock {
        fn now(&self) -> Instant {
            self.now.get()
        }

        fn sleep(&self, duration: Duration) {
            self.sleeps.borrow_mut().push(duration);
            self.now.set(self.now.get() + duration);
        }
    }

    struct FakeTransport {
        replies: RefCell<VecDeque<Result<RawResponse, TransportError>>>,
        seen: RefCell<Vec<(String, String, Option<String>)>>,
    }

    impl FakeTransport {
        fn new(replies: Vec<Result<RawResponse, TransportError>>) -> Self {
            Self {
                replies: RefCell::new(replies.into()),
                seen: RefCell::new(Vec::new()),
            }
        }
    }

    impl Transport for FakeTransport {
        fn send(
            &self,
            method: &str,
            url: &str,
            bearer: Option<&str>,
        ) -> Result<RawResponse, TransportError> {
            self.seen.borrow_mut().push((
                method.to_string(),
                url.to_string(),
                bearer.map(ToString::to_string),
            ));
            self.replies
                .borrow_mut()
                .pop_front()
                .expect("unexpected transport call")
        }
    }

    fn serve_once(status_line: &str, body: &str) -> (String, thread::JoinHandle<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let resp = format!(
            "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap_or(0);
            let _ = stream.write_all(resp.as_bytes());
            String::from_utf8_lossy(&buf[..n]).to_string()
        });
        (format!("http://{addr}"), handle)
    }

    #[test]
    fn reads_server_env_and_resolves_host_token_precedence_without_airport_home() {
        let dir = temp_dir("env");
        let home_dir = temp_dir("home");
        fs::write(dir.join("human-token"), "tok-url\n").unwrap();
        fs::write(home_dir.join("human-token"), "tok-home\n").unwrap();
        let url_file = dir.join("server.url");
        let admin_file = dir.join("admin-token");
        let dir_s = dir.to_string_lossy().to_string();
        let home_s = home_dir.to_string_lossy().to_string();
        let url_s = url_file.to_string_lossy().to_string();
        let admin_s = admin_file.to_string_lossy().to_string();

        assert!(ServerConfig::from_env(&env_of(&[("AIRPORT_HOME", &dir_s)])).is_none());

        // Sibling human-token next to URL file.
        let env = env_of(&[
            ("AIRPORT_SERVER_URL_FILE", &format!("  {url_s}  ")),
            ("AIRPORT_TOKEN_FILE", " "),
        ]);
        let cfg = ServerConfig::from_env(&env).unwrap();
        assert_eq!(cfg.url_file, Some(url_file));
        assert_eq!(cfg.token_file, None);
        assert_eq!(
            cfg.resolve_host_token_file(&env).unwrap(),
            dir.join("human-token")
        );

        // Explicit ADMIN_TOKEN_FILE wins over sibling and server home.
        let admin_env = env_of(&[
            ("AIRPORT_SERVER_URL_FILE", &url_s),
            ("AIRPORT_ADMIN_TOKEN_FILE", &admin_s),
            ("AIRPORT_SERVER_HOME", &home_s),
        ]);
        let admin_cfg = ServerConfig::from_env(&admin_env).unwrap();
        assert_eq!(
            admin_cfg.resolve_host_token_file(&admin_env).unwrap(),
            admin_file
        );

        // Falls back to AIRPORT_SERVER_HOME/human-token.
        let home_env = env_of(&[
            ("AIRPORT_SERVER_URL", "http://127.0.0.1:7420"),
            ("AIRPORT_SERVER_HOME", &home_s),
        ]);
        let home_cfg = ServerConfig::from_env(&home_env).unwrap();
        assert_eq!(
            home_cfg.resolve_host_token_file(&home_env).unwrap(),
            home_dir.join("human-token")
        );

        // URL without URL file or server home fails unless AIRPORT_FLIGHT is set.
        let url_only_env = env_of(&[("AIRPORT_SERVER_URL", "http://127.0.0.1:7420")]);
        let url_only = ServerConfig::from_env(&url_only_env).unwrap();
        assert_eq!(
            url_only
                .resolve_host_token_file(&url_only_env)
                .unwrap_err()
                .message,
            "AIRPORT_SERVER_URL requires AIRPORT_SERVER_URL_FILE or AIRPORT_SERVER_HOME so the host token can be found"
        );
        let flight_env = env_of(&[
            ("AIRPORT_SERVER_URL", "http://127.0.0.1:7420"),
            ("AIRPORT_FLIGHT", "owl-1"),
        ]);
        let flight_cfg = ServerConfig::from_env(&flight_env).unwrap();
        assert_eq!(
            flight_cfg
                .resolve_host_token_file(&flight_env)
                .unwrap_err()
                .message,
            "AIRPORT_ADMIN_TOKEN_FILE or human-token under the server home is required for host operations"
        );

        let _ = fs::remove_dir_all(&dir);
        let _ = fs::remove_dir_all(&home_dir);
    }

    #[test]
    fn retries_pre_connect_with_doubling_backoff_and_re_reads_url_and_token_files() {
        let dir = temp_dir("backoff");
        let token_file = dir.join("token");
        fs::write(&token_file, "tok-1\n").unwrap();

        let retry = RetryPolicy {
            window: Duration::from_millis(500),
            initial_delay: Duration::from_millis(50),
            max_delay: Duration::from_millis(250),
        };
        let transport = FakeTransport::new(vec![
            Err(TransportError::PreConnect(ClientError::new(
                0,
                "network_error",
                "refused",
            ))),
            Err(TransportError::PreConnect(ClientError::new(
                0,
                "network_error",
                "refused",
            ))),
            Err(TransportError::PreConnect(ClientError::new(
                0,
                "network_error",
                "refused",
            ))),
            Ok(RawResponse {
                status: 200,
                reason: "OK".into(),
                body: r#"{"status":"ok","commit":"abc1234"}"#.into(),
            }),
            Ok(RawResponse {
                status: 204,
                reason: "No Content".into(),
                body: String::new(),
            }),
        ]);
        let client = HttpClient::with_parts(
            transport,
            FakeClock::new(),
            BaseUrl::Static("http://127.0.0.1:7420///".into()),
            Some(token_file.clone()),
            retry,
        );
        let res: HealthResponse = client.request_json("GET", "/api/v1/health", true).unwrap();
        assert_eq!(res.status, "ok");
        assert_eq!(
            *client.clock.sleeps.borrow(),
            vec![
                Duration::from_millis(50),
                Duration::from_millis(100),
                Duration::from_millis(200),
            ]
        );

        // Rotate token file and prove empty 204 body decodes to () with the new bearer.
        fs::write(&token_file, "tok-2\n").unwrap();
        let _: () = client
            .request_json("POST", "/api/v1/auth/logout", true)
            .unwrap();
        let seen = client.transport.seen.borrow();
        assert_eq!(seen[0].1, "http://127.0.0.1:7420/api/v1/health");
        assert_eq!(seen[0].2.as_deref(), Some("tok-1"));
        assert_eq!(seen[4].2.as_deref(), Some("tok-2"));

        // Empty URL file and missing token file fail immediately without retrying.
        let empty_url = dir.join("empty.url");
        fs::write(&empty_url, "  \n").unwrap();
        let empty_client = HttpClient::with_parts(
            FakeTransport::new(vec![]),
            FakeClock::new(),
            BaseUrl::File(empty_url),
            None,
            retry,
        );
        assert_eq!(empty_client.health().unwrap_err().code, "url_unavailable");
        assert!(empty_client.clock.sleeps.borrow().is_empty());

        let missing_tok = HttpClient::with_parts(
            FakeTransport::new(vec![]),
            FakeClock::new(),
            BaseUrl::Static("http://127.0.0.1:7420".into()),
            Some(dir.join("missing.tok")),
            retry,
        );
        assert_eq!(
            missing_tok
                .request_json::<HealthResponse>("GET", "/api/v1/health", true)
                .unwrap_err()
                .code,
            "token_unavailable"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn ureq_transport_retries_missing_url_file_and_connection_refused_and_never_retries_post_connect()
     {
        let dir = temp_dir("ureq");
        let url_file = dir.join("server.url");
        let token_file = dir.join("token");
        fs::write(&token_file, "live-tok\n").unwrap();

        let (url, server) = serve_once("200 OK", r#"{"status":"ok","commit":"abc1234"}"#);
        let url_file_bg = url_file.clone();
        let writer = thread::spawn(move || {
            thread::sleep(Duration::from_millis(30));
            let tmp = url_file_bg.with_extension("tmp");
            fs::write(&tmp, format!("{url}/\n")).unwrap();
            fs::rename(&tmp, &url_file_bg).unwrap();
        });

        let fast = RetryPolicy {
            window: Duration::from_millis(500),
            initial_delay: Duration::from_millis(10),
            max_delay: Duration::from_millis(30),
        };
        let client = HttpClient::with_parts(
            UreqTransport::default(),
            SystemClock,
            BaseUrl::File(url_file),
            Some(token_file),
            fast,
        );
        let res: HealthResponse = client.request_json("GET", "/api/v1/health", true).unwrap();
        writer.join().unwrap();
        let req = server.join().unwrap();
        assert_eq!(res.status, "ok");
        assert!(req.starts_with("GET /api/v1/health HTTP/1.1\r\n"));
        assert!(
            req.to_ascii_lowercase()
                .contains("authorization: bearer live-tok")
        );

        // Real TCP ConnectionRefused is classified PreConnect by UreqTransport.
        let closed = TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_addr = closed.local_addr().unwrap();
        drop(closed);
        let err = UreqTransport::default()
            .send("GET", &format!("http://{closed_addr}/api/v1/health"), None)
            .unwrap_err();
        assert!(matches!(err, TransportError::PreConnect(_)));

        // Keep listener accepting until client returns so a retry would increment hits > 1.
        let hits = Arc::new(AtomicUsize::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let drop_addr = listener.local_addr().unwrap();
        let hits_bg = Arc::clone(&hits);
        let stop_bg = Arc::clone(&stop);
        let handle = thread::spawn(move || {
            while !stop_bg.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        hits_bg.fetch_add(1, Ordering::SeqCst);
                        let _ = stream.set_nonblocking(false);
                        let mut buf = [0u8; 1024];
                        let _ = stream.read(&mut buf);
                        // Drop immediately after accept without writing a response.
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(2));
                    }
                    Err(_) => break,
                }
            }
        });
        let drop_client = HttpClient::with_parts(
            UreqTransport::default(),
            SystemClock,
            BaseUrl::Static(format!("http://{drop_addr}")),
            None,
            fast,
        );
        assert_eq!(drop_client.health().unwrap_err().code, "network_error");
        stop.store(true, Ordering::SeqCst);
        handle.join().unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn maps_http_errors_fallbacks_and_bad_json_to_plain_one_line_errors() {
        let (url, srv) = serve_once(
            "409 Conflict",
            r#"{"error":"conflict","message":"line one\n  line two"}"#,
        );
        let err = HttpClient::new(BaseUrl::Static(url), None)
            .health()
            .unwrap_err();
        srv.join().unwrap();
        assert_eq!(err.status, 409);
        assert_eq!(err.code, "conflict");
        assert_eq!(err.message, "line one line two");

        let e501 = parse_error_response(
            501,
            "Not Implemented",
            r#"{"error":"x","message":"not yet"}"#,
        );
        assert_eq!(e501.status, 501);
        assert_eq!(e501.code, "not_implemented");
        assert_eq!(e501.message, "not yet");

        let eplain = parse_error_response(502, "Bad Gateway", "upstream\ndown");
        assert_eq!(eplain.status, 502);
        assert_eq!(eplain.code, "http_error");
        assert_eq!(eplain.message, "upstream down");

        let eempty = parse_error_response(404, "Not Found", "");
        assert_eq!(eempty.status, 404);
        assert_eq!(eempty.code, "http_error");
        assert_eq!(eempty.message, "Not Found");

        let enoreason = parse_error_response(599, "", "");
        assert_eq!(enoreason.message, "HTTP 599");

        let eblankjson = parse_error_response(409, "Conflict", r#"{"error":"","message":""}"#);
        assert_eq!(eblankjson.code, "http_error");
        assert_eq!(eblankjson.message, "Conflict");

        let (bad_url, bad_srv) = serve_once("200 OK", "not json");
        let bad = HttpClient::new(BaseUrl::Static(bad_url), None)
            .health()
            .unwrap_err();
        bad_srv.join().unwrap();
        assert_eq!(bad.status, 0);
        assert_eq!(bad.code, "network_error");
    }
}
