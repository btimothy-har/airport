//! Flight launch helpers (role/charter rendering, terminal naming, pilot tokens, and cross-tower
//! launch lock), matching `program/flights/launch.ts` and `program/server-store.ts`.

use crate::auth::atomic_symlink;
use crate::copies::mkdir_0700;
use crate::http::{HttpClient, ServerConfig, encode_segment};
use crate::{AirportError, Clock, Env};
use airport_protocol::{FlightRecord, MintTokenRequest, MintTokenResponse, TokenRole};
use serde::de::IgnoredAny;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

pub const FLIGHT_TEMPLATE: &str = "prompts/templates/FLIGHT_TEMPLATE.md";
pub const LAUNCH_GAP_MS: i64 = 5_000;
const LAUNCH_LOCK_STALE_MS: i64 = 30_000;
const LAUNCH_LOCK_WAIT_MS: i64 = 60_000;
const LAUNCH_LOCK_POLL_MS: u64 = 50;
const REPO_RESTART: &str = "Your session ended and was started again. Your worktree holds your earlier work: check `git status` and `git log`. The tickets you had claimed went back to the queue: wait for the controller.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchRestart {
    Continued,
    Remade { was: String },
}

fn io_err(err: io::Error) -> AirportError {
    AirportError::new(err.to_string())
}

fn escape_braces(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars().peekable();
    while let Some(c) = chars.next() {
        out.push(c);
        if c == '{' && matches!(chars.peek(), Some('{' | '%' | '#')) {
            out.push(' ');
        }
    }
    out
}

/// Fills `{{flight}}`, `{{tower}}`, and `{{where}}` in one pass, pulling apart `{{`, `{%`, `{#`.
pub fn flight_role(template: &str, flight: &FlightRecord, tower_label: &str) -> String {
    let where_text = format!("in the {} repository", flight.repo.label);
    let (mut out, mut rest) = (String::with_capacity(template.len()), template);
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after = &rest[start + 2..];
        if let Some((key, tail)) = after.split_once("}}")
            && let Some(v) = match key {
                "flight" => Some(flight.id.as_str()),
                "tower" => Some(tower_label),
                "where" => Some(where_text.as_str()),
                _ => None,
            }
        {
            out.push_str(&escape_braces(v));
            rest = tail;
            continue;
        }
        out.push_str("{{");
        rest = after;
    }
    out.push_str(rest);
    out
}

pub fn flight_charter(flight: &FlightRecord, restart: Option<&LaunchRestart>) -> String {
    let prefix = match restart {
        Some(LaunchRestart::Continued) => format!("{REPO_RESTART}\n\n"),
        Some(LaunchRestart::Remade { was }) => format!(
            "Your session ended and was started again. Your earlier working copy {was} was gone: this is a new one, cut from the default branch as just fetched, so what was not committed and pushed from the old one is not here. The tickets you had claimed went back to the queue: wait for the controller.\n\n"
        ),
        None => String::new(),
    };
    format!(
        "{prefix}# Assigned scope: {}\n\n{}",
        flight.title, flight.charter
    )
}

pub fn terminal_name(id: &str, title: &str) -> String {
    let (mut slug, mut sep) = (String::with_capacity(title.len()), false);
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            sep = false;
        } else if !sep {
            slug.push('-');
            sep = true;
        }
    }
    let slug = slug.trim_matches('-');
    let raw = if slug.is_empty() {
        id.to_string()
    } else {
        format!("{id}-{slug}")
    };
    let cut = &raw[..raw.len().min(32)];
    cut.strip_suffix('-').unwrap_or(cut).to_string()
}

fn write_file_0600(path: &Path, content: &str) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        mkdir_0700(parent)?;
    }
    let mut opts = OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    opts.open(path)?.write_all(content.as_bytes())
}

pub fn flight_token_path(home: &Path, space: &str, id: &str) -> PathBuf {
    home.join("spaces")
        .join(space)
        .join(format!("flight-{id}.token"))
}

fn flight_token_id_path(home: &Path, space: &str, id: &str) -> PathBuf {
    home.join("spaces")
        .join(space)
        .join(format!("flight-{id}.token-id"))
}

pub fn flight_role_path(home: &Path, space: &str, id: &str) -> PathBuf {
    home.join("spaces")
        .join(space)
        .join(format!("flight-{id}.md"))
}

