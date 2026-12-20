use super::controller_command::SpacePaths;
use super::earlier_flights::{close_earlier_flights, close_earlier_flights_with};
use super::tower_store::TowerClient;
use crate::http::{
    ADMIN_TOKEN_FILE_ENV, BaseUrl, RawResponse, RetryPolicy, SERVER_URL_ENV, TOKEN_FILE_ENV,
    Transport, TransportError,
};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::test_env::env_of;
use crate::{Clock, SystemClock};
use airport_protocol::{
    ControllerRecord, FlightRecord, PlaceRef, Tower, WorkingCopyKind, WorkingCopyRecord,
};
use std::cell::Cell;
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct GuardFixture {
    root: PathBuf,
    home: PathBuf,
    wt: PathBuf,
    tok: PathBuf,
    clock: FixedClock,
}

impl GuardFixture {
    fn new(tag: &str, now_ms: i64) -> Self {
        let ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let raw_dir = std::env::temp_dir().join(format!(
            "airport-ef-guards-{tag}-{}-{ns}",
            std::process::id()
        ));
        fs::create_dir_all(raw_dir.join("state")).unwrap();
        fs::create_dir_all(raw_dir.join("wt")).unwrap();
        let root = fs::canonicalize(&raw_dir).unwrap();
        let home = root.join("state");
        let wt = root.join("wt");
        let tok = root.join("tok.secret");
        fs::write(&tok, "secret").unwrap();
        fs::write(wt.join("dirty.txt"), "keep-me").unwrap();
        Self {
            root,
            home,
            wt,
            tok,
            clock: FixedClock(Cell::new(now_ms)),
        }
    }

    fn marker(&self, id: &str) -> PathBuf {
        SpacePaths::new(&self.home, id)
            .unwrap()
            .dir
            .join("gone-since")
    }

    fn ensure_dir(&self, id: &str) -> PathBuf {
        let d = SpacePaths::new(&self.home, id).unwrap().dir;
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn link_token(&self, id: &str) {
        let dir = self.ensure_dir(id);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&self.tok, dir.join("controller.token")).unwrap();
    }
}

impl Drop for GuardFixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

struct FixedClock(Cell<i64>);
impl Clock for FixedClock {
    fn now(&self) -> Instant {
        Instant::now()
    }
    fn sleep(&self, _: Duration) {}
    fn epoch_ms(&self) -> i64 {
        self.0.get()
    }
}

#[derive(Clone)]
struct TimelineHttp {
    events: Arc<Mutex<Vec<String>>>,
    resps: Arc<Mutex<Vec<RawResponse>>>,
}

impl TimelineHttp {
    fn new(events: Arc<Mutex<Vec<String>>>, resps: &[RawResponse]) -> Self {
        Self {
            events,
            resps: Arc::new(Mutex::new(resps.to_vec())),
        }
    }

    fn store(&self, home: &Path) -> TowerClient<Self, SystemClock> {
        TowerClient::with_parts(
            self.clone(),
            SystemClock,
            BaseUrl::Static("http://x".into()),
            None,
            home.into(),
            RetryPolicy {
                window: Duration::ZERO,
                initial_delay: Duration::ZERO,
                max_delay: Duration::ZERO,
            },
        )
    }
}

impl Transport for TimelineHttp {
    fn send(
        &self,
        m: &str,
        url: &str,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        let path = url.strip_prefix("http://x").unwrap_or(url);
        self.events.lock().unwrap().push(format!("http:{m} {path}"));
        Ok(self.resps.lock().unwrap().remove(0))
    }
}

struct CountingRunner<F> {
    calls: Mutex<Vec<String>>,
    handler: F,
}

impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CountingRunner<F> {
    fn new(handler: F) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            handler,
        }
    }
    fn count(&self) -> usize {
        self.calls.lock().unwrap().len()
    }
}

impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for CountingRunner<F> {
    fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
        assert_ne!(prog, "git", "earlier-flights sweep must never run git");
        self.calls
            .lock()
            .unwrap()
            .push(format!("{prog} {}", args.join(" ")));
        (self.handler)(prog, args)
    }
}

