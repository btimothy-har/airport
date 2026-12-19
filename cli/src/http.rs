use crate::{AirportError, Clock, Env, SystemClock};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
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
            message: message.into(),
        }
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
    /// Never reads `AIRPORT_HOME` (`controller_client` reads `airport_home` separately).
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

    pub fn require_from_env(env: &dyn Env) -> Result<Self, AirportError> {
        let cfg =
            Self::from_env(env).ok_or_else(|| AirportError::new("server URL is not configured"))?;
        if cfg.url_file.is_none()
            && cfg.admin_token_file.is_none()
            && trimmed_env(env, SERVER_HOME_ENV).is_none()
            && env.get("AIRPORT_FLIGHT").is_none_or(|v| v.is_empty())
        {
            return Err(AirportError::new(format!(
                "{SERVER_URL_ENV} requires {SERVER_URL_FILE_ENV} or {SERVER_HOME_ENV} so the host token can be found"
            )));
        }
        Ok(cfg)
    }

    pub fn base_url(&self) -> BaseUrl {
        if let Some(url) = &self.url {
            BaseUrl::Static(url.clone())
        } else {
            BaseUrl::File(
                self.url_file
                    .clone()
                    .expect("from_env requires url or url_file"),
            )
        }
    }

    pub fn resolve_host_token_file(&self, env: &dyn Env) -> Option<PathBuf> {
        if let Some(file) = &self.admin_token_file {
            return Some(file.clone());
        }
        let from_url = self
            .url_file
            .as_deref()
            .and_then(Path::parent)
            .map(|p| p.join("human-token"));
        if let Some(p) = from_url.filter(|p| p.exists()) {
            return Some(p);
        }
        trimmed_env(env, SERVER_HOME_ENV)
            .map(|h| PathBuf::from(h).join("human-token"))
            .filter(|p| p.exists())
    }

    pub fn admin_client(&self, env: &dyn Env) -> Result<HttpClient, AirportError> {
        let file = self.resolve_host_token_file(env).ok_or_else(|| {
            AirportError::new(format!(
                "{ADMIN_TOKEN_FILE_ENV} or human-token under the server home is required for host operations"
            ))
        })?;
        Ok(HttpClient::new(self.base_url(), Some(file)))
    }

    pub fn caller_client(&self, env: &dyn Env, space: &str) -> Result<HttpClient, AirportError> {
        if env.get("AIRPORT_FLIGHT").is_some_and(|v| !v.is_empty()) {
            let tok = self.token_file.clone().ok_or_else(|| {
                AirportError::new(format!(
                    "{TOKEN_FILE_ENV} is required for flight commands in server mode"
                ))
            })?;
            return Ok(HttpClient::new(self.base_url(), Some(tok)));
        }
        if let Some(tok) = &self.token_file
            && env.get("AIRPORT_SPACE").as_deref() == Some(space)
        {
            return Ok(HttpClient::new(self.base_url(), Some(tok.clone())));
        }
        if self.resolve_host_token_file(env).is_some() {
            return self.admin_client(env);
        }
        self.token_file
            .clone()
            .map(|tok| HttpClient::new(self.base_url(), Some(tok)))
            .ok_or_else(|| {
                AirportError::new(format!(
                    "{TOKEN_FILE_ENV} or {ADMIN_TOKEN_FILE_ENV} is required in server mode"
                ))
            })
    }

    pub fn controller_client(
        &self,
        env: &dyn Env,
        space: &str,
    ) -> Result<HttpClient, AirportError> {
        if let Some(tok) = &self.token_file
            && env.get("AIRPORT_FLIGHT").is_none_or(|v| v.is_empty())
            && env.get("AIRPORT_SPACE").as_deref() == Some(space)
        {
            return Ok(HttpClient::new(self.base_url(), Some(tok.clone())));
        }
        let link = airport_home(env)
            .join("spaces")
            .join(space)
            .join("controller.token");
        if link.exists() {
            return Ok(HttpClient::new(self.base_url(), Some(link)));
        }
        #[derive(Deserialize)]
        struct MintRes {
            token_file: String,
        }
        let minted: MintRes = self
            .admin_client(env)?
            .post_json(
                "/api/v1/tokens",
                &serde_json::json!({
                    "role": "controller",
                    "tower_id": space,
                    "flight_id": null,
                    "terminal_key": format!("controller:{space}"),
                }),
                true,
            )
            .map_err(|e| AirportError::new(e.message))?;
        atomic_symlink(Path::new(&minted.token_file), &link)
            .map_err(|e| AirportError::new(e.to_string()))?;
        Ok(HttpClient::new(self.base_url(), Some(link)))
    }
}