fn delete_token(admin: &HttpClient, token_id: &str) -> Result<(), AirportError> {
    let path = format!("/api/v1/tokens/{}", encode_segment(token_id));
    match admin.request_json::<IgnoredAny>("DELETE", &path, true) {
        Ok(_) => Ok(()),
        Err(e) if e.status == 404 => Ok(()),
        Err(e) => Err(AirportError::new(e.message)),
    }
}

pub fn revoke_flight_token(
    cfg: &ServerConfig,
    env: &dyn Env,
    home: &Path,
    space: &str,
    id: &str,
) -> Result<(), AirportError> {
    let (link, id_file) = (
        flight_token_path(home, space, id),
        flight_token_id_path(home, space, id),
    );
    let token_id = fs::read_to_string(&id_file)
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if !token_id.is_empty() {
        delete_token(&cfg.admin_client(env)?, &token_id)?;
    }
    let _ = fs::remove_file(&link);
    let _ = fs::remove_file(&id_file);
    Ok(())
}

pub fn mint_flight_token(
    cfg: &ServerConfig,
    env: &dyn Env,
    home: &Path,
    space: &str,
    id: &str,
    terminal: &str,
) -> Result<(), AirportError> {
    let admin = cfg.admin_client(env)?;
    let req = MintTokenRequest {
        role: TokenRole::Pilot,
        tower_id: Some(space.into()),
        flight_id: Some(id.into()),
        terminal_key: Some(terminal.into()),
    };
    let minted: MintTokenResponse = admin
        .post_json("/api/v1/tokens", &req, true)
        .map_err(|e| AirportError::new(e.message))?;
    let target = Path::new(&minted.token_file);
    if !target.is_absolute() {
        let _ = delete_token(&admin, &minted.token_id);
        return Err(AirportError::new(
            "server returned a non-absolute token_file path",
        ));
    }
    let (link, id_file) = (
        flight_token_path(home, space, id),
        flight_token_id_path(home, space, id),
    );
    if let Err(err) = write_file_0600(&id_file, &format!("{}\n", minted.token_id))
        .and_then(|()| atomic_symlink(target, &link))
    {
        let _ = delete_token(&admin, &minted.token_id);
        let _ = fs::remove_file(&id_file);
        return Err(io_err(err));
    }
    Ok(())
}

