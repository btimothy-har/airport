//! Pure flight naming, title normalization, role template, and charter rendering helpers.

use crate::copies::mkdir_0700;
use crate::host::{Clock, SystemClock, write_file_0600};
use crate::text::{escape_braces, is_js_ws};
use airport_protocol::FlightRecord;
use std::collections::HashSet;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime};
pub const PRODUCT_WORDS: [&str; 5] = ["tower", "airport", "flight", "controller", "ticket"];
pub const BIRDS: [&str; 47] = [
    "kestrel", "heron", "osprey", "falcon", "plover", "wren", "finch", "sparrow", "curlew",
    "pipit", "magpie", "condor", "egret", "ibis", "lark", "oriole", "puffin", "petrel", "avocet",
    "bittern", "dunlin", "merlin", "jackdaw", "linnet", "nuthatch", "pelican", "quail", "raven",
    "shrike", "siskin", "starling", "teal", "thrush", "vireo", "warbler", "whimbrel", "grebe",
    "godwit", "lapwing", "mallard", "nightjar", "skua", "stork", "swallow", "tanager", "toucan",
    "widgeon",
];

pub const REPO_RESTART: &str = "Your session ended and was started again. Your worktree holds your earlier work: check `git status` and `git log`. The tickets you had claimed went back to the queue: wait for the controller.";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LaunchRestart {
    Continued,
    Remade { was: String },
}

pub fn bird_of(id: &str) -> &str {
    if let Some((head, tail)) = id.rsplit_once('-')
        && !tail.is_empty()
        && tail.bytes().all(|b| b.is_ascii_digit())
    {
        head
    } else {
        id
    }
}

pub fn pick_callsign(
    taken: &HashSet<String>,
    beside: &HashSet<String>,
    random: f64,
) -> Option<String> {
    let mut free = Vec::with_capacity(BIRDS.len() * 90);
    for bird in BIRDS {
        for n in 10..=99 {
            let cs = format!("{bird}-{n}");
            if !taken.contains(&cs) {
                free.push(cs);
            }
        }
    }
    if free.is_empty() {
        return None;
    }
    let fresh: Vec<String> = free
        .iter()
        .filter(|cs| !beside.contains(bird_of(cs)))
        .cloned()
        .collect();
    let pool = if fresh.is_empty() { &free } else { &fresh };
    let idx =
        ((random.clamp(0.0, 0.999_999_999_999) * pool.len() as f64) as usize).min(pool.len() - 1);
    Some(pool[idx].clone())
}