pub fn airport_home(env: &dyn Env) -> PathBuf {
    if let Some(explicit) = env.get("AIRPORT_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(explicit);
    }
    if let Some(xdg) = env.get("XDG_STATE_HOME").filter(|v| !v.is_empty()) {
        return PathBuf::from(xdg).join("airport");
    }
    let home = env
        .get("HOME")
        .filter(|v| !v.is_empty())
        .unwrap_or_default();
    PathBuf::from(home)
        .join(".local")
        .join("state")
        .join("airport")
}

fn atomic_symlink(target: &Path, link_path: &Path) -> io::Result<()> {
    if let Some(parent) = link_path.parent() {
        fs::create_dir_all(parent)?;
    }
    let tmp = link_path.with_extension(format!("token.tmp.{}", std::process::id()));
    let _ = fs::remove_file(&tmp);
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, &tmp)?;
    fs::rename(&tmp, link_path)
}

pub fn encode_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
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

/// Minimal HTTP transport seam so unit tests can inject faults without a socket.
pub trait Transport {
    fn send(
        &self,
        method: &str,
        url: &str,
        bearer: Option<&str>,
        body: Option<&str>,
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
        body: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        let mut req = ureq::http::Request::builder().method(method).uri(url);
        if let Some(tok) = bearer {
            req = req.header("authorization", format!("Bearer {tok}"));
        }
        let result = if let Some(json) = body {
            let built = req
                .header("content-type", "application/json")
                .body(json)
                .map_err(|e| {
                    TransportError::Fatal(ClientError::new(0, "network_error", e.to_string()))
                })?;
            self.agent.run(built)
        } else {
            let built = req.body(()).map_err(|e| {
                TransportError::Fatal(ClientError::new(0, "network_error", e.to_string()))
            })?;
            self.agent.run(built)
        };
        let mut resp = result.map_err(classify_transport_error)?;
        let status = resp.status().as_u16();
        let reason = resp.status().canonical_reason().unwrap_or("").to_string();
        let read_body = resp
            .body_mut()
            .with_config()
            .limit(u64::MAX)
            .read_to_string();
        let body = if (200..300).contains(&status) {
            read_body.map_err(|e| {
                TransportError::Fatal(ClientError::new(0, "network_error", e.to_string()))
            })?
        } else {
            // Fall back to HTTP status text if an error response body cannot be read.
            read_body.unwrap_or_default()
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
        body: Option<&str>,
        auth: bool,
    ) -> Result<RawResponse, ClientError> {
        let deadline = self.clock.now() + self.retry.window;
        let mut delay = self.retry.initial_delay;
        loop {
            let attempt = (|| {
                let url = format!("{}{}", self.resolve_base_url()?, path);
                let token = if auth { self.resolve_token()? } else { None };
                self.transport.send(method, &url, token.as_deref(), body)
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
        self.request_with_body(method, path, None, auth)
    }

    pub fn send_json<B: Serialize, R: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        body: &B,
        auth: bool,
    ) -> Result<R, ClientError> {
        let json = serde_json::to_string(body)
            .map_err(|e| ClientError::new(0, "network_error", e.to_string()))?;
        self.request_with_body(method, path, Some(&json), auth)
    }

    pub fn post_json<B: Serialize, R: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
        auth: bool,
    ) -> Result<R, ClientError> {
        self.send_json("POST", path, body, auth)
    }

    fn request_with_body<R: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        body: Option<&str>,
        auth: bool,
    ) -> Result<R, ClientError> {
        let resp = self.send_with_retry(method, path, body, auth)?;
        if !(200..300).contains(&resp.status) {
            return Err(parse_error_response(resp.status, &resp.reason, &resp.body));
        }
        let text = if resp.body.is_empty() {
            "null"
        } else {
            &resp.body
        };
        serde_json::from_str(text).map_err(|e| ClientError::new(0, "network_error", e.to_string()))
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

    if !body.is_empty() {
        match serde_json::from_str::<serde_json::Value>(body) {
            Ok(val) => {
                if status != 501
                    && let Some(err) = val.get("error").and_then(serde_json::Value::as_str)
                    && !err.is_empty()
                {
                    code = err.to_string();
                }
                if let Some(msg) = val.get("message").and_then(serde_json::Value::as_str)
                    && !msg.is_empty()
                {
                    message = msg.to_string();
                }
            }
            Err(_) => message = body.to_string(),
        }
    }
    ClientError::new(status, code, message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_env::env_of;
    use airport_protocol::HealthResponse;
    use std::cell::{Cell, RefCell};
    use std::collections::VecDeque;
    use std::io::Read;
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

        fn epoch_ms(&self) -> i64 {
            0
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
            _body: Option<&str>,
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

    #[test]
    fn reads_server_env_without_reading_airport_home() {
        assert!(ServerConfig::from_env(&env_of(&[("AIRPORT_HOME", "/tmp/home")])).is_none());

        let env = env_of(&[
            ("AIRPORT_SERVER_URL_FILE", "  /tmp/server.url  "),
            ("AIRPORT_TOKEN_FILE", " "),
        ]);
        let cfg = ServerConfig::from_env(&env).unwrap();
        assert_eq!(cfg.url, None);
        assert_eq!(cfg.url_file, Some(PathBuf::from("/tmp/server.url")));
        assert_eq!(cfg.token_file, None);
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
            Ok(RawResponse {
                status: 200,
                reason: "OK".into(),
                body: "not json".into(),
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

        // Rotate token file and verify empty 204 body decodes to () with the new bearer.
        fs::write(&token_file, "tok-2\n").unwrap();
        let _: () = client
            .request_json("POST", "/api/v1/auth/logout", true)
            .unwrap();
        let seen = client.transport.seen.borrow();
        assert_eq!(seen[0].1, "http://127.0.0.1:7420/api/v1/health");
        assert_eq!(seen[0].2.as_deref(), Some("tok-1"));
        assert_eq!(seen[4].2.as_deref(), Some("tok-2"));
        drop(seen);

        // Bad 2xx JSON maps to network_error.
        let bad = client
            .request_json::<HealthResponse>("GET", "/api/v1/health", false)
            .unwrap_err();
        assert_eq!(bad.status, 0);
        assert_eq!(bad.code, "network_error");

        // Missing URL file retries until window expires; empty URL file fails immediately.
        let missing_url = HttpClient::with_parts(
            FakeTransport::new(vec![]),
            FakeClock::new(),
            BaseUrl::File(dir.join("absent.url")),
            None,
            retry,
        );
        assert_eq!(
            missing_url
                .request_json::<HealthResponse>("GET", "/api/v1/health", false)
                .unwrap_err()
                .code,
            "network_error"
        );
        assert!(!missing_url.clock.sleeps.borrow().is_empty());

        let empty_url = dir.join("empty.url");
        fs::write(&empty_url, "  \n").unwrap();
        let empty_client = HttpClient::with_parts(
            FakeTransport::new(vec![]),
            FakeClock::new(),
            BaseUrl::File(empty_url),
            None,
            retry,
        );
        assert_eq!(
            empty_client
                .request_json::<HealthResponse>("GET", "/api/v1/health", false)
                .unwrap_err()
                .code,
            "url_unavailable"
        );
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
    fn ureq_transport_classifies_connection_refused_as_pre_connect_and_drop_as_fatal() {
        let closed = TcpListener::bind("127.0.0.1:0").unwrap();
        let closed_addr = closed.local_addr().unwrap();
        drop(closed);
        let err = UreqTransport::default()
            .send(
                "GET",
                &format!("http://{closed_addr}/api/v1/health"),
                None,
                None,
            )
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
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(Duration::from_millis(2));
                    }
                    Err(_) => break,
                }
            }
        });
        let fast = RetryPolicy {
            window: Duration::from_millis(200),
            initial_delay: Duration::from_millis(10),
            max_delay: Duration::from_millis(20),
        };
        let drop_client = HttpClient::with_parts(
            UreqTransport::default(),
            SystemClock,
            BaseUrl::Static(format!("http://{drop_addr}")),
            None,
            fast,
        );
        assert_eq!(
            drop_client
                .request_json::<HealthResponse>("GET", "/api/v1/health", false)
                .unwrap_err()
                .code,
            "network_error"
        );
        stop.store(true, Ordering::SeqCst);
        handle.join().unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn parses_error_responses_preserving_message_and_independent_json_fields() {
        let e409 = parse_error_response(
            409,
            "Conflict",
            r#"{"error":"conflict","message":"line one\n  line two"}"#,
        );
        assert_eq!(e409.status, 409);
        assert_eq!(e409.code, "conflict");
        assert_eq!(e409.message, "line one\n  line two");

        // Missing or non-string message still keeps server's error code.
        let missing_msg = parse_error_response(409, "Conflict", r#"{"error":"already_held"}"#);
        assert_eq!(missing_msg.code, "already_held");
        assert_eq!(missing_msg.message, "Conflict");

        let bad_msg_type =
            parse_error_response(400, "Bad Request", r#"{"error":"bad_input","message":42}"#);
        assert_eq!(bad_msg_type.code, "bad_input");
        assert_eq!(bad_msg_type.message, "Bad Request");

        let e501 = parse_error_response(
            501,
            "Not Implemented",
            r#"{"error":"x","message":"not yet"}"#,
        );
        assert_eq!(e501.status, 501);
        assert_eq!(e501.code, "not_implemented");
        assert_eq!(e501.message, "not yet");

        let eplain = parse_error_response(502, "Bad Gateway", "upstream\ndown");
        assert_eq!(eplain.code, "http_error");
        assert_eq!(eplain.message, "upstream\ndown");

        let eempty = parse_error_response(404, "Not Found", "");
        assert_eq!(eempty.code, "http_error");
        assert_eq!(eempty.message, "Not Found");

        let enoreason = parse_error_response(599, "", "");
        assert_eq!(enoreason.message, "HTTP 599");

        let eblankjson = parse_error_response(409, "Conflict", r#"{"error":"","message":""}"#);
        assert_eq!(eblankjson.code, "http_error");
        assert_eq!(eblankjson.message, "Conflict");
    }

    #[test]
    fn encode_segment_post_json_and_server_auth_helpers_match_contract() {
        assert_eq!(encode_segment("sp1/owl-1@t9"), "sp1%2Fowl-1%40t9");
        assert_eq!(encode_segment("a-b_c.d~1"), "a-b_c.d~1");

        let clock = FakeClock::new();
        let transport = FakeTransport::new(vec![Ok(RawResponse {
            status: 200,
            reason: "OK".into(),
            body: r#"{"ok":true}"#.into(),
        })]);
        let client = HttpClient::with_parts(
            transport,
            clock,
            BaseUrl::Static("http://127.0.0.1:9999".into()),
            None,
            RetryPolicy::default(),
        );
        let res: serde_json::Value = client
            .post_json("/api/v1/test", &serde_json::json!({"a": 1}), false)
            .unwrap();
        assert_eq!(res["ok"], true);

        assert_eq!(
            ServerConfig::require_from_env(&env_of(&[]))
                .unwrap_err()
                .message,
            "server URL is not configured"
        );
        assert!(
            ServerConfig::require_from_env(&env_of(&[(SERVER_URL_ENV, "http://127.0.0.1:9")]))
                .unwrap_err()
                .message
                .contains(SERVER_URL_FILE_ENV)
        );

        let dir = temp_dir("auth");
        let url_file = dir.join("server-url");
        let human_tok = dir.join("human-token");
        let flight_tok = dir.join("flight-token");
        fs::write(&url_file, "http://127.0.0.1:9").unwrap();
        fs::write(&human_tok, "h-secret").unwrap();
        fs::write(&flight_tok, "f-secret").unwrap();

        let env = env_of(&[(SERVER_URL_FILE_ENV, url_file.to_str().unwrap())]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();
        assert_eq!(cfg.resolve_host_token_file(&env), Some(human_tok.clone()));
        assert!(cfg.admin_client(&env).is_ok());
        assert!(cfg.caller_client(&env, "sp1").is_ok());

        let flight_env = env_of(&[
            (SERVER_URL_FILE_ENV, url_file.to_str().unwrap()),
            ("AIRPORT_FLIGHT", "owl-1"),
            (TOKEN_FILE_ENV, flight_tok.to_str().unwrap()),
        ]);
        let flight_cfg = ServerConfig::require_from_env(&flight_env).unwrap();
        assert!(flight_cfg.caller_client(&flight_env, "sp1").is_ok());

        let _ = fs::remove_dir_all(&dir);
    }
}
