//! Flight session liveness classifier and terminal helpers.

use crate::AirportError;
use crate::herdr::{TerminalInfo, hc_json, live_terminals};
use crate::http::{HttpClient, encode_segment};
use crate::ticket_format::flight_of_session;
use airport_machine::Clock;
use airport_machine::copies::real;
use airport_machine::run::CommandRunner;
use airport_protocol::{
    FlightRecord, SessionListResponse, SessionRecord, TicketListResponse, Tower, TowerListResponse,
};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// How long a terminal may run without an agent showing before its session counts as ended.
pub const STARTING_MS: i64 = 120_000;

/// Why a session's claims go back to the queue, whichever command finds it ended.
pub const SESSION_ENDED: &str = "the flight's session ended";
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionState {
    Starting,
    Live,
    Ended,
}

pub fn session_state_of(
    terminal: &str,
    launched_ms: i64,
    live: &HashMap<String, TerminalInfo>,
    clock: &dyn Clock,
) -> SessionState {
    let Some(info) = live.get(terminal).filter(|i| i.state == "live") else {
        return SessionState::Ended;
    };
    if info.status.is_some() {
        SessionState::Live
    } else if clock.epoch_ms() - launched_ms < STARTING_MS {
        SessionState::Starting
    } else {
        SessionState::Ended
    }
}

/// Ends a flight's terminal. Every step runs regardless of earlier failures; returns the first
/// error other than `not_found`.
pub fn end_terminal(runner: &dyn CommandRunner, terminal: &str) -> Option<String> {
    let steps: [&[&str]; 3] = [
        &["kill", "--json", terminal],
        &["wait", terminal, "--timeout", "5", "--json"],
        &["rm", "--json", terminal],
    ];
    let mut left = None;
    for args in steps {
        if let Err(err) = hc_json::<serde_json::Value>(runner, args)
            && err.kind.as_deref() != Some("not_found")
            && left.is_none()
        {
            left = Some(err.message);
        }
    }
    left
}

/// The Git worktree root holding `dir`: walks up from `real(dir)` to the nearest folder
/// containing a `.git` entry (file or directory), else `real(dir)`. A missing path is returned
/// as given.
pub fn worktree_root(dir: &Path) -> PathBuf {
    if !dir.exists() {
        return dir.to_path_buf();
    }
    let start = real(dir);
    let mut cur = start.as_path();
    loop {
        if cur.join(".git").exists() {
            return cur.to_path_buf();
        }
        let Some(parent) = cur.parent() else {
            return start;
        };
        if parent == cur {
            return start;
        }
        cur = parent;
    }
}

/// The folder used to compare `dir` against `flight`: Git worktree root for Git repository
/// flights, exact real path for custom-command copies and folder places.
pub fn normalize_worktree(flight: &FlightRecord, dir: &Path) -> PathBuf {
    if flight.copy.custom.as_deref().is_some_and(|s| !s.is_empty())
        || flight.repo.folder == Some(true)
    {
        real(dir)
    } else {
        worktree_root(dir)
    }
}

/// Whether `dir` is inside the flight's main checkout.
pub fn is_main(flight: &FlightRecord, dir: &Path) -> bool {
    normalize_worktree(flight, dir) == real(Path::new(&flight.repo.main))
}

pub(crate) fn flight_session_key(space: &str, flight: &str, terminal: &str) -> String {
    [space, "/", flight, "@", terminal].concat()
}

pub(crate) fn flight_session_prefix(space: &str, flight: &str) -> String {
    [space, "/", flight, "@"].concat()
}

pub(crate) fn tower_session_prefix(space: &str) -> String {
    [space, "/"].concat()
}

pub(crate) fn tower_label(tower: &Tower) -> Option<&str> {
    tower
        .label
        .as_deref()
        .or(tower.repo_label.as_deref())
        .or_else(|| Path::new(&tower.place_path).file_name()?.to_str())
}

