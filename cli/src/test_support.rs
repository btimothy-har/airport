mod tower_http;
pub(crate) use tower_http::FakeHttp;

use airport_machine::Clock;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::Mutex;
use std::sync::atomic::{AtomicI64, Ordering};
use std::time::{Duration, Instant};

pub(crate) struct FakeClock(pub(crate) AtomicI64, pub(crate) Mutex<Vec<u64>>);
impl FakeClock {
    pub(crate) fn new(ms: i64) -> Self {
        Self(AtomicI64::new(ms), Mutex::new(Vec::new()))
    }
}
impl Clock for FakeClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, d: Duration) {
        let ms = d.as_millis() as u64;
        self.1.lock().unwrap().push(ms);
        self.0.fetch_add(ms as i64, Ordering::SeqCst);
    }
    fn epoch_ms(&self) -> i64 {
        self.0.load(Ordering::SeqCst)
    }
}

pub(crate) fn spawn_http(
    count: usize,
    handler: impl Fn(&str, &str) -> (u16, String) + Send + 'static,
) -> (String, std::thread::JoinHandle<Vec<(String, String)>>) {
    spawn_http_with_body(count, move |m, p, _| handler(m, p))
}

fn read_http_request_with_auth(
    s: &mut std::net::TcpStream,
) -> (String, String, Option<String>, Vec<u8>) {
    s.set_nonblocking(false).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
    let mut r = BufReader::new(s.try_clone().unwrap());
    let (mut first, mut len, mut auth) = (String::new(), 0usize, None);
    r.read_line(&mut first).expect("read HTTP request line");
    loop {
        let mut line = String::new();
        if r.read_line(&mut line).expect("read HTTP header") == 0 || line == "\r\n" {
            break;
        }
        let lower = line.to_ascii_lowercase();
        if let Some(v) = lower.strip_prefix("content-length:") {
            len = v.trim().parse().unwrap_or(0);
        } else if lower.starts_with("authorization:")
            && let Some((_, v)) = line.split_once(':')
        {
            auth = Some(v.trim().to_string());
        }
    }
    let mut req_body = vec![0u8; len];
    if len > 0 {
        r.read_exact(&mut req_body).expect("read HTTP body");
    }
    let mut it = first.split_whitespace();
    (
        it.next().unwrap_or("").to_string(),
        it.next().unwrap_or("").to_string(),
        auth,
        req_body,
    )
}

fn read_http_request(s: &mut std::net::TcpStream) -> (String, String, Vec<u8>) {
    let (m, p, _, body) = read_http_request_with_auth(s);
    (m, p, body)
}

fn write_http_response(s: &mut std::net::TcpStream, status: u16, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    );
    let _ = s.write_all(resp.as_bytes());
}

pub(crate) fn spawn_http_with_body(
    count: usize,
    handler: impl Fn(&str, &str, &[u8]) -> (u16, String) + Send + 'static,
) -> (String, std::thread::JoinHandle<Vec<(String, String)>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let bg = std::thread::spawn(move || {
        let mut seen = Vec::with_capacity(count);
        for _ in 0..count {
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut s = loop {
                match listener.accept() {
                    Ok((stream, _)) => break stream,
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        assert!(
                            Instant::now() < deadline,
                            "spawn_http timed out waiting for request #{}",
                            seen.len() + 1
                        );
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(e) => panic!("accept failed: {e}"),
                }
            };
            let (m, p, req_body) = read_http_request(&mut s);
            let (status, body) = handler(&m, &p, &req_body);
            seen.push((m, p));
            write_http_response(&mut s, status, &body);
        }
        seen
    });
    (url, bg)
}

type RunnerHandler =
    Box<dyn Fn(&str, &[&str]) -> airport_machine::run::CommandOutput + Send + Sync>;

pub(crate) struct ScriptedRunner(pub(crate) Mutex<Vec<Vec<String>>>, RunnerHandler);

impl ScriptedRunner {
    pub(crate) fn new<F>(f: F) -> Self
    where
        F: Fn(&str, &[&str]) -> airport_machine::run::CommandOutput + Send + Sync + 'static,
    {
        Self(Mutex::new(Vec::new()), Box::new(f))
    }
}

impl airport_machine::run::CommandRunner for ScriptedRunner {
    fn run(
        &self,
        prog: &str,
        args: &[&str],
        opts: airport_machine::run::RunOptions<'_>,
    ) -> airport_machine::run::CommandOutput {
        self.0.lock().unwrap().push(
            std::iter::once(prog)
                .chain(args.iter().copied())
                .map(String::from)
                .collect(),
        );
        if prog == "git" {
            return run_git_isolated(args, opts);
        }
        (self.1)(prog, args)
    }
}