pub fn normalize_title(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    cleaned
        .split(is_js_ws)
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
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
        // Advance one brace on a miss so `{{{flight}}` matches `{{flight}}` at offset 1, like the TS regex.
        out.push('{');
        rest = &rest[start + 1..];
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
    for ch in title.chars().flat_map(char::to_lowercase) {
        if ch.is_ascii_lowercase() || ch.is_ascii_digit() {
            slug.push(ch);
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

pub struct LockGuard(PathBuf);

impl LockGuard {
    pub fn dir(&self) -> &Path {
        &self.0
    }
}

impl Drop for LockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub fn sibling_with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut os = path.as_os_str().to_os_string();
    os.push(suffix);
    PathBuf::from(os)
}

pub fn try_lock_at(dir: &Path, stale: Duration, now: SystemTime) -> io::Result<Option<LockGuard>> {
    match fs::create_dir(dir) {
        Ok(()) => return Ok(Some(LockGuard(dir.to_path_buf()))),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => {}
        Err(e) => return Err(e),
    }
    let meta = match fs::metadata(dir) {
        Ok(m) => m,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e),
    };
    let age = meta
        .modified()
        .ok()
        .and_then(|m| now.duration_since(m).ok())
        .unwrap_or(Duration::ZERO);
    if age < stale {
        return Ok(None);
    }
    // Two takers that both judged the lock stale can both win if the later rename moves the earlier one's fresh lock.
    let stale_dir = sibling_with_suffix(dir, &format!(".{}.stale", std::process::id()));
    if let Err(e) = fs::rename(dir, &stale_dir) {
        return match e.kind() {
            ErrorKind::NotFound | ErrorKind::AlreadyExists => Ok(None),
            _ => Err(e),
        };
    }
    let _ = fs::remove_dir_all(&stale_dir);
    match fs::create_dir(dir) {
        Ok(()) => Ok(Some(LockGuard(dir.to_path_buf()))),
        Err(e) if e.kind() == ErrorKind::AlreadyExists => Ok(None),
        Err(e) => Err(e),
    }
}

pub const LAUNCH_GAP_MS: i64 = 5_000;
pub const LAUNCH_LOCK_STALE: Duration = Duration::from_secs(30);
pub const LAUNCH_LOCK_WAIT_MS: i64 = 60_000;
pub const LAUNCH_LOCK_POLL_MS: u64 = 50;

pub fn write_settled_file(settled_file: &Path, now_ms: i64) {
    let temp = settled_file.with_extension(format!("{}.new", std::process::id()));
    if write_file_0600(&temp, &format!("{now_ms}\n")).is_ok() {
        let _ = fs::rename(&temp, settled_file);
    }
}

pub fn settled_wait_ms(settled_file: &Path, gap: Duration, now_ms: i64) -> u64 {
    let gap_ms = i64::try_from(gap.as_millis()).unwrap_or(i64::MAX);
    if gap_ms <= 0 {
        return 0;
    }
    let settled = fs::read_to_string(settled_file)
        .ok()
        .and_then(|s| s.trim().parse::<u64>().ok())
        .map(|v| i64::try_from(v).unwrap_or(i64::MAX))
        .unwrap_or(0);
    let wait_ms = settled
        .saturating_add(gap_ms)
        .saturating_sub(now_ms)
        .min(gap_ms);
    u64::try_from(wait_ms).unwrap_or(0)
}

/// Holds `<user_home>/.local/state/airport-launch.lock` and records the settlement timestamp in
/// `<user_home>/.local/state/airport-launch-settled` when dropped.
pub struct LaunchLockGuard {
    settled_file: PathBuf,
    _lock: LockGuard,
}

impl Drop for LaunchLockGuard {
    fn drop(&mut self) {
        write_settled_file(&self.settled_file, SystemClock.epoch_ms());
    }
}

/// Acquires `<user_home>/.local/state/airport-launch.lock`, waits until at least `gap` has
/// elapsed since `<user_home>/.local/state/airport-launch-settled` (capped at `gap`), and returns
/// a guard that writes the settlement timestamp and removes the lock on drop.
pub async fn acquire_launch_lock(
    user_home: &Path,
    flight_id: &str,
    gap: Duration,
    wait_limit: Duration,
    stale: Duration,
) -> Result<LaunchLockGuard, String> {
    let dir = user_home.join(".local/state");
    mkdir_0700(&dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let lock = dir.join("airport-launch.lock");
    let settled_file = dir.join("airport-launch-settled");
    let deadline = Instant::now() + wait_limit;
    let guard = loop {
        if let Some(g) = try_lock_at(&lock, stale, SystemTime::now())
            .map_err(|e| format!("cannot lock {}: {e}", lock.display()))?
        {
            break g;
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "flight {flight_id} did not start: other launches held {} for a minute: try again shortly",
                lock.display()
            ));
        }
        tokio::time::sleep(Duration::from_millis(LAUNCH_LOCK_POLL_MS)).await;
    };
    let settled_guard = LaunchLockGuard {
        settled_file: settled_file.clone(),
        _lock: guard,
    };
    let wait_ms = settled_wait_ms(&settled_file, gap, SystemClock.epoch_ms());
    if wait_ms > 0 {
        tokio::time::sleep(Duration::from_millis(wait_ms)).await;
    }
    Ok(settled_guard)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn acquire_launch_lock_caps_future_settled_timestamp_at_gap() {
        let n = SystemClock.epoch_ms();
        let dir = std::env::temp_dir().join(format!("ap-mlock-{}-{n}", std::process::id()));
        let state = dir.join(".local/state");
        mkdir_0700(&state).unwrap();
        let settled = state.join("airport-launch-settled");
        write_settled_file(&settled, n + 3_600_000);
        let t0 = Instant::now();
        let guard = acquire_launch_lock(
            &dir,
            "owl-1",
            Duration::from_millis(30),
            Duration::from_secs(1),
            LAUNCH_LOCK_STALE,
        )
        .await
        .unwrap();
        assert!(t0.elapsed() < Duration::from_millis(250));
        drop(guard);
        let written: i64 = fs::read_to_string(&settled)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert!(written >= n);
        let _ = fs::remove_dir_all(&dir);
    }
}
