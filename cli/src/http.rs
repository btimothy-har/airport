use crate::{AirportError, Env};
use airport_protocol::{ErrorResponse, HealthResponse};
use serde::Serialize;
use serde::de::DeserializeOwned;
use std::fs;
use std::io;
use std::path::PathBuf;
use std::time::{Duration, Instant};

pub const SERVER_URL_ENV: &str = "AIRPORT_SERVER_URL";
pub const SERVER_URL_FILE_ENV: &str = "AIRPORT_SERVER_URL_FILE";
pub const TOKEN_FILE_ENV: &str = "AIRPORT_TOKEN_FILE";
pub const ADMIN_TOKEN_FILE_ENV: &str = "AIRPORT_ADMIN_TOKEN_FILE";
pub const SERVER_HOME_ENV: &str = "AIRPORT_SERVER_HOME";

pub const CONNECT_RETRY_WINDOW: Duration = Duration::from_millis(3_000);
pub const INITIAL_RETRY_DELAY: Duration = Duration::from_millis(50);
pub const MAX_RETRY_DELAY: Duration = Duration::from_millis(250);

fn trimmed_env(env: &dyn Env, key: &str) -> Option<String> {
    env.get(key)
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerConfig {
    pub url: Option<String>,
    pub url_file: Option<PathBuf>,
    pub token_file: Option<PathBuf>,
    pub admin_token_file: Option<PathBuf>,
}

impl ServerConfig {
    /// Reads explicit server-mode environment variables; returns `None` when not configured. Never reads `AIRPORT_HOME`.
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

    pub fn base_url(&self) -> Result<BaseUrl, AirportError> {
        if let Some(url) = &self.url {
            Ok(BaseUrl::Static(url.clone()))
        } else if let Some(file) = &self.url_file {
            Ok(BaseUrl::File(file.clone()))
        } else {
            Err(AirportError::with_code(
                "server URL is not configured",
                "url_unavailable",
            ))
        }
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

/// Resolves server home like `airport-server`: `AIRPORT_SERVER_HOME`, else `$XDG_STATE_HOME/airport-server`, else `$HOME/.local/state/airport-server`.
pub fn server_home(env: &dyn Env) -> Option<PathBuf> {
    if let Some(explicit) = trimmed_env(env, SERVER_HOME_ENV) {
        return Some(PathBuf::from(explicit));
    }
    if let Some(xdg) = trimmed_env(env, "XDG_STATE_HOME") {
        return Some(PathBuf::from(xdg).join("airport-server"));
    }
    trimmed_env(env, "HOME").map(|home| {
        PathBuf::from(home)
            .join(".local")
            .join("state")
            .join("airport-server")
    })
}

#[derive(Debug, Clone)]
pub enum BaseUrl {
    Static(String),
    File(PathBuf),
}

#[derive(Debug, Clone)]
pub enum TokenSource {
    None,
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

enum AttemptError {
    PreConnect(AirportError),
    Fatal(AirportError),
}

pub struct HttpClient {
    agent: ureq::Agent,
    base_url: BaseUrl,
    token: TokenSource,
    retry: RetryPolicy,
}

impl HttpClient {
    pub fn new(base_url: BaseUrl, token: TokenSource) -> Self {
        Self::with_retry(base_url, token, RetryPolicy::default())
    }

    pub fn with_retry(base_url: BaseUrl, token: TokenSource, retry: RetryPolicy) -> Self {
        let config = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .build();
        Self {
            agent: ureq::Agent::new_with_config(config),
            base_url,
            token,
            retry,
        }
    }

    fn resolve_base_url(&self) -> Result<String, AttemptError> {
        let raw = match &self.base_url {
            BaseUrl::Static(url) => url.clone(),
            BaseUrl::File(path) => match fs::read_to_string(path) {
                Ok(text) => {
                    let trimmed = text.trim();
                    if trimmed.is_empty() {
                        return Err(AttemptError::Fatal(AirportError::with_code(
                            format!("server URL file is empty: {}", path.display()),
                            "url_unavailable",
                        )));
                    }
                    trimmed.to_string()
                }
                Err(err) if err.kind() == io::ErrorKind::NotFound => {
                    return Err(AttemptError::PreConnect(AirportError::with_code(
                        format!("server URL file not found: {}", path.display()),
                        "network_error",
                    )));
                }
                Err(_) => {
                    return Err(AttemptError::Fatal(AirportError::with_code(
                        format!("could not read server URL file: {}", path.display()),
                        "url_unavailable",
                    )));
                }
            },
        };
        Ok(raw.trim().trim_end_matches('/').to_string())
    }

    fn resolve_token(&self) -> Result<Option<String>, AttemptError> {
        match &self.token {
            TokenSource::None => Ok(None),
            TokenSource::Static(token) => {
                let trimmed = token.trim();
                if trimmed.is_empty() {
                    return Err(AttemptError::Fatal(AirportError::with_code(
                        "bearer token is empty",
                        "token_unavailable",
                    )));
                }
                Ok(Some(trimmed.to_string()))
            }
            TokenSource::File(path) => match fs::read_to_string(path) {
                Ok(text) => {
                    let trimmed = text.trim();
                    if trimmed.is_empty() {
                        return Err(AttemptError::Fatal(AirportError::with_code(
                            format!("token file is empty: {}", path.display()),
                            "token_unavailable",
                        )));
                    }
                    Ok(Some(trimmed.to_string()))
                }
                Err(_) => Err(AttemptError::Fatal(AirportError::with_code(
                    format!("could not read token file: {}", path.display()),
                    "token_unavailable",
                ))),
            },
        }
    }

    fn send_once(
        &self,
        method: &str,
        path: &str,
        query: &[(&str, &str)],
        body_json: Option<&str>,
        auth: bool,
    ) -> Result<(u16, String, String), AttemptError> {
        let url = format!("{}{}", self.resolve_base_url()?, path);
        let token = if auth { self.resolve_token()? } else { None };

        let mut req = ureq::http::Request::builder().method(method).uri(&url);
        if !query.is_empty() {
            let mut full = url;
            full.push('?');
            for (idx, (k, v)) in query.iter().enumerate() {
                if idx > 0 {
                    full.push('&');
                }
                full.push_str(&encode_component(k));
                full.push('=');
                full.push_str(&encode_component(v));
            }
            req = ureq::http::Request::builder().method(method).uri(&full);
        }
        if let Some(tok) = token {
            req = req.header("authorization", format!("Bearer {tok}"));
        }
        let result = if let Some(json) = body_json {
            let built = req
                .header("content-type", "application/json")
                .body(json)
                .map_err(|e| {
                    AttemptError::Fatal(AirportError::with_code(e.to_string(), "network_error"))
                })?;
            self.agent.run(built)
        } else {
            let built = req.body(()).map_err(|e| {
                AttemptError::Fatal(AirportError::with_code(e.to_string(), "network_error"))
            })?;
            self.agent.run(built)
        };

        let mut resp = result.map_err(classify_transport_error)?;
        let status = resp.status().as_u16();
        let reason = resp.status().canonical_reason().unwrap_or("").to_string();
        let text = resp.body_mut().read_to_string().map_err(|e| {
            AttemptError::Fatal(AirportError::with_code(e.to_string(), "network_error"))
        })?;
        Ok((status, reason, text))
    }

    pub fn request_json<T: DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        query: &[(&str, &str)],
        body: Option<&impl Serialize>,
        auth: bool,
    ) -> Result<T, AirportError> {
        let body_json = match body {
            Some(b) => {
                Some(serde_json::to_string(b).map_err(|e| AirportError::new(e.to_string()))?)
            }
            None => None,
        };
        let (status, reason, text) =
            self.send_with_retry(method, path, query, body_json.as_deref(), auth)?;
        if !(200..300).contains(&status) {
            return Err(parse_error_response(status, &reason, &text));
        }
        serde_json::from_str(&text)
            .map_err(|e| AirportError::with_code(e.to_string(), "network_error"))
    }

    fn send_with_retry(
        &self,
        method: &str,
        path: &str,
        query: &[(&str, &str)],
        body_json: Option<&str>,
        auth: bool,
    ) -> Result<(u16, String, String), AirportError> {
        let deadline = Instant::now() + self.retry.window;
        let mut delay = self.retry.initial_delay;
        loop {
            match self.send_once(method, path, query, body_json, auth) {
                Ok(ok) => return Ok(ok),
                Err(AttemptError::Fatal(err)) => return Err(err),
                Err(AttemptError::PreConnect(err)) => {
                    let now = Instant::now();
                    if now >= deadline {
                        return Err(err);
                    }
                    let wait = delay.min(deadline - now);
                    std::thread::sleep(wait);
                    delay = (delay * 2).min(self.retry.max_delay);
                }
            }
        }
    }

    pub fn health(&self) -> Result<HealthResponse, AirportError> {
        self.request_json("GET", "/api/v1/health", &[], None::<&()>, false)
    }
}

fn classify_transport_error(err: ureq::Error) -> AttemptError {
    if let ureq::Error::Io(io_err) = &err
        && io_err.kind() == io::ErrorKind::ConnectionRefused
    {
        return AttemptError::PreConnect(AirportError::with_code(err.to_string(), "network_error"));
    }
    AttemptError::Fatal(AirportError::with_code(err.to_string(), "network_error"))
}

pub fn parse_error_response(status: u16, reason: &str, body: &str) -> AirportError {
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
    AirportError::with_code(message, code)
}

fn encode_component(input: &str) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::thread;
    use std::time::{SystemTime, UNIX_EPOCH};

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

    fn env_of(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect()
    }

    fn fast_retry() -> RetryPolicy {
        RetryPolicy {
            window: Duration::from_millis(400),
            initial_delay: Duration::from_millis(10),
            max_delay: Duration::from_millis(30),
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
    fn reads_server_env_and_resolves_host_token_without_reading_airport_home() {
        let dir = temp_dir("env");
        fs::write(dir.join("human-token"), "tok-host\n").unwrap();
        let url_file = dir.join("server.url");
        let dir_s = dir.to_string_lossy().to_string();
        let url_s = url_file.to_string_lossy().to_string();

        assert!(ServerConfig::from_env(&env_of(&[("AIRPORT_HOME", &dir_s)])).is_none());

        let env = env_of(&[
            ("AIRPORT_SERVER_URL_FILE", &format!("  {url_s}  ")),
            ("AIRPORT_TOKEN_FILE", " "),
        ]);
        let cfg = ServerConfig::from_env(&env).unwrap();
        assert_eq!(cfg.url_file, Some(url_file.clone()));
        assert_eq!(cfg.token_file, None);
        assert_eq!(
            cfg.resolve_host_token_file(&env).unwrap(),
            dir.join("human-token")
        );

        let url_only_env = env_of(&[("AIRPORT_SERVER_URL", "http://127.0.0.1:7420")]);
        let url_only = ServerConfig::from_env(&url_only_env).unwrap();
        assert_eq!(
            url_only
                .resolve_host_token_file(&url_only_env)
                .unwrap_err()
                .message,
            "AIRPORT_SERVER_URL requires AIRPORT_SERVER_URL_FILE or AIRPORT_SERVER_HOME so the host token can be found"
        );

        assert_eq!(
            server_home(&env_of(&[
                ("XDG_STATE_HOME", "/tmp/xdg"),
                ("HOME", "/tmp/h")
            ])),
            Some(PathBuf::from("/tmp/xdg/airport-server"))
        );
        assert_eq!(
            server_home(&env_of(&[("HOME", "/tmp/h")])),
            Some(PathBuf::from("/tmp/h/.local/state/airport-server"))
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn retries_missing_url_file_and_connection_refused_until_server_ready() {
        let dir = temp_dir("retry-url");
        let url_file = dir.join("server.url");
        let token_file = dir.join("token");
        fs::write(&token_file, "rotated-tok\n").unwrap();

        let (url, server) = serve_once("200 OK", r#"{"status":"ok","commit":"abc1234"}"#);
        let url_file_bg = url_file.clone();
        let writer = thread::spawn(move || {
            thread::sleep(Duration::from_millis(35));
            let tmp = url_file_bg.with_extension("tmp");
            fs::write(&tmp, format!("{url}/\n")).unwrap();
            fs::rename(&tmp, &url_file_bg).unwrap();
        });

        let client = HttpClient::with_retry(
            BaseUrl::File(url_file),
            TokenSource::File(token_file),
            fast_retry(),
        );
        let res: HealthResponse = client
            .request_json("GET", "/api/v1/health", &[], None::<&()>, true)
            .unwrap();
        writer.join().unwrap();
        let req = server.join().unwrap();
        assert_eq!(res.status, "ok");
        assert_eq!(res.commit, "abc1234");
        assert!(
            req.to_ascii_lowercase()
                .contains("authorization: bearer rotated-tok")
        );
        let _ = fs::remove_dir_all(&dir);

        // ConnectionRefused on an unbound port fails after retry window with network_error.
        let closed = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = closed.local_addr().unwrap();
        drop(closed);
        let refused = HttpClient::with_retry(
            BaseUrl::Static(format!("http://{addr}")),
            TokenSource::None,
            RetryPolicy {
                window: Duration::from_millis(40),
                initial_delay: Duration::from_millis(10),
                max_delay: Duration::from_millis(20),
            },
        );
        let err = refused.health().unwrap_err();
        assert_eq!(err.code, "network_error");
    }

    #[test]
    fn never_retries_http_errors_or_post_connect_drops_and_maps_errors_to_one_line() {
        let hits = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let hits_bg = Arc::clone(&hits);
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            hits_bg.fetch_add(1, Ordering::SeqCst);
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf);
            // Drop connection after accept without writing a response (post-connect failure).
        });
        let client = HttpClient::with_retry(
            BaseUrl::Static(format!("http://{addr}")),
            TokenSource::None,
            fast_retry(),
        );
        assert_eq!(client.health().unwrap_err().code, "network_error");
        handle.join().unwrap();
        assert_eq!(hits.load(Ordering::SeqCst), 1);

        let (url, srv) = serve_once(
            "409 Conflict",
            r#"{"error":"conflict","message":"line one\n  line two"}"#,
        );
        let err = HttpClient::with_retry(BaseUrl::Static(url), TokenSource::None, fast_retry())
            .health()
            .unwrap_err();
        srv.join().unwrap();
        assert_eq!(err.code, "conflict");
        assert_eq!(err.message, "line one line two");

        let e501 = parse_error_response(
            501,
            "Not Implemented",
            r#"{"error":"x","message":"not yet"}"#,
        );
        assert_eq!(e501.code, "not_implemented");
        assert_eq!(e501.message, "not yet");
        let eplain = parse_error_response(502, "Bad Gateway", "upstream\ndown");
        assert_eq!(eplain.code, "http_error");
        assert_eq!(eplain.message, "upstream down");
    }
}