/// Runs real `git` with global and system git config disabled (`GIT_CONFIG_GLOBAL=/dev/null`,
/// `GIT_CONFIG_NOSYSTEM=1`) and `commit.gpgsign=false` so tests never sign with a user's key
/// or prompt on user/system git configuration.
pub(crate) fn run_git_isolated(
    args: &[&str],
    opts: airport_machine::run::RunOptions<'_>,
) -> airport_machine::run::CommandOutput {
    let mut env: Vec<(&str, String)> = opts.env.iter().map(|(k, v)| (*k, v.clone())).collect();
    env.push(("GIT_CONFIG_GLOBAL", "/dev/null".into()));
    env.push(("GIT_CONFIG_NOSYSTEM", "1".into()));
    let mut full = Vec::with_capacity(args.len() + 2);
    full.push("-c");
    full.push("commit.gpgsign=false");
    full.extend_from_slice(args);
    let isolated = airport_machine::run::RunOptions {
        cwd: opts.cwd,
        env: &env,
        timeout: opts.timeout,
    };
    airport_machine::run::CommandRunner::run(
        &airport_machine::run::SystemRunner,
        "git",
        &full,
        isolated,
    )
}

pub(crate) fn init_git_repo(dir: &std::path::Path, commit: bool) {
    let d = dir.to_str().unwrap();
    assert_eq!(
        run_git_isolated(
            &["-C", d, "init", "-b", "main"],
            airport_machine::run::RunOptions::default()
        )
        .code,
        0
    );
    if commit {
        for args in [
            &["-C", d, "config", "user.email", "t@t"][..],
            &["-C", d, "config", "user.name", "t"],
            &["-C", d, "commit", "--allow-empty", "-m", "init"],
        ] {
            assert_eq!(
                run_git_isolated(args, airport_machine::run::RunOptions::default()).code,
                0
            );
        }
    }
}

/// Recording loopback HTTP server that accepts requests until `finish()` is called
/// (with a 5 s safety deadline), then drains any late or queued connections for a 200 ms
/// quiet window before closing. Records `(method, path, body)` and replies with scripted
/// `(status, body)` responses in order (defaulting to `200 {}`). Proves a guard sent no
/// forbidden request even when a regressed path ignores HTTP errors or fires asynchronously.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct RecordedHttpRequest {
    pub(crate) method: String,
    pub(crate) path: String,
    pub(crate) auth: Option<String>,
    pub(crate) body: String,
}

pub(crate) struct RecordingHttp {
    pub(crate) url: String,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    bg: std::thread::JoinHandle<Vec<RecordedHttpRequest>>,
}

impl RecordingHttp {
    pub(crate) fn start() -> Self {
        Self::with_responses(Vec::new())
    }

    pub(crate) fn with_responses(responses: Vec<(u16, String)>) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_c = std::sync::Arc::clone(&stop);
        let bg = std::thread::spawn(move || {
            let mut seen = Vec::new();
            let mut queue = std::collections::VecDeque::from(responses);
            let deadline = Instant::now() + Duration::from_secs(5);
            let quiet_window = Duration::from_millis(200);
            let mut quiet_since: Option<Instant> = None;
            loop {
                assert!(
                    Instant::now() < deadline,
                    "RecordingHttp timed out waiting for finish()"
                );
                match listener.accept() {
                    Ok((mut s, _)) => {
                        quiet_since = None;
                        let (method, path, auth, req_body) = read_http_request_with_auth(&mut s);
                        seen.push(RecordedHttpRequest {
                            method,
                            path,
                            auth,
                            body: String::from_utf8_lossy(&req_body).into_owned(),
                        });
                        let (status, body) =
                            queue.pop_front().unwrap_or_else(|| (200, "{}".to_string()));
                        write_http_response(&mut s, status, &body);
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        if stop_c.load(Ordering::SeqCst) {
                            let start = *quiet_since.get_or_insert_with(Instant::now);
                            if start.elapsed() >= quiet_window {
                                break;
                            }
                        }
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(e) => panic!("RecordingHttp accept failed: {e}"),
                }
            }
            seen
        });
        Self { url, stop, bg }
    }

    pub(crate) fn finish_with_auth(self) -> Vec<RecordedHttpRequest> {
        self.stop.store(true, Ordering::SeqCst);
        self.bg.join().unwrap()
    }

    pub(crate) fn finish(self) -> Vec<(String, String, String)> {
        self.finish_with_auth()
            .into_iter()
            .map(|r| (r.method, r.path, r.body))
            .collect()
    }
}
