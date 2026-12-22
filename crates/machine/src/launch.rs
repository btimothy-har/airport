//! Pure flight naming, title normalization, role template, and charter rendering helpers.

use crate::text::{escape_braces, is_js_ws};
use airport_protocol::{FlightEffort, FlightRecord, Tower};
use std::collections::HashSet;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
pub const PRODUCT_WORDS: [&str; 5] = ["tower", "airport", "flight", "controller", "ticket"];
pub const BIRDS: [&str; 47] = [
    "kestrel", "heron", "osprey", "falcon", "plover", "wren", "finch", "sparrow", "curlew",
    "pipit", "magpie", "condor", "egret", "ibis", "lark", "oriole", "puffin", "petrel", "avocet",
    "bittern", "dunlin", "merlin", "jackdaw", "linnet", "nuthatch", "pelican", "quail", "raven",
    "shrike", "siskin", "starling", "teal", "thrush", "vireo", "warbler", "whimbrel", "grebe",
    "godwit", "lapwing", "mallard", "nightjar", "skua", "stork", "swallow", "tanager", "toucan",
    "widgeon",
];

pub const FLIGHT_TEMPLATE: &str = "prompts/templates/FLIGHT_TEMPLATE.md";
const REPO_RESTART: &str = "Your session ended and was started again. Your worktree holds your earlier work: check `git status` and `git log`. The tickets you had claimed went back to the queue: wait for the controller.";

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

