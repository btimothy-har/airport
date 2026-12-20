mod tower_http;
pub(crate) use tower_http::FakeHttp;

use crate::Clock;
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
            s.set_nonblocking(false).unwrap();
            let mut r = BufReader::new(s.try_clone().unwrap());
            let (mut first, mut len) = (String::new(), 0usize);
            r.read_line(&mut first).unwrap();
            loop {
                let mut line = String::new();
                if r.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
                if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                    len = v.trim().parse().unwrap_or(0);
                }
            }
            let mut req_body = vec![0u8; len];
            if len > 0 {
                let _ = r.read_exact(&mut req_body);
            }
            let mut it = first.split_whitespace();
            let (m, p) = (
                it.next().unwrap_or("").to_string(),
                it.next().unwrap_or("").to_string(),
            );
            let (status, body) = handler(&m, &p, &req_body);
            seen.push((m, p));
            let resp = format!(
                "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            let _ = s.write_all(resp.as_bytes());
        }
        seen
    });
    (url, bg)
}

pub(crate) type RecordedRequest = (String, String, Vec<u8>);

pub(crate) struct RecordingHttp {
    url: String,
    stop: std::sync::Arc<std::sync::atomic::AtomicBool>,
    calls: std::sync::Arc<Mutex<Vec<RecordedRequest>>>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl RecordingHttp {
    pub(crate) fn start(
        handler: impl Fn(&str, &str, &[u8]) -> (u16, String) + Send + 'static,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let calls = std::sync::Arc::new(Mutex::new(Vec::new()));
        let (stop_bg, calls_bg) = (stop.clone(), calls.clone());
        let handle = std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(10);
            while !stop_bg.load(Ordering::SeqCst) && Instant::now() < deadline {
                match listener.accept() {
                    Ok((mut s, _)) => {
                        s.set_nonblocking(false).unwrap();
                        let mut r = BufReader::new(s.try_clone().unwrap());
                        let (mut first, mut len) = (String::new(), 0usize);
                        if r.read_line(&mut first).is_err() {
                            continue;
                        }
                        loop {
                            let mut line = String::new();
                            if r.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" {
                                break;
                            }
                            if let Some(v) =
                                line.to_ascii_lowercase().strip_prefix("content-length:")
                            {
                                len = v.trim().parse().unwrap_or(0);
                            }
                        }
                        let mut req_body = vec![0u8; len];
                        if len > 0 {
                            let _ = r.read_exact(&mut req_body);
                        }
                        let mut it = first.split_whitespace();
                        let (m, p) = (
                            it.next().unwrap_or("").to_string(),
                            it.next().unwrap_or("").to_string(),
                        );
                        calls_bg
                            .lock()
                            .unwrap()
                            .push((m.clone(), p.clone(), req_body.clone()));
                        let (status, body) = handler(&m, &p, &req_body);
                        let resp = format!(
                            "HTTP/1.1 {status} OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        );
                        let _ = s.write_all(resp.as_bytes());
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });
        Self {
            url,
            stop,
            calls,
            handle: Some(handle),
        }
    }

    pub(crate) fn url(&self) -> &str {
        &self.url
    }

    pub(crate) fn finish(mut self) -> Vec<RecordedRequest> {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(h) = self.handle.take() {
            h.join().unwrap();
        }
        self.calls.lock().unwrap().clone()
    }
}

impl Drop for RecordingHttp {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

type RunnerHandler = Box<dyn Fn(&str, &[&str]) -> crate::run::CommandOutput + Send + Sync>;

pub(crate) struct ScriptedRunner(pub(crate) Mutex<Vec<Vec<String>>>, RunnerHandler);

impl ScriptedRunner {
    pub(crate) fn new<F>(f: F) -> Self
    where
        F: Fn(&str, &[&str]) -> crate::run::CommandOutput + Send + Sync + 'static,
    {
        Self(Mutex::new(Vec::new()), Box::new(f))
    }
}

impl crate::run::CommandRunner for ScriptedRunner {
    fn run(
        &self,
        prog: &str,
        args: &[&str],
        opts: crate::run::RunOptions<'_>,
    ) -> crate::run::CommandOutput {
        self.0.lock().unwrap().push(
            std::iter::once(prog)
                .chain(args.iter().copied())
                .map(String::from)
                .collect(),
        );
        if prog == "git" {
            return crate::run::SystemRunner.run(prog, args, opts);
        }
        (self.1)(prog, args)
    }
}
