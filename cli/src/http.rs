use crate::{AirportError, Clock, Env, SystemClock};
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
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
pub(crate) fn trimmed_env(env: &dyn Env, key: &str) -> Option<String> {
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
    /// Never reads `AIRPORT_HOME` (`auth::airport_home` reads it separately for controller tokens).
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
}
pub fn encode_segment(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric()
            || matches!(
                byte,
                b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')'
            )
        {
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

impl<T: Transport + ?Sized> Transport for &T {
    fn send(
        &self,
        method: &str,
        url: &str,
        bearer: Option<&str>,
        body: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        (*self).send(method, url, bearer, body)
    }
}

#[derive(Clone)]
pub struct UreqTransport {
    agent: ureq::Agent,
}

impl UreqTransport {
    pub fn with_timeouts(connect: Duration, recv: Duration) -> Self {
        let config = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .proxy(None)
            .timeout_connect(Some(connect))
            .timeout_recv_response(Some(recv))
            .build();
        Self {
            agent: ureq::Agent::new_with_config(config),
        }
    }
}

impl Default for UreqTransport {
    fn default() -> Self {
        Self::with_timeouts(CONNECT_TIMEOUT, RECV_TIMEOUT)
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

    pub fn with_token_file(&self, token_file: PathBuf) -> Self
    where
        T: Clone,
        C: Clone,
    {
        Self {
            transport: self.transport.clone(),
            clock: self.clock.clone(),
            base_url: self.base_url.clone(),
            token_file: Some(token_file),
            retry: self.retry,
        }
    }

    #[cfg(test)]
    pub(crate) fn token_file(&self) -> Option<&std::path::Path> {
        self.token_file.as_deref()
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
        stop: Option<&AtomicBool>,
    ) -> Result<RawResponse, ClientError> {
        let deadline = self.clock.now() + self.retry.window;
        let mut delay = self.retry.initial_delay;
        let stopped_err = || ClientError::new(0, "stopped", "stopped");
        loop {
            if stop.is_some_and(|s| s.load(Ordering::SeqCst)) {
                return Err(stopped_err());
            }
            let attempt = (|| {
                let url = format!("{}{}", self.resolve_base_url()?, path);
                let token = if auth { self.resolve_token()? } else { None };
                self.transport.send(method, &url, token.as_deref(), body)
            })();
            match attempt {
                Ok(resp) => return Ok(resp),
                Err(TransportError::Fatal(err)) => return Err(err),
                Err(TransportError::PreConnect(err)) => {
                    if stop.is_some_and(|s| s.load(Ordering::SeqCst)) {
                        return Err(stopped_err());
                    }
                    let now = self.clock.now();
                    if now >= deadline {
                        return Err(err);
                    }
                    let mut remaining = delay.min(deadline - now);
                    if let Some(flag) = stop {
                        let slice = Duration::from_millis(15);
                        while !remaining.is_zero() {
                            let step = remaining.min(slice);
                            self.clock.sleep(step);
                            if flag.load(Ordering::SeqCst) {
                                return Err(stopped_err());
                            }
                            remaining = remaining.saturating_sub(step);
                        }
                    } else {
                        self.clock.sleep(remaining);
                    }
                    delay = (delay * 2).min(self.retry.max_delay);
                }
            }
        }
    }

    pub fn send_raw(
        &self,
        method: &str,
        path: &str,
        body: Option<&str>,
        auth: bool,
    ) -> Result<RawResponse, ClientError> {
        self.send_with_retry(method, path, body, auth, None)
    }

    pub fn request_json<R: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        auth: bool,
    ) -> Result<R, ClientError> {
        self.request_with_body(method, path, None, auth, None)
    }

    pub fn post_json<B: Serialize, R: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
        auth: bool,
    ) -> Result<R, ClientError> {
        let json = serde_json::to_string(body)
            .map_err(|e| ClientError::new(0, "network_error", e.to_string()))?;
        self.request_with_body("POST", path, Some(&json), auth, None)
    }

    pub fn patch_json<B: Serialize, R: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
        auth: bool,
    ) -> Result<R, ClientError> {
        let json = serde_json::to_string(body)
            .map_err(|e| ClientError::new(0, "network_error", e.to_string()))?;
        self.request_with_body("PATCH", path, Some(&json), auth, None)
    }

    pub fn put_json<B: Serialize, R: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
        auth: bool,
    ) -> Result<R, ClientError> {
        let json = serde_json::to_string(body)
            .map_err(|e| ClientError::new(0, "network_error", e.to_string()))?;
        self.request_with_body("PUT", path, Some(&json), auth, None)
    }

    pub fn post_json_stop<B: Serialize, R: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
        auth: bool,
        stop: &AtomicBool,
    ) -> Result<R, ClientError> {
        let json = serde_json::to_string(body)
            .map_err(|e| ClientError::new(0, "network_error", e.to_string()))?;
        self.request_with_body("POST", path, Some(&json), auth, Some(stop))
    }

    pub fn put_json_stop<B: Serialize, R: DeserializeOwned>(
        &self,
        path: &str,
        body: &B,
        auth: bool,
        stop: &AtomicBool,
    ) -> Result<R, ClientError> {
        let json = serde_json::to_string(body)
            .map_err(|e| ClientError::new(0, "network_error", e.to_string()))?;
        self.request_with_body("PUT", path, Some(&json), auth, Some(stop))
    }

    fn request_with_body<R: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        body: Option<&str>,
        auth: bool,
        stop: Option<&AtomicBool>,
    ) -> Result<R, ClientError> {
        let resp = self.send_with_retry(method, path, body, auth, stop)?;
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

pub(crate) fn get_json<T: DeserializeOwned>(
    client: &HttpClient,
    path: &str,
) -> Result<T, AirportError> {
    client
        .request_json("GET", path, true)
        .map_err(|e| AirportError::new(e.message))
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
        bodies: RefCell<Vec<Option<String>>>,
    }

    impl FakeTransport {
        fn new(replies: Vec<Result<RawResponse, TransportError>>) -> Self {
            Self {
                replies: RefCell::new(replies.into()),
                seen: RefCell::new(Vec::new()),
                bodies: RefCell::new(Vec::new()),
            }
        }
    }

    impl Transport for FakeTransport {
        fn send(
            &self,
            method: &str,
            url: &str,
            bearer: Option<&str>,
            body: Option<&str>,
        ) -> Result<RawResponse, TransportError> {
            self.seen.borrow_mut().push((
                method.to_string(),
                url.to_string(),
                bearer.map(ToString::to_string),
            ));
            self.bodies.borrow_mut().push(body.map(ToString::to_string));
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
    fn encode_segment_and_post_json_match_contract() {
        assert_eq!(encode_segment("sp1/owl-1@t9"), "sp1%2Fowl-1%40t9");
        assert_eq!(encode_segment("a-b_c.d~1!*'()"), "a-b_c.d~1!*'()");
        let r1 = RawResponse {
            status: 200,
            reason: "OK".into(),
            body: r#"{"ok":true}"#.into(),
        };
        let r2 = r1.clone();
        let u = BaseUrl::Static("http://127.0.0.1:9999".into());
        let t = FakeTransport::new(vec![Ok(r1), Ok(r2)]);
        let c = HttpClient::with_parts(t, FakeClock::new(), u, None, RetryPolicy::default());
        let res: serde_json::Value = c
            .post_json("/t", &serde_json::json!({"a": 1}), false)
            .unwrap();
        assert_eq!(res["ok"], true);
        let put_res: serde_json::Value = c
            .put_json("/t/1", &serde_json::json!({"b": 2}), false)
            .unwrap();
        assert_eq!(put_res["ok"], true);
        assert_eq!(c.transport.seen.borrow()[0].0, "POST");
        assert_eq!(c.transport.seen.borrow()[1].0, "PUT");
        assert_eq!(
            c.transport.bodies.borrow()[0].as_deref(),
            Some(r#"{"a":1}"#)
        );
        assert_eq!(
            c.transport.bodies.borrow()[1].as_deref(),
            Some(r#"{"b":2}"#)
        );
    }

    #[test]
    fn stop_flag_cancels_pre_connect_retry_without_further_attempts() {
        let stop = std::sync::Arc::new(AtomicBool::new(false));
        struct StopOnFirst {
            calls: std::cell::Cell<usize>,
            stop: std::sync::Arc<AtomicBool>,
        }
        impl Transport for StopOnFirst {
            fn send(
                &self,
                _: &str,
                _: &str,
                _: Option<&str>,
                _: Option<&str>,
            ) -> Result<RawResponse, TransportError> {
                self.calls.set(self.calls.get() + 1);
                self.stop.store(true, Ordering::SeqCst);
                Err(TransportError::PreConnect(ClientError::new(
                    0,
                    "network_error",
                    "refused",
                )))
            }
        }
        let t = StopOnFirst {
            calls: std::cell::Cell::new(0),
            stop: stop.clone(),
        };
        let c = HttpClient::with_parts(
            t,
            FakeClock::new(),
            BaseUrl::Static("http://127.0.0.1:9999".into()),
            None,
            RetryPolicy::default(),
        );
        let err = c
            .post_json_stop::<_, serde_json::Value>(
                "/api/v1/deliveries?wait=true",
                &1,
                false,
                &stop,
            )
            .unwrap_err();
        assert_eq!(err.code, "stopped");
        assert_eq!(c.transport.calls.get(), 1);
    }
}