/// The live sessions of other flights whose session row names `worktree`, across every tower on
/// the server: `<flight> (<terminal>)`, `<flight> of the <label> tower (<terminal>)` for another
/// tower's, or `<flight> of another workspace (<terminal>)` when that tower has no label.
/// `live` is read via `live_terminals` only when some other flight's session row matches.
pub fn others_in_worktree(
    runner: &dyn CommandRunner,
    list_client: &HttpClient,
    tower: &Tower,
    flight: &FlightRecord,
    worktree: &Path,
    live: Option<&HashMap<String, TerminalInfo>>,
) -> Result<Vec<String>, AirportError> {
    let own_prefix = flight_session_prefix(&tower.id, &flight.id);
    let target = normalize_worktree(flight, worktree);
    let towers: TowerListResponse = list_client
        .request_json("GET", "/api/v1/towers", true)
        .map_err(|e| AirportError::new(e.message))?;
    let mut matching = Vec::new();
    for t in &towers.towers {
        let path = format!("/api/v1/towers/{}/sessions", encode_segment(&t.id));
        let rows: SessionListResponse = list_client
            .request_json("GET", &path, true)
            .map_err(|e| AirportError::new(e.message))?;
        for row in rows.sessions {
            if !row.key.starts_with(&own_prefix)
                && let Some(wt) = row.worktree.as_deref().filter(|w| !w.is_empty())
                && normalize_worktree(flight, Path::new(wt)) == target
            {
                matching.push(row);
            }
        }
    }
    if matching.is_empty() {
        return Ok(Vec::new());
    }
    let fetched;
    let listed = match live {
        Some(map) => map,
        None => {
            fetched = live_terminals(runner)?;
            &fetched
        }
    };
    let own_space = tower_session_prefix(&tower.id);
    Ok(matching
        .into_iter()
        .filter(|row| listed.get(&row.terminal).is_some_and(|i| i.state == "live"))
        .map(|row| {
            let who = flight_of_session(&row.key);
            if row.key.starts_with(&own_space) {
                format!("{who} ({})", row.terminal)
            } else {
                let label = towers
                    .towers
                    .iter()
                    .find(|t| row.key.starts_with(&tower_session_prefix(&t.id)))
                    .and_then(tower_label);
                match label {
                    Some(l) => format!("{who} of the {l} tower ({})", row.terminal),
                    None => format!("{who} of another workspace ({})", row.terminal),
                }
            }
        })
        .collect())
}

/// A flight's omp session id: `current` when non-empty, else the newest earlier session's that
/// recorded one (a session that ended before its first turn recorded none).
pub fn flight_omp(
    caller: &HttpClient,
    space: &str,
    flight_id: &str,
    current: Option<&str>,
) -> Result<Option<String>, AirportError> {
    if let Some(id) = current.filter(|s| !s.is_empty()) {
        return Ok(Some(id.to_string()));
    }
    let prefix = flight_session_prefix(space, flight_id);
    let path = format!(
        "/api/v1/towers/{}/sessions?prefix={}",
        encode_segment(space),
        encode_segment(&prefix)
    );
    let listed: SessionListResponse = caller
        .request_json("GET", &path, true)
        .map_err(|e| AirportError::new(e.message))?;
    Ok(listed
        .sessions
        .into_iter()
        .find_map(|row| row.omp_session_id.filter(|s| !s.is_empty())))
}

/// The line `start` and `close` add for what the ended session was assigned and had not claimed.
pub fn assigned_line(ids: &[i64], closed: bool) -> Option<String> {
    if ids.is_empty() {
        return None;
    }
    let list = ids
        .iter()
        .map(|id| format!("#{id}"))
        .collect::<Vec<_>>()
        .join(", ");
    Some(if closed {
        format!("Assigned to it and not claimed: {list}: assign them to another flight")
    } else {
        format!("Assigned to its earlier session and not claimed: {list}: assign them again")
    })
}

/// Looks up one session row by exact `key` via `GET /api/v1/towers/{space}/sessions?prefix={key}`.
pub fn session_row(
    caller: &HttpClient,
    space: &str,
    key: &str,
) -> Result<Option<SessionRecord>, AirportError> {
    let path = format!(
        "/api/v1/towers/{}/sessions?prefix={}",
        encode_segment(space),
        encode_segment(key)
    );
    let rows: SessionListResponse = caller
        .request_json("GET", &path, true)
        .map_err(|e| AirportError::new(e.message))?;
    Ok(rows.sessions.into_iter().find(|r| r.key == key))
}