fn flight_charter(flight: &FlightRecord, restart: Option<&LaunchRestart>) -> String {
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
pub const LAUNCH_LOCK_WAIT_MS: i64 = 60_000;

/// In-memory launch turn shared by all towers of a server: serializes flight terminal starts and
/// spaces each start at least `gap` after the previous one settled.
#[derive(Debug, Default, Clone)]
pub struct LaunchTurn {
    last_settled: Arc<tokio::sync::Mutex<Option<tokio::time::Instant>>>,
}

/// Releases the launch turn and records the monotonic settlement time when dropped.
pub struct LaunchTurnGuard {
    guard: tokio::sync::OwnedMutexGuard<Option<tokio::time::Instant>>,
}

impl Drop for LaunchTurnGuard {
    fn drop(&mut self) {
        *self.guard = Some(tokio::time::Instant::now());
    }
}

impl LaunchTurn {
    pub fn new() -> Self {
        Self::default()
    }

    /// Acquires the launch turn within `wait_limit`, waits until at least `gap` has elapsed since
    /// the previous launch settled, and returns a guard that records the new settlement time on
    /// drop.
    pub async fn acquire(
        &self,
        flight_id: &str,
        gap: Duration,
        wait_limit: Duration,
    ) -> Result<LaunchTurnGuard, String> {
        let guard = tokio::time::timeout(wait_limit, Arc::clone(&self.last_settled).lock_owned())
            .await
            .map_err(|_| {
                format!(
                    "flight {flight_id} did not start: other launches held the launch turn for a minute: try again shortly"
                )
            })?;
        if !gap.is_zero()
            && let Some(settled) = *guard
        {
            let elapsed = tokio::time::Instant::now().saturating_duration_since(settled);
            let remaining = gap.saturating_sub(elapsed);
            if !remaining.is_zero() {
                tokio::time::sleep(remaining).await;
            }
        }
        Ok(LaunchTurnGuard { guard })
    }
}

pub fn flight_token_path(home: &Path, space: &str, id: &str) -> PathBuf {
    home.join("spaces")
        .join(space)
        .join(format!("flight-{id}.token"))
}

pub fn flight_token_id_path(home: &Path, space: &str, id: &str) -> PathBuf {
    home.join("spaces")
        .join(space)
        .join(format!("flight-{id}.token-id"))
}

pub fn flight_role_path(home: &Path, space: &str, id: &str) -> PathBuf {
    home.join("spaces")
        .join(space)
        .join(format!("flight-{id}.md"))
}

pub fn new_run_id() -> Result<String, String> {
    let mut bytes = [0u8; 8];
    getrandom::getrandom(&mut bytes).map_err(|e| format!("cannot generate run id: {e}"))?;
    Ok(format!("run_{:016x}", u64::from_be_bytes(bytes)))
}

pub fn effort_pick(effort: Option<FlightEffort>) -> Option<(&'static str, &'static str)> {
    match effort {
        Some(FlightEffort::Lo) => Some(("smol", "low")),
        Some(FlightEffort::Hi) => Some(("slow", "high")),
        _ => None,
    }
}

pub fn launch_cwd(main: &Path, worktree: Option<&Path>, subfolder: Option<&str>) -> PathBuf {
    match worktree {
        Some(wt) => match subfolder.filter(|s| !s.is_empty()) {
            Some(sub) if wt.join(sub).is_dir() => wt.join(sub),
            _ => wt.to_path_buf(),
        },
        None => main.to_path_buf(),
    }
}

#[derive(Debug, Clone, Copy)]
pub enum ServerUrlArg<'a> {
    File(&'a Path),
    Url(&'a str),
}

impl<'a> ServerUrlArg<'a> {
    pub fn env_var(self) -> &'static str {
        match self {
            Self::File(_) => "AIRPORT_SERVER_URL_FILE",
            Self::Url(_) => "AIRPORT_SERVER_URL",
        }
    }

    pub fn arg_value(self) -> String {
        match self {
            Self::File(p) => p.to_string_lossy().into_owned(),
            Self::Url(u) => u.to_string(),
        }
    }
}

pub fn flight_shell_line(
    flight: &FlightRecord,
    restart: Option<&LaunchRestart>,
    run_id: &str,
    url: ServerUrlArg<'_>,
) -> String {
    let pick = effort_pick(flight.effort);
    let choose = pick.map_or_else(String::new, |(r, t)| {
        format!("case \"$(omp config get modelRoles --json 2> /dev/null)\" in *'\"{r}\":'*) effort_flag=--model=@{r} ;; *) effort_flag=--thinking={t} ;; esac; ")
    });
    let url_var = url.env_var();
    let cont = if matches!(restart, Some(LaunchRestart::Continued)) {
        " --continue"
    } else {
        ""
    };
    let eff = if pick.is_some() {
        " \"$effort_flag\""
    } else {
        ""
    };
    format!(
        "{choose}unset AIRPORT_ADMIN_TOKEN_FILE; {url_var}=\"${{12}}\" AIRPORT_TOKEN_FILE=\"${{13}}\" AIRPORT_ROLE=flight AIRPORT_RUN_ID=\"{run_id}\" AIRPORT_HOME=\"$4\" AIRPORT_SPACE=\"$5\" AIRPORT_FLIGHT=\"$2\" AIRPORT_REPO=\"$7\" AIRPORT_REPO_LABEL=\"$8\" AIRPORT_MAIN=\"$9\" AIRPORT_FLIGHT_TITLE=\"${{11}}\" sh -c 'AIRPORT_PID=$$ exec \"$@\"' _ omp{cont}{eff} --config \"$3\" --system-prompt-template \"${{10}}\" --extension \"$6\" --extension \"${{6%/*/*}}/flight/index.ts\" --plugin-dir \"${{6%/*/*/*}}/prompts\" \"$1\""
    )
}

#[allow(clippy::too_many_arguments)]
pub fn flight_shell_argv(
    shell: &str,
    line: &str,
    home: &Path,
    install: &Path,
    tower: &Tower,
    flight: &FlightRecord,
    tower_label: &str,
    role_path: &Path,
    restart: Option<&LaunchRestart>,
    url: ServerUrlArg<'_>,
) -> Vec<String> {
    let ps = |p: PathBuf| p.to_string_lossy().into_owned();
    vec![
        shell.to_string(),
        "-lic".to_string(),
        line.to_string(),
        "flight".to_string(),
        flight_charter(flight, restart),
        flight.id.clone(),
        ps(install.join("omp-session/flight/flight.yml")),
        ps(home.to_path_buf()),
        tower.id.clone(),
        ps(install.join("omp-session/shared/extension.ts")),
        tower.place_key.clone(),
        tower_label.to_string(),
        flight.repo.main.clone(),
        ps(role_path.to_path_buf()),
        flight.title.clone(),
        url.arg_value(),
        ps(flight_token_path(home, &tower.id, &flight.id)),
    ]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn launch_turn_serializes_concurrent_launches_with_gap() {
        let turn = LaunchTurn::new();
        let gap = Duration::from_millis(LAUNCH_GAP_MS as u64);
        let wait_limit = Duration::from_millis(LAUNCH_LOCK_WAIT_MS as u64);
        let start = tokio::time::Instant::now();

        let first = turn.acquire("owl-1", gap, wait_limit).await.unwrap();
        assert_eq!(start.elapsed(), Duration::ZERO);

        let turn2 = turn.clone();
        let second = tokio::spawn(async move {
            let guard = turn2.acquire("owl-2", gap, wait_limit).await.unwrap();
            let entered_at = start.elapsed();
            drop(guard);
            entered_at
        });

        // First launch holds the turn for 200 ms before its terminal start settles.
        tokio::time::sleep(Duration::from_millis(200)).await;
        drop(first);

        let second_entered = second.await.unwrap();
        assert_eq!(second_entered, Duration::from_millis(200) + gap);

        // After the full gap has already elapsed, a later launch starts immediately.
        tokio::time::sleep(gap).await;
        let before_third = start.elapsed();
        let _third = turn.acquire("owl-3", gap, wait_limit).await.unwrap();
        assert_eq!(start.elapsed(), before_third);
    }

    #[tokio::test(start_paused = true)]
    async fn launch_turn_records_settle_time_on_error_and_refuses_after_wait_limit() {
        let turn = LaunchTurn::new();
        let gap = Duration::from_millis(LAUNCH_GAP_MS as u64);
        let wait_limit = Duration::from_millis(LAUNCH_LOCK_WAIT_MS as u64);
        let start = tokio::time::Instant::now();

        // Simulate a launch whose terminal start errors after 150 ms.
        let failed: Result<(), &str> = async {
            let _guard = turn.acquire("owl-1", gap, wait_limit).await.unwrap();
            tokio::time::sleep(Duration::from_millis(150)).await;
            Err("rpc failed")
        }
        .await;
        assert!(failed.is_err());

        // The next launch still waits the full gap after the failed launch settled.
        let held = turn.acquire("owl-2", gap, wait_limit).await.unwrap();
        assert_eq!(start.elapsed(), Duration::from_millis(150) + gap);

        // While the turn is held past wait_limit, a waiting launch gives up with the refusal.
        let err = turn
            .acquire("owl-3", gap, wait_limit)
            .await
            .err()
            .expect("waiting past wait_limit must fail");
        assert_eq!(
            err,
            "flight owl-3 did not start: other launches held the launch turn for a minute: try again shortly"
        );
        drop(held);
    }

    #[test]
    fn formats_role_escaping_and_restart_charters() {
        use airport_protocol::{PlaceRef, WorkingCopyKind, WorkingCopyRecord};
        let flight = FlightRecord {
            id: "owl-1".into(),
            title: "Task".into(),
            charter: "Ship it".into(),
            repo: PlaceRef {
                key: "/repo".into(),
                label: "alpha".into(),
                main: "/repo".into(),
                folder: None,
            },
            effort: None,
            terminal: "t1".into(),
            launched: 0,
            copy: WorkingCopyRecord {
                kind: WorkingCopyKind::Full,
                path: "/wt".into(),
                branch: "wt/1".into(),
                base: "main".into(),
                subfolder: None,
            },
        };
        assert_eq!(
            flight_role(
                "hi {{{flight}} on {{tower}} {{where}} {{unknown}}",
                &flight,
                "t{{x}}{%y}{#z}",
            ),
            "hi {owl-1 on t{ {x}}{ %y}{ #z} in the alpha repository {{unknown}}"
        );
        assert_eq!(
            flight_charter(&flight, None),
            "# Assigned scope: Task\n\nShip it"
        );
        assert!(flight_charter(&flight, Some(&LaunchRestart::Continued)).starts_with(REPO_RESTART));
        let remade = flight_charter(&flight, Some(&LaunchRestart::Remade { was: "/old".into() }));
        assert!(remade.contains("earlier working copy /old was gone"));
        assert!(remade.ends_with("# Assigned scope: Task\n\nShip it"));
    }

    #[test]
    fn normalizes_control_characters_and_blank_bom_in_title() {
        assert_eq!(normalize_title("a\u{7f}b\u{85}c"), "a b c");
        assert_eq!(normalize_title("\u{feff} \t\n"), "");
    }

    #[test]
    fn pick_callsign_falls_back_to_used_bird_when_no_fresh_bird_remains() {
        let mut taken = HashSet::new();
        for bird in BIRDS {
            for n in 10..=99u32 {
                let cs = format!("{bird}-{n}");
                if cs != "kestrel-99" {
                    taken.insert(cs);
                }
            }
        }
        let beside: HashSet<String> = ["kestrel".into()].into_iter().collect();
        assert_eq!(
            pick_callsign(&taken, &beside, 0.0),
            Some("kestrel-99".into())
        );
    }
}