fn try_lock(lock: &Path, stale_ms: i64) -> io::Result<bool> {
    match fs::create_dir(lock) {
        Ok(()) => return Ok(true),
        Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    let Ok(mtime) = fs::metadata(lock).and_then(|m| m.modified()) else {
        return Ok(false);
    };
    if SystemTime::now()
        .duration_since(mtime)
        .map_or(0, |d| d.as_millis() as i64)
        < stale_ms
    {
        return Ok(false);
    }
    let stale = lock.with_extension(format!("lock.{}.stale", std::process::id()));
    let raced = |e: &io::Error| {
        matches!(
            e.kind(),
            io::ErrorKind::NotFound | io::ErrorKind::AlreadyExists
        )
    };
    if let Err(e) = fs::rename(lock, &stale) {
        return if raced(&e) { Ok(false) } else { Err(e) };
    }
    let _ = fs::remove_dir_all(&stale);
    match fs::create_dir(lock) {
        Ok(()) => Ok(true),
        Err(e) if raced(&e) => Ok(false),
        Err(e) => Err(e),
    }
}

/// Runs `launch` under `~/.local/state/airport-launch.lock` at least `LAUNCH_GAP_MS` after the
/// previous launch settled. The settled file is advisory and never fails a launch.
pub fn spaced<T, F>(clock: &dyn Clock, home: &Path, id: &str, launch: F) -> Result<T, AirportError>
where
    F: FnOnce() -> Result<T, AirportError>,
{
    let dir = home.join(".local/state");
    mkdir_0700(&dir).map_err(io_err)?;
    let (lock, settled_file) = (
        dir.join("airport-launch.lock"),
        dir.join("airport-launch-settled"),
    );
    let deadline = clock.epoch_ms() + LAUNCH_LOCK_WAIT_MS;
    while !try_lock(&lock, LAUNCH_LOCK_STALE_MS).map_err(io_err)? {
        if clock.epoch_ms() >= deadline {
            return Err(AirportError::new(format!(
                "flight {id} did not start: other launches held {} for a minute: try again shortly",
                lock.display()
            )));
        }
        clock.sleep(Duration::from_millis(LAUNCH_LOCK_POLL_MS));
    }
    let settled = fs::read_to_string(&settled_file)
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .unwrap_or(0) as i64;
    let wait_ms = (settled + LAUNCH_GAP_MS - clock.epoch_ms()).min(LAUNCH_GAP_MS);
    if wait_ms > 0 {
        clock.sleep(Duration::from_millis(wait_ms as u64));
    }
    let result = launch();
    let temp = settled_file.with_extension(format!("{}.new", std::process::id()));
    if write_file_0600(&temp, &format!("{}\n", clock.epoch_ms())).is_ok() {
        let _ = fs::rename(&temp, &settled_file);
    }
    let _ = fs::remove_dir_all(&lock);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV};
    use crate::test_env::env_of;
    use std::io::{BufRead, BufReader, Read};
    use std::net::TcpListener;
    use std::sync::Mutex;
    use std::sync::atomic::{AtomicI64, Ordering};
    use std::time::{Instant, UNIX_EPOCH};

    struct FakeClock(AtomicI64, Mutex<Vec<u64>>);
    impl FakeClock {
        fn new(ms: i64) -> Self {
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

    fn temp_dir(tag: &str) -> PathBuf {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let raw = std::env::temp_dir().join(format!(
            "airport-launch-parts-{tag}-{}-{n}",
            std::process::id()
        ));
        fs::create_dir_all(&raw).unwrap();
        fs::canonicalize(&raw).unwrap()
    }

    fn spawn_http(
        count: usize,
        handler: impl Fn(&str, &str) -> (u16, String) + Send + 'static,
    ) -> (String, std::thread::JoinHandle<Vec<(String, String)>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let bg = std::thread::spawn(move || {
            let mut seen = Vec::with_capacity(count);
            for _ in 0..count {
                let (mut s, _) = listener.accept().unwrap();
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
                if len > 0 {
                    let _ = r.read_exact(&mut vec![0u8; len]);
                }
                let mut it = first.split_whitespace();
                let (m, p) = (
                    it.next().unwrap_or("").to_string(),
                    it.next().unwrap_or("").to_string(),
                );
                let (status, body) = handler(&m, &p);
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

    #[test]
    fn formats_role_charter_and_terminal_name() {
        let f: FlightRecord = serde_json::from_value(serde_json::json!({
            "id": "kestrel-10", "title": "Fix parser", "charter": "Ship it",
            "repo": {"key": "/r", "label": "alpha", "main": "/r"}, "effort": null,
            "terminal": "", "launched": 0,
            "copy": {"kind": "full", "path": "/w", "branch": "wt/1", "base": "refs/heads/main"}
        }))
        .unwrap();
        assert_eq!(
            flight_role(
                "hi {{flight}} on {{tower}} {{where}} {{unknown}}",
                &f,
                "t{{x}}{%y}{#z}"
            ),
            "hi kestrel-10 on t{ {x}}{ %y}{ #z} in the alpha repository {{unknown}}"
        );
        assert_eq!(
            flight_charter(&f, None),
            "# Assigned scope: Fix parser\n\nShip it"
        );
        assert!(flight_charter(&f, Some(&LaunchRestart::Continued)).starts_with(REPO_RESTART));
        assert!(
            flight_charter(&f, Some(&LaunchRestart::Remade { was: "/old".into() }))
                .contains("earlier working copy /old was gone")
        );
        for (id, title, exp) in [
            ("kestrel-10", "Fix parser", "kestrel-10-fix-parser"),
            ("kestrel-10", "!!!", "kestrel-10"),
            (
                "nuthatch-99",
                "A very long flight title that exceeds thirty two chars",
                "nuthatch-99-a-very-long-flight-t",
            ),
            (
                "nuthatch-99",
                "abcdefghijklmnopqrst-z",
                "nuthatch-99-abcdefghijklmnopqrst",
            ),
        ] {
            assert_eq!(terminal_name(id, title), exp);
        }
    }

    #[test]
    fn spaced_enforces_gap_caps_future_clock_and_times_out_on_held_lock() {
        let uhome = temp_dir("spaced");
        let state = uhome.join(".local/state");
        fs::create_dir_all(&state).unwrap();
        let clock = FakeClock::new(10_000);
        for val in ["8000\n", "999999999\n", "bad\n"] {
            fs::write(state.join("airport-launch-settled"), val).unwrap();
            spaced(&clock, &uhome, "owl-10", || Ok(())).unwrap();
        }
        assert_eq!(*clock.1.lock().unwrap(), vec![3_000, 5_000]);
        fs::create_dir(state.join("airport-launch.lock")).unwrap();
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        let err = spaced(&FakeClock::new(now_ms), &uhome, "owl-10", || Ok(())).unwrap_err();
        assert!(err.message.contains("held") && err.message.contains("for a minute"));
        let _ = fs::remove_dir_all(&uhome);
    }

    #[test]
    fn mint_and_revoke_flight_token_manage_symlink_404_and_non_absolute_rejection() {
        let dir = temp_dir("tokens");
        let (home, admin_tok, pilot_tok) = (
            dir.join("home"),
            dir.join("human-token"),
            dir.join("pilot-tok"),
        );
        fs::write(&admin_tok, "human").unwrap();
        fs::write(&pilot_tok, "pilot").unwrap();
        let pt = pilot_tok.display().to_string();
        let (url, bg) = spawn_http(4, move |m, p| {
            match (m, p) {
            ("POST", "/api/v1/tokens") => (
                200,
                serde_json::json!({"token_id": "tok-1", "token_file": pt, "role": "pilot", "terminal_key": "t1"}).to_string(),
            ),
            ("DELETE", "/api/v1/tokens/tok-1") => (404, r#"{"error":"not_found","message":"gone"}"#.into()),
            other => panic!("unexpected {other:?}"),
        }
        });
        let env = env_of(&[
            (SERVER_URL_ENV, &url),
            (ADMIN_TOKEN_FILE_ENV, admin_tok.to_str().unwrap()),
        ]);
        let cfg = ServerConfig::require_from_env(&env).unwrap();

        mint_flight_token(&cfg, &env, &home, "sp1", "kestrel-10", "t1").unwrap();
        assert_eq!(
            fs::read_link(flight_token_path(&home, "sp1", "kestrel-10")).unwrap(),
            pilot_tok
        );
        assert_eq!(
            fs::read_to_string(flight_token_id_path(&home, "sp1", "kestrel-10"))
                .unwrap()
                .trim(),
            "tok-1"
        );
        // 404 on DELETE is tolerated and local link + id file are removed.
        revoke_flight_token(&cfg, &env, &home, "sp1", "kestrel-10").unwrap();
        assert!(!flight_token_path(&home, "sp1", "kestrel-10").exists());
        assert!(!flight_token_id_path(&home, "sp1", "kestrel-10").exists());
        // Minting again + revoking when id file already gone makes no extra DELETE.
        mint_flight_token(&cfg, &env, &home, "sp1", "kestrel-10", "t1").unwrap();
        revoke_flight_token(&cfg, &env, &home, "sp1", "kestrel-10").unwrap();
        assert_eq!(bg.join().unwrap().len(), 4);

        // Non-absolute token_file is rejected and its token is revoked immediately.
        let (url2, bg2) = spawn_http(2, |m, p| {
            match (m, p) {
            ("POST", "/api/v1/tokens") => (
                200,
                r#"{"token_id":"tok-bad","token_file":"relative/tok","role":"pilot","terminal_key":"t2"}"#.into(),
            ),
            ("DELETE", "/api/v1/tokens/tok-bad") => (200, String::new()),
            other => panic!("unexpected {other:?}"),
        }
        });
        let env2 = env_of(&[
            (SERVER_URL_ENV, &url2),
            (ADMIN_TOKEN_FILE_ENV, admin_tok.to_str().unwrap()),
        ]);
        let cfg2 = ServerConfig::require_from_env(&env2).unwrap();
        let err = mint_flight_token(&cfg2, &env2, &home, "sp1", "kestrel-10", "t2").unwrap_err();
        assert!(err.message.contains("non-absolute"));
        assert_eq!(bg2.join().unwrap().len(), 2);
        let _ = fs::remove_dir_all(&dir);
    }
}