fn raw(status: u16, body: &str) -> RawResponse {
    RawResponse {
        status,
        reason: String::new(),
        body: body.into(),
    }
}

fn ok(s: &str) -> CommandOutput {
    CommandOutput {
        code: 0,
        stdout: s.into(),
        stderr: String::new(),
    }
}

fn mk_tower(id: &str, folder: &str, space_folder: &str, ctrl: Option<(&str, i64)>) -> Tower {
    Tower {
        id: id.into(),
        place_key: folder.into(),
        place_path: folder.into(),
        repo_label: Some("alpha".into()),
        controller_terminal_key: ctrl.map(|_| format!("controller:{id}")),
        taken_from: None,
        reports_enabled: false,
        created_at: ctrl.map(|(_, s)| s).unwrap_or(0),
        label: Some("alpha".into()),
        folder: Some(folder.into()),
        space_folder: Some(space_folder.into()),
        repo: None,
        controller: ctrl.map(|(term, since)| ControllerRecord {
            terminal: term.into(),
            tab: "tb1".into(),
            since,
            launched: since,
        }),
    }
}

fn mk_flight(id: &str, term: &str, wt_path: &str) -> FlightRecord {
    FlightRecord {
        id: id.into(),
        title: "T".into(),
        charter: "C".into(),
        repo: PlaceRef {
            key: "/r".into(),
            label: "alpha".into(),
            main: "/r".into(),
            folder: None,
        },
        terminal: term.into(),
        launched: 1_000,
        effort: None,
        copy: WorkingCopyRecord {
            kind: WorkingCopyKind::Full,
            path: wt_path.into(),
            branch: "b".into(),
            base: "main".into(),
            subfolder: None,
            custom: None,
        },
    }
}

fn j_towers(ts: &[Tower]) -> String {
    serde_json::to_string(&serde_json::json!({ "towers": ts })).unwrap()
}

fn j_flights(fl: &[FlightRecord]) -> String {
    serde_json::to_string(&serde_json::json!({ "flights": fl })).unwrap()
}

fn snapshot_tree(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    fn walk(base: &Path, dir: &Path, out: &mut BTreeMap<PathBuf, Vec<u8>>) {
        for entry in fs::read_dir(dir).unwrap() {
            let entry = entry.unwrap();
            let path = entry.path();
            if path.is_dir() {
                walk(base, &path, out);
            } else {
                let rel = path.strip_prefix(base).unwrap().to_path_buf();
                out.insert(rel, fs::read(&path).unwrap());
            }
        }
    }
    let mut map = BTreeMap::new();
    walk(root, root, &mut map);
    map
}