/// Lists open ticket ids assigned to `terminal` via `GET /api/v1/tickets?assigned_to=<terminal>&open=true`.
pub fn assigned_tickets(caller: &HttpClient, terminal: &str) -> Result<Vec<i64>, AirportError> {
    let path = format!(
        "/api/v1/tickets?assigned_to={}&open=true",
        encode_segment(terminal)
    );
    Ok(caller
        .request_json::<TicketListResponse>("GET", &path, true)
        .map_err(|e| AirportError::new(e.message))?
        .tickets
        .into_iter()
        .map(|t| t.ticket.id)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use airport_machine::run::{CommandOutput, RunOptions};
    use std::fs;
    use std::sync::Mutex;
    use std::time::{Duration, Instant};

    struct Fixed(i64);
    impl Clock for Fixed {
        fn now(&self) -> Instant {
            Instant::now()
        }
        fn sleep(&self, _: Duration) {}
        fn epoch_ms(&self) -> i64 {
            self.0
        }
    }

    fn info(state: &str, status: Option<&str>) -> TerminalInfo {
        TerminalInfo {
            state: state.into(),
            status: status.map(String::from),
        }
    }

    #[test]
    fn classifies_state_and_ends_terminal() {
        let live = HashMap::from([
            ("t1".into(), info("live", Some("idle"))),
            ("t2".into(), info("live", None)),
            ("t3".into(), info("exited", Some("idle"))),
        ]);
        let st = |t, ms| session_state_of(t, 1000, &live, &Fixed(ms));
        assert_eq!(st("t1", 999_999), SessionState::Live);
        assert_eq!(st("t2", 120_999), SessionState::Starting);
        assert_eq!(st("t2", 121_000), SessionState::Ended);
        assert_eq!(
            (st("t3", 1001), st("t4", 1001)),
            (SessionState::Ended, SessionState::Ended)
        );

        struct Rec(Mutex<Vec<String>>);
        impl CommandRunner for Rec {
            fn run(&self, _: &str, a: &[&str], _: RunOptions<'_>) -> CommandOutput {
                self.0.lock().unwrap().push(a[0].into());
                let body = match a[0] {
                    "kill" => r#"{"error":{"kind":"not_found","message":"gone"}}"#,
                    "wait" => r#"{"error":{"kind":"timeout","message":"still alive"}}"#,
                    _ => r#"{"error":{"kind":"busy","message":"locked"}}"#,
                };
                CommandOutput {
                    code: 1,
                    stdout: body.into(),
                    stderr: String::new(),
                }
            }
        }
        let rec = Rec(Mutex::new(Vec::new()));
        let err = end_terminal(&rec, "t9");
        assert_eq!(err.as_deref(), Some("hc wait failed: still alive"));
        assert_eq!(*rec.0.lock().unwrap(), vec!["kill", "wait", "rm"]);
    }
    fn sample_flight(main: &Path, custom: Option<&str>, folder: Option<bool>) -> FlightRecord {
        FlightRecord {
            id: "owl-10".into(),
            title: "Fix".into(),
            charter: "Do it".into(),
            repo: airport_protocol::PlaceRef {
                key: main.display().to_string(),
                label: "alpha".into(),
                main: main.display().to_string(),
                folder,
            },
            effort: None,
            terminal: "t1".into(),
            launched: 1000,
            copy: airport_protocol::WorkingCopyRecord {
                kind: airport_protocol::WorkingCopyKind::Full,
                path: main.display().to_string(),
                branch: "wt/1".into(),
                base: "refs/heads/main".into(),
                subfolder: None,
                custom: custom.map(String::from),
            },
        }
    }

    fn sample_tower(id: &str, label: Option<&str>, place_path: &str) -> Tower {
        Tower {
            id: id.into(),
            place_key: place_path.into(),
            place_path: place_path.into(),
            repo_label: None,
            controller_terminal_key: None,
            ended_at: None,
            workspace_id: None,
            reports_enabled: false,
            created_at: 0,
            label: label.map(String::from),
            folder: None,
            space_folder: None,
            repo: None,
            controller: None,
        }
    }

    fn spawn_stub_http(
        routes: Vec<(&'static str, String)>,
    ) -> (String, std::thread::JoinHandle<()>) {
        use std::io::{BufRead, BufReader, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = format!("http://{}", listener.local_addr().unwrap());
        let handle = std::thread::spawn(move || {
            for _ in 0..routes.len() {
                let (mut stream, _) = listener.accept().unwrap();
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut first = String::new();
                reader.read_line(&mut first).unwrap();
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                }
                let req_path = first.split_whitespace().nth(1).unwrap_or("");
                let body = routes
                    .iter()
                    .find(|(p, _)| *p == req_path)
                    .map(|(_, b)| b.as_str())
                    .unwrap_or("{}");
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        (addr, handle)
    }

    #[test]
    fn resolves_worktree_root_and_is_main_for_git_folder_and_custom_flights() {
        let base = std::env::temp_dir().join(format!("airport-fs-wt-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let repo = base.join("repo");
        let sub = repo.join("a/b");
        let wt = base.join("wt");
        let wt_sub = wt.join("pkg");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::create_dir_all(&sub).unwrap();
        fs::create_dir_all(&wt_sub).unwrap();
        fs::write(wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();

        let real_repo = real(&repo);
        let real_wt = real(&wt);
        assert_eq!(worktree_root(&sub), real_repo);
        assert_eq!(worktree_root(&wt_sub), real_wt);
        let missing = base.join("does-not-exist");
        assert_eq!(worktree_root(&missing), missing);

        let git_f = sample_flight(&repo, None, None);
        assert!(is_main(&git_f, &sub));
        assert!(!is_main(&git_f, &wt_sub));
        assert_eq!(normalize_worktree(&git_f, &wt_sub), real_wt);

        // Custom-command and folder flights compare exact real paths rather than walking up.
        let custom_f = sample_flight(&repo, Some("custom"), None);
        assert!(!is_main(&custom_f, &sub));
        assert!(is_main(&custom_f, &repo));
        let folder_f = sample_flight(&repo, None, Some(true));
        assert!(!is_main(&folder_f, &sub));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn finds_others_in_worktree_and_resolves_flight_omp() {
        let base = std::env::temp_dir().join(format!("airport-fs-oth-{}", std::process::id()));
        let _ = fs::remove_dir_all(&base);
        let repo = base.join("repo");
        let wt = base.join("wt");
        let wt_sub = wt.join("nested");
        fs::create_dir_all(repo.join(".git")).unwrap();
        fs::create_dir_all(&wt_sub).unwrap();
        fs::write(wt.join(".git"), "gitdir: ../repo/.git/worktrees/wt\n").unwrap();
        let wt_s = wt.display().to_string();
        let wt_sub_s = wt_sub.display().to_string();

        let t1 = sample_tower("sp1", Some("alpha"), &repo.display().to_string());
        let t2 = sample_tower("sp2", Some("beta"), "/other");
        let towers_json = serde_json::to_string(&TowerListResponse {
            towers: vec![t1.clone(), t2],
        })
        .unwrap();
        let sp1_sessions = serde_json::json!({
            "sessions": [
                {"key": "sp1/owl-10@t0", "terminal": "t0", "worktree": wt_s, "omp_session_id": null},
                {"key": "sp1/hawk-11@t2", "terminal": "t2", "worktree": wt_sub_s, "omp_session_id": null},
                {"key": "sp1/wren-12@t3", "terminal": "t3", "worktree": wt_s, "omp_session_id": null}
            ]
        })
        .to_string();
        let sp2_sessions = serde_json::json!({
            "sessions": [
                {"key": "sp2/lark-13@t4", "terminal": "t4", "worktree": wt_s, "omp_session_id": null}
            ]
        })
        .to_string();
        let omp_sessions = serde_json::json!({
            "sessions": [
                {"key": "sp1/owl-10@t1", "terminal": "t1", "worktree": null, "omp_session_id": null},
                {"key": "sp1/owl-10@t0", "terminal": "t0", "worktree": null, "omp_session_id": "omp-99"}
            ]
        })
        .to_string();

        let (url, handle) = spawn_stub_http(vec![
            ("/api/v1/towers", towers_json),
            ("/api/v1/towers/sp1/sessions", sp1_sessions),
            ("/api/v1/towers/sp2/sessions", sp2_sessions),
            (
                "/api/v1/towers/sp1/sessions?prefix=sp1%2Fowl-10%40",
                omp_sessions,
            ),
        ]);
        let client = HttpClient::new(crate::http::BaseUrl::Static(url), None);
        let flight = sample_flight(&repo, None, None);
        let live = HashMap::from([
            ("t0".into(), info("live", Some("idle"))),
            ("t2".into(), info("live", Some("working"))),
            ("t3".into(), info("exited", None)),
            ("t4".into(), info("live", Some("idle"))),
        ]);
        struct UnusedRunner;
        impl CommandRunner for UnusedRunner {
            fn run(&self, _: &str, _: &[&str], _: RunOptions<'_>) -> CommandOutput {
                panic!("live_terminals should not be called when live map is supplied");
            }
        }
        let others =
            others_in_worktree(&UnusedRunner, &client, &t1, &flight, &wt, Some(&live)).unwrap();
        assert_eq!(others.len(), 2);
        assert!(
            others
                .iter()
                .any(|s| s.contains("hawk-11") && s.contains("t2"))
        );
        assert!(
            others
                .iter()
                .any(|s| s.contains("lark-13") && s.contains("beta") && s.contains("t4"))
        );

        // Current omp id skips HTTP; missing current id falls back to the newest recorded session.
        assert_eq!(
            flight_omp(&client, "sp1", "owl-10", Some("omp-now")).unwrap(),
            Some("omp-now".into())
        );
        assert_eq!(
            flight_omp(&client, "sp1", "owl-10", None).unwrap(),
            Some("omp-99".into())
        );
        handle.join().unwrap();
        let _ = fs::remove_dir_all(&base);
    }
}

#[cfg(test)]
#[path = "flight_state_edge_tests.rs"]
mod edge_tests;

#[cfg(test)]
#[path = "flight_state_safety_tests.rs"]
mod safety_tests;