#[test]
fn sweep_refuses_tower_without_controller_or_without_flights_and_removes_marker() {
    let f = GuardFixture::new("no-ctrl-no-fl", 100_000);
    let succ = mk_tower("sp-new", "/r", "/r", Some(("t-new", 5_000)));
    let no_ctrl = mk_tower("sp-noctrl", "/r", "/r", None);
    let no_flights = mk_tower("sp-nofl", "/r", "/r", Some(("t-old", 1_000)));

    f.ensure_dir("sp-noctrl");
    f.ensure_dir("sp-nofl");
    let m_noctrl = f.marker("sp-noctrl");
    let m_nofl = f.marker("sp-nofl");
    fs::write(&m_noctrl, "1000").unwrap();
    fs::write(&m_nofl, "1000").unwrap();

    let runner = CountingRunner::new(|p: &str, _: &[&str]| {
        if p == "herdr-app" {
            ok(r#"{"spaces":[{"id":"sp-new","folder":"/r","machine":null,"tabs":[]}]}"#)
        } else {
            ok(r#"{"terminals":[]}"#)
        }
    });
    let events = Arc::new(Mutex::new(Vec::new()));
    let http = TimelineHttp::new(
        events,
        &[
            raw(200, &j_towers(&[no_ctrl, no_flights, succ])),
            raw(200, &j_flights(&[mk_flight("f1", "tf1", "/wt")])),
            raw(200, r#"{"flights":[]}"#),
            raw(200, r#"{"flights":[]}"#),
        ],
    );
    let mut closed = 0usize;
    let errs = close_earlier_flights_with(
        &f.home,
        &runner,
        &f.clock,
        &http.store(&f.home),
        |_, _, _, _, _| {
            closed += 1;
            Ok(())
        },
    );
    assert!(errs.is_empty(), "unexpected errors: {errs:?}");
    assert_eq!(closed, 0);
    assert!(!m_noctrl.exists(), "no-controller marker must be removed");
    assert!(!m_nofl.exists(), "no-flights marker must be removed");
}

#[test]
fn sweep_idle_nothing_to_do_and_repeat_run_issue_zero_commands() {
    let f = GuardFixture::new("idle", 100_000);
    let fl_one = j_flights(&[mk_flight("f1", "tf1", "/wt")]);
    let fl_empty = r#"{"flights":[]}"#;

    let panic_runner = CountingRunner::new(|p: &str, a: &[&str]| {
        panic!("idle sweep must run no commands, saw {p} {a:?}")
    });

    // 1. Alone on folder with flights and no marker -> zero commands.
    let alone = mk_tower("sp-alone", "/r", "/r", Some(("t1", 1_000)));
    let h1 = TimelineHttp::new(
        Arc::new(Mutex::new(Vec::new())),
        &[raw(200, &j_towers(&[alone])), raw(200, &fl_one)],
    );
    assert!(
        close_earlier_flights_with(
            &f.home,
            &panic_runner,
            &f.clock,
            &h1.store(&f.home),
            |_, _, _, _, _| Ok(())
        )
        .is_empty()
    );
    assert_eq!(panic_runner.count(), 0);

    // 2. Two towers on different folders, no markers -> zero commands.
    let a = mk_tower("sp-a", "/r1", "/r1", Some(("ta", 1_000)));
    let b = mk_tower("sp-b", "/r2", "/r2", Some(("tb", 2_000)));
    let h2 = TimelineHttp::new(
        Arc::new(Mutex::new(Vec::new())),
        &[
            raw(200, &j_towers(&[a, b])),
            raw(200, &fl_one),
            raw(200, fl_empty),
        ],
    );
    assert!(
        close_earlier_flights_with(
            &f.home,
            &panic_runner,
            &f.clock,
            &h2.store(&f.home),
            |_, _, _, _, _| Ok(())
        )
        .is_empty()
    );
    assert_eq!(panic_runner.count(), 0);

    // 3. Repeat run after flights are closed (empty flights, no marker) -> zero commands.
    let old = mk_tower("sp-old", "/r", "/r", Some(("t-old", 1_000)));
    let succ = mk_tower("sp-new", "/r", "/r", Some(("t-new", 5_000)));
    for _ in 0..2 {
        let h_rep = TimelineHttp::new(
            Arc::new(Mutex::new(Vec::new())),
            &[
                raw(200, &j_towers(&[old.clone(), succ.clone()])),
                raw(200, fl_empty),
                raw(200, fl_empty),
            ],
        );
        assert!(
            close_earlier_flights_with(
                &f.home,
                &panic_runner,
                &f.clock,
                &h_rep.store(&f.home),
                |_, _, _, _, _| Ok(())
            )
            .is_empty()
        );
    }
    assert_eq!(panic_runner.count(), 0);
}

#[test]
fn sweep_handles_future_marker_remote_same_id_invalid_successors_and_list_towers_error() {
    let f = GuardFixture::new("edge-guards", 100_000);
    let old = mk_tower("sp-old", "/r", "/r", Some(("t-old", 1_000)));
    let succ = mk_tower("sp-new", "/r", "/r", Some(("t-new", 5_000)));
    let other_folder_succ = mk_tower("sp-other", "/other", "/other", Some(("t-o", 5_000)));
    let no_ctrl_succ = mk_tower("sp-noctrl", "/r", "/r", None);
    let fl_one = j_flights(&[mk_flight("f1", "tf1", "/wt")]);
    let fl_empty = r#"{"flights":[]}"#;

    f.ensure_dir("sp-old");
    let marker = f.marker("sp-old");

    // 1. Failing list_towers returns error, runs zero commands, leaves marker intact.
    fs::write(&marker, "1000").unwrap();
    let panic_runner = CountingRunner::new(|p: &str, a: &[&str]| {
        panic!("list_towers error must run no commands, saw {p} {a:?}")
    });
    let h_err = TimelineHttp::new(
        Arc::new(Mutex::new(Vec::new())),
        &[raw(500, r#"{"error":"internal","message":"db down"}"#)],
    );
    let errs = close_earlier_flights_with(
        &f.home,
        &panic_runner,
        &f.clock,
        &h_err.store(&f.home),
        |_, _, _, _, _| Ok(()),
    );
    assert_eq!(errs, vec!["closing earlier flights: db down"]);
    assert_eq!(fs::read_to_string(&marker).unwrap(), "1000");

    // 2. Future-dated marker (> now): nothing closed, marker rewritten to now.
    fs::write(&marker, "250000").unwrap();
    let r_gone = CountingRunner::new(|p: &str, _: &[&str]| {
        if p == "herdr-app" {
            ok(r#"{"spaces":[{"id":"sp-new","folder":"/r","machine":null,"tabs":[]}]}"#)
        } else {
            ok(r#"{"terminals":[]}"#)
        }
    });
    let h_fut = TimelineHttp::new(
        Arc::new(Mutex::new(Vec::new())),
        &[
            raw(200, &j_towers(&[old.clone(), succ.clone()])),
            raw(200, &fl_one),
            raw(200, fl_empty),
        ],
    );
    let mut closed = 0usize;
    let errs = close_earlier_flights_with(
        &f.home,
        &r_gone,
        &f.clock,
        &h_fut.store(&f.home),
        |_, _, _, _, _| {
            closed += 1;
            Ok(())
        },
    );
    assert!(errs.is_empty() && closed == 0);
    assert_eq!(fs::read_to_string(&marker).unwrap(), "100000");

    // 3. Remote workspace with the same id as the earlier tower -> listed, nothing closed, marker removed.
    fs::write(&marker, "1000").unwrap();
    let r_remote_same = CountingRunner::new(|p: &str, _: &[&str]| {
        if p == "herdr-app" {
            ok(
                r#"{"spaces":[{"id":"sp-old","folder":"/r","machine":"box2","tabs":[]},{"id":"sp-new","folder":"/r","machine":null,"tabs":[]}]}"#,
            )
        } else {
            ok(r#"{"terminals":[]}"#)
        }
    });
    let h_rem = TimelineHttp::new(
        Arc::new(Mutex::new(Vec::new())),
        &[
            raw(200, &j_towers(&[old.clone(), succ])),
            raw(200, &fl_one),
            raw(200, fl_empty),
        ],
    );
    let errs = close_earlier_flights_with(
        &f.home,
        &r_remote_same,
        &f.clock,
        &h_rem.store(&f.home),
        |_, _, _, _, _| {
            closed += 1;
            Ok(())
        },
    );
    assert!(errs.is_empty() && closed == 0 && !marker.exists());

    // 4. Only other-folder successor and same-folder successor without controller -> nothing closed, marker removed.
    fs::write(&marker, "1000").unwrap();
    let r_bad_succ = CountingRunner::new(|p: &str, _: &[&str]| {
        if p == "herdr-app" {
            ok(
                r#"{"spaces":[{"id":"sp-other","folder":"/other","machine":null,"tabs":[]},{"id":"sp-noctrl","folder":"/r","machine":null,"tabs":[]}]}"#,
            )
        } else {
            ok(r#"{"terminals":[]}"#)
        }
    });
    let h_bad = TimelineHttp::new(
        Arc::new(Mutex::new(Vec::new())),
        &[
            raw(200, &j_towers(&[old, other_folder_succ, no_ctrl_succ])),
            raw(200, &fl_one),
            raw(200, fl_empty),
            raw(200, fl_empty),
        ],
    );
    let errs = close_earlier_flights_with(
        &f.home,
        &r_bad_succ,
        &f.clock,
        &h_bad.store(&f.home),
        |_, _, _, _, _| {
            closed += 1;
            Ok(())
        },
    );
    assert!(errs.is_empty() && closed == 0 && !marker.exists());
}

#[test]
fn sweep_starts_news_before_first_release_breaks_ties_by_id_and_includes_other_tower_flights_in_held()
 {
    let f = GuardFixture::new("tiebreak", 100_000);
    let old1 = mk_tower("sp-old1", "/r", "/r", Some(("t-old1", 1_000)));
    let old2 = mk_tower("sp-old2", "/r", "/r", Some(("t-old2", 1_100)));
    // sp-b and sp-a tie on alive, space_folder, and since -> sp-a wins by id.
    let s_b = mk_tower("sp-b", "/r", "/r", Some(("t-b", 5_000)));
    let s_a = mk_tower("sp-a", "/r", "/r", Some(("t-a", 5_000)));
    f.ensure_dir("sp-old1");
    f.ensure_dir("sp-old2");
    fs::write(f.marker("sp-old1"), "1000").unwrap();
    fs::write(f.marker("sp-old2"), "1000").unwrap();
    f.link_token("sp-a");
    f.link_token("sp-b");

    let events = Arc::new(Mutex::new(Vec::new()));
    let http = TimelineHttp::new(
        Arc::clone(&events),
        &[
            raw(200, &j_towers(&[old1, old2, s_b, s_a])),
            raw(200, &j_flights(&[mk_flight("f1", "tf1", "/wt")])),
            raw(200, &j_flights(&[mk_flight("f2", "tf2", "/wt")])),
            raw(200, &j_flights(&[mk_flight("f-other", "tf-other", "/wt")])),
            raw(200, r#"{"flights":[]}"#),
            raw(200, "{}"),
            raw(200, r#"{"flights":[]}"#),
            raw(200, r#"{"flights":[]}"#),
        ],
    );
    let runner = CountingRunner::new(|p: &str, _: &[&str]| {
        if p == "herdr-app" {
            ok(
                r#"{"spaces":[{"id":"sp-b","folder":"/r","machine":null,"tabs":[]},{"id":"sp-a","folder":"/r","machine":null,"tabs":[]}]}"#,
            )
        } else {
            ok(r#"{"terminals":[]}"#)
        }
    });
    let mut seen_held: Vec<HashSet<String>> = Vec::new();
    let errs = close_earlier_flights_with(
        &f.home,
        &runner,
        &f.clock,
        &http.store(&f.home),
        |_, fl, succ, _, held| {
            events
                .lock()
                .unwrap()
                .push(format!("close:{}:{}", fl.id, succ));
            seen_held.push(held.clone());
            Ok(())
        },
    );
    assert!(errs.is_empty(), "unexpected errors: {errs:?}");

    let log = events.lock().unwrap();
    let patch_pos = log
        .iter()
        .position(|e| e == "http:PATCH /api/v1/towers/sp-a/controller")
        .expect("start_news PATCH must run for sp-a");
    let close1_pos = log
        .iter()
        .position(|e| e == "close:f1:sp-a")
        .expect("f1 must close under sp-a");
    let close2_pos = log
        .iter()
        .position(|e| e == "close:f2:sp-a")
        .expect("f2 must close under sp-a");
    assert!(patch_pos < close1_pos && close1_pos < close2_pos);
    assert_eq!(
        log.iter()
            .filter(|e| e.starts_with("http:PATCH /api/v1/towers/"))
            .count(),
        1
    );
    assert!(seen_held.iter().all(|h| h.contains("tf-other")));
}

#[test]
fn close_earlier_flights_writes_only_marker_and_token_id_and_runs_no_git() {
    let f = GuardFixture::new("tree-snapshot", 100_000);
    let old = mk_tower("sp-old", "/r", "/r", Some(("t-old", 1_000)));
    let succ = mk_tower("sp-new", "/r", "/r", Some(("t-new", 5_000)));
    let fl = mk_flight("f1", "tf1", &f.wt.display().to_string());

    let old_dir = f.ensure_dir("sp-old");
    fs::write(old_dir.join("gone-since"), "1000").unwrap();
    fs::write(old_dir.join("flight-f1.token-id"), "tok-f1\n").unwrap();
    fs::write(old_dir.join("role.md"), "keep-role").unwrap();
    f.link_token("sp-old");
    f.link_token("sp-new");

    let mut before_home = snapshot_tree(&f.home);
    let before_wt = snapshot_tree(&f.wt);

    let towers_j = j_towers(&[old, succ]);
    let fl_one = j_flights(&[fl]);
    let fl_empty = r#"{"flights":[]}"#.to_string();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let addr = listener.local_addr().unwrap();
    let server = std::thread::spawn(move || {
        let mut count = 0usize;
        let mut flights_listed_old = 0usize;
        while count < 8 {
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut stream = loop {
                match listener.accept() {
                    Ok((s, _)) => break s,
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        assert!(
                            Instant::now() < deadline,
                            "timed out waiting for HTTP request #{count}"
                        );
                        std::thread::sleep(Duration::from_millis(5));
                    }
                    Err(e) => panic!("accept failed: {e}"),
                }
            };
            stream.set_nonblocking(false).unwrap();
            let mut buf = [0u8; 4096];
            let n = stream.read(&mut buf).unwrap();
            let head = String::from_utf8_lossy(&buf[..n]);
            let first = head.lines().next().unwrap_or("");
            let mut parts = first.split_whitespace();
            let method = parts.next().unwrap_or("");
            let path = parts.next().unwrap_or("");
            let body = match (method, path) {
                ("GET", "/api/v1/towers") => towers_j.clone(),
                ("GET", "/api/v1/towers/sp-old/flights") => {
                    flights_listed_old += 1;
                    if flights_listed_old == 1 {
                        fl_one.clone()
                    } else {
                        fl_empty.clone()
                    }
                }
                ("GET", "/api/v1/towers/sp-new/flights") => fl_empty.clone(),
                ("PATCH", "/api/v1/towers/sp-new/controller") => "{}".into(),
                ("DELETE", "/api/v1/tokens/tok-f1") => String::new(),
                ("POST", "/api/v1/tickets/release-all") => r#"{"tickets":[]}"#.into(),
                ("DELETE", "/api/v1/towers/sp-old/flights/f1?expected_terminal=tf1") => {
                    String::new()
                }
                other => panic!("unexpected HTTP {other:?}"),
            };
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            );
            stream.write_all(resp.as_bytes()).unwrap();
            count += 1;
        }
    });

    let env = env_of(&[
        ("AIRPORT_HOME", f.home.to_str().unwrap()),
        (SERVER_URL_ENV, &format!("http://{addr}")),
        (TOKEN_FILE_ENV, f.tok.to_str().unwrap()),
        (ADMIN_TOKEN_FILE_ENV, f.tok.to_str().unwrap()),
    ]);
    let runner = CountingRunner::new(|p: &str, _: &[&str]| {
        if p == "herdr-app" {
            ok(r#"{"spaces":[{"id":"sp-new","folder":"/r","machine":null,"tabs":[]}]}"#)
        } else {
            ok(r#"{"terminals":[]}"#)
        }
    });

    let errs = close_earlier_flights(&env, &runner, &f.clock);
    assert!(errs.is_empty(), "unexpected errors: {errs:?}");
    server.join().unwrap();

    before_home.remove(Path::new("spaces/sp-old/gone-since"));
    before_home.remove(Path::new("spaces/sp-old/flight-f1.token-id"));
    assert_eq!(snapshot_tree(&f.home), before_home);
    assert_eq!(snapshot_tree(&f.wt), before_wt);
}
