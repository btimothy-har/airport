use super::controller_command::SpacePaths;
use super::earlier_flights::{GONE_CONFIRM_MS, close_earlier_flights_with};
use super::tower_store::TowerClient;
use crate::http::{BaseUrl, RawResponse, RetryPolicy, Transport, TransportError};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::{AirportError, Clock, SystemClock};
use airport_protocol::{
    ControllerRecord, FlightRecord, PlaceRef, Tower, WorkingCopyKind, WorkingCopyRecord,
};
use std::cell::Cell;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

struct EfFixture {
    root: PathBuf,
    home: PathBuf,
    tok: PathBuf,
    clock: FixedClock,
}
impl EfFixture {
    fn new(tag: &str, now_ms: i64) -> Self {
        let ns = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let raw_dir =
            std::env::temp_dir().join(format!("airport-ef-{tag}-{}-{ns}", std::process::id()));
        fs::create_dir_all(&raw_dir).unwrap();
        let root = fs::canonicalize(&raw_dir).unwrap();
        let home = root.join("state");
        let tok = root.join("tok_succ.tok");
        fs::write(&tok, "secret").unwrap();
        Self {
            root,
            home,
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
    fn run_counting(&self, r: &dyn CommandRunner, resps: &[RawResponse]) -> (Vec<String>, usize) {
        let http = FakeHttp::new(resps);
        let mut n = 0usize;
        let errs = close_earlier_flights_with(
            &self.home,
            r,
            &self.clock,
            &http.store(&self.home),
            |_, _, _, _, _| {
                n += 1;
                Ok(())
            },
        );
        (errs, n)
    }
}
impl Drop for EfFixture {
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
struct FakeHttp {
    calls: Arc<Mutex<Vec<(String, String)>>>,
    resps: Arc<Mutex<Vec<RawResponse>>>,
}
impl FakeHttp {
    fn new(resps: &[RawResponse]) -> Self {
        Self {
            calls: Arc::new(Mutex::new(Vec::new())),
            resps: Arc::new(Mutex::new(resps.to_vec())),
        }
    }
    fn store(&self, home: &Path) -> TowerClient<Self, SystemClock> {
        let z = RetryPolicy {
            window: Duration::ZERO,
            initial_delay: Duration::ZERO,
            max_delay: Duration::ZERO,
        };
        TowerClient::with_parts(
            self.clone(),
            SystemClock,
            BaseUrl::Static("http://x".into()),
            None,
            home.into(),
            z,
        )
    }
}
impl Transport for FakeHttp {
    fn send(
        &self,
        m: &str,
        url: &str,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Result<RawResponse, TransportError> {
        self.calls
            .lock()
            .unwrap()
            .push((m.into(), url.strip_prefix("http://x").unwrap_or(url).into()));
        Ok(self.resps.lock().unwrap().remove(0))
    }
}

struct Runner<F>(F);
impl<F: Fn(&str, &[&str]) -> CommandOutput + Send + Sync> CommandRunner for Runner<F> {
    fn run(&self, prog: &str, args: &[&str], _: RunOptions<'_>) -> CommandOutput {
        (self.0)(prog, args)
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
fn fail(s: &str) -> CommandOutput {
    CommandOutput {
        code: 1,
        stdout: String::new(),
        stderr: s.into(),
    }
}

fn mk_tower(id: &str, folder: &str, space_folder: &str, term: &str, since: i64) -> Tower {
    Tower {
        id: id.into(),
        place_key: folder.into(),
        place_path: folder.into(),
        repo_label: Some("alpha".into()),
        controller_terminal_key: Some(format!("controller:{id}")),
        taken_from: None,
        reports_enabled: false,
        created_at: since,
        label: Some("alpha".into()),
        folder: Some(folder.into()),
        space_folder: Some(space_folder.into()),
        repo: None,
        controller: Some(ControllerRecord {
            terminal: term.into(),
            tab: "tb1".into(),
            since,
            launched: since,
        }),
    }
}

fn mk_flight(id: &str, term: &str) -> FlightRecord {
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
            path: "/wt".into(),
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

#[test]
fn close_earlier_flights_fails_closed_on_unreadable_ls_hc_or_marker_and_enforces_guards() {
    assert_eq!(GONE_CONFIRM_MS, 30_000);
    let f = EfFixture::new("guards", 100_000);
    let old = mk_tower("sp-old", "/r", "/r", "t-old", 1_000);
    let succ = mk_tower("sp-new", "/r", "/r", "t-new", 5_000);
    let towers2 = j_towers(&[old.clone(), succ.clone()]);
    let fl_old = j_flights(&[mk_flight("f1", "tf1")]);
    let fl_empty = r#"{"flights":[]}"#;
    let base_resps = || [raw(200, &towers2), raw(200, &fl_old), raw(200, fl_empty)];
    let marker = f.marker("sp-old");
    f.ensure_dir("sp-old");
    fs::write(&marker, "1000").unwrap();

    // 1a. herdr-app ls fails while hc ls succeeds; and hc ls fails while herdr-app ls succeeds.
    let r_ls = Runner(|p: &str, _: &[&str]| {
        if p == "herdr-app" {
            fail("herdr down")
        } else {
            ok(r#"{"terminals":[]}"#)
        }
    });
    let (e1, c1) = f.run_counting(&r_ls, &base_resps());
    assert!(
        c1 == 0
            && e1[0].starts_with("closing earlier flights:")
            && fs::read_to_string(&marker).unwrap() == "1000"
    );

    let r_hc = Runner(|p: &str, _: &[&str]| {
        if p == "herdr-app" {
            ok(r#"{"spaces":[{"id":"sp-new","folder":"/r","machine":null,"tabs":[]}]}"#)
        } else {
            fail("hc down")
        }
    });
    let (e2, c2) = f.run_counting(&r_hc, &base_resps());
    assert!(
        c2 == 0
            && e2[0].starts_with("closing earlier flights:")
            && fs::read_to_string(&marker).unwrap() == "1000"
    );

    // 1b & 1c. Listed workspace, live controller, controller/flight shown in another tab,
    // unlisted / remote / omitted-machine successor: marker removed and nothing closed.
    let cases = [
        (
            r#"{"spaces":[{"id":"sp-old","folder":"/r","machine":null,"tabs":[]},{"id":"sp-new","folder":"/r","machine":null,"tabs":[]}]}"#,
            r#"{"terminals":[]}"#,
        ),
        (
            r#"{"spaces":[{"id":"sp-new","folder":"/r","machine":null,"tabs":[]}]}"#,
            r#"{"terminals":[{"address":"t-old","state":"live"}]}"#,
        ),
        (
            r#"{"spaces":[{"id":"sp-new","folder":"/r","machine":null,"tabs":[{"id":"tb","name":"1","terminals":[{"terminal":"t-old","pane":"p1"}]}]}]}"#,
            r#"{"terminals":[]}"#,
        ),
        (
            r#"{"spaces":[{"id":"sp-new","folder":"/r","machine":null,"tabs":[{"id":"tb","name":"1","terminals":[{"terminal":"tf1","pane":"p1"}]}]}]}"#,
            r#"{"terminals":[]}"#,
        ),
        (r#"{"spaces":[]}"#, r#"{"terminals":[]}"#),
        (
            r#"{"spaces":[{"id":"sp-new","folder":"/r","machine":"box2","tabs":[]}]}"#,
            r#"{"terminals":[]}"#,
        ),
        (
            r#"{"spaces":[{"id":"sp-new","folder":"/r","tabs":[]}]}"#,
            r#"{"terminals":[]}"#,
        ),
    ];
    for (ls_j, hc_j) in cases {
        fs::write(&marker, "1000").unwrap();
        let (ls_s, hc_s) = (ls_j.to_string(), hc_j.to_string());
        let r = Runner(move |p: &str, _: &[&str]| {
            if p == "herdr-app" {
                ok(&ls_s)
            } else {
                ok(&hc_s)
            }
        });
        let (errs, c) = f.run_counting(&r, &base_resps());
        assert!(errs.is_empty() && c == 0 && !marker.exists());
    }

    // 1d. Alone on folder with a stale gone-since marker: nothing closed, marker removed.
    fs::write(&marker, "1000").unwrap();
    let r_empty = Runner(|p: &str, _: &[&str]| {
        if p == "herdr-app" {
            ok(r#"{"spaces":[]}"#)
        } else {
            ok(r#"{"terminals":[]}"#)
        }
    });
    let (errs_alone, c_alone) = f.run_counting(
        &r_empty,
        &[
            raw(200, &j_towers(std::slice::from_ref(&old))),
            raw(200, &fl_old),
        ],
    );
    assert!(errs_alone.is_empty() && c_alone == 0 && !marker.exists());

    // 3. Marker fail-closed rules: non-NotFound read error, non-ASCII-digit overwritten, missing dir not created.
    let r_gone = Runner(|p: &str, _: &[&str]| {
        if p == "herdr-app" {
            ok(r#"{"spaces":[{"id":"sp-new","folder":"/r","machine":null,"tabs":[]}]}"#)
        } else {
            ok(r#"{"terminals":[]}"#)
        }
    });
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(&marker, "1000").unwrap();
        // Write-only (0o200): read fails with EACCES while an unguarded rewrite would succeed.
        fs::set_permissions(&marker, fs::Permissions::from_mode(0o200)).unwrap();
        let (e_unr, c_unr) = f.run_counting(&r_gone, &base_resps());
        fs::set_permissions(&marker, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(
            c_unr == 0
                && e_unr.len() == 1
                && e_unr[0].starts_with("alpha: ")
                && fs::read_to_string(&marker).unwrap() == "1000"
        );
    }
    fs::write(&marker, "+1000").unwrap();
    let (e_plus, c_plus) = f.run_counting(&r_gone, &base_resps());
    assert!(c_plus == 0 && e_plus.is_empty() && fs::read_to_string(&marker).unwrap() == "100000");

    let old_dir = marker.parent().unwrap();
    fs::remove_dir_all(old_dir).unwrap();
    let (e_nodir, c_nodir) = f.run_counting(&r_gone, &base_resps());
    assert!(
        c_nodir == 0
            && e_nodir.len() == 1
            && e_nodir[0].starts_with("alpha: ")
            && !old_dir.exists()
    );
}

#[test]
fn close_earlier_flights_confirms_ranks_handles_errors_and_updates_marker() {
    let f = EfFixture::new("rank", 50_000);
    let old = mk_tower("sp-old", "/r", "/r/sub", "t-old", 1_000);
    let s_sub = mk_tower("sp-sub", "/r", "/r/sub", "t-sub", 2_000);
    let s_new = mk_tower("sp-new", "/r", "/r", "t-new", 9_000);
    let s_live = mk_tower("sp-live", "/r", "/r", "t-live", 1_500);
    let fl_three = j_flights(&[
        mk_flight("f1", "tf1"),
        mk_flight("f2", "tf2"),
        mk_flight("f3", "tf3"),
    ]);
    let fl_one = j_flights(&[mk_flight("f1", "tf1")]);
    let fl_empty = r#"{"flights":[]}"#;
    let marker = f.marker("sp-old");
    f.ensure_dir("sp-old");
    for id in ["sp-sub", "sp-new", "sp-live"] {
        f.link_token(id);
    }

    let t_live = j_towers(&[old.clone(), s_sub.clone(), s_live.clone()]);
    let r_live = Runner(|p: &str, _: &[&str]| {
        if p == "herdr-app" {
            ok(
                r#"{"spaces":[{"id":"sp-sub","folder":"/r","machine":null,"tabs":[]},{"id":"sp-live","folder":"/r","machine":null,"tabs":[]}]}"#,
            )
        } else {
            ok(r#"{"terminals":[{"address":"t-live","state":"live"}]}"#)
        }
    });
    let (e1, c1) = f.run_counting(
        &r_live,
        &[
            raw(200, &t_live),
            raw(200, &fl_three),
            raw(200, fl_empty),
            raw(200, fl_empty),
        ],
    );
    assert!(e1.is_empty() && c1 == 0 && fs::read_to_string(&marker).unwrap() == "50000");

    f.clock.0.set(50_000 + GONE_CONFIRM_MS - 1);
    let (e2, c2) = f.run_counting(
        &r_live,
        &[
            raw(200, &t_live),
            raw(200, &fl_three),
            raw(200, fl_empty),
            raw(200, fl_empty),
        ],
    );
    assert!(e2.is_empty() && c2 == 0);

    // At 30_000 ms: first flight fails, remaining still run, concurrent-close skipped, start_news once, marker kept if flight remains.
    f.clock.0.set(50_000 + GONE_CONFIRM_MS);
    let mut seen: Vec<(String, String)> = Vec::new();
    let h3 = FakeHttp::new(&[
        raw(200, &t_live),
        raw(200, &fl_three),
        raw(200, fl_empty),
        raw(200, fl_empty),
        raw(200, "{}"),
        raw(200, &fl_one),
    ]);
    let errs = close_earlier_flights_with(
        &f.home,
        &r_live,
        &f.clock,
        &h3.store(&f.home),
        |_, fl, s, _, held| {
            assert!(held.contains("t-live") && held.contains("t-sub"));
            seen.push((fl.id.clone(), s.into()));
            match fl.id.as_str() {
                "f1" => Err(AirportError::new("hc kill failed")),
                "f2" => Err(AirportError::new(
                    "flight f2 was started or closed by another command",
                )),
                _ => Ok(()),
            }
        },
    );
    assert_eq!(
        seen,
        vec![
            ("f1".into(), "sp-live".into()),
            ("f2".into(), "sp-live".into()),
            ("f3".into(), "sp-live".into())
        ]
    );
    assert_eq!(errs, vec!["alpha: flight f1: hc kill failed"]);
    assert_eq!(
        h3.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(m, p)| m == "PATCH" && p == "/api/v1/towers/sp-live/controller")
            .count(),
        1
    );
    assert!(marker.exists());

    // Failing start_news skips that tower's flights.
    let (e_sn, c_sn) = f.run_counting(
        &r_live,
        &[
            raw(200, &t_live),
            raw(200, &fl_one),
            raw(200, fl_empty),
            raw(200, fl_empty),
            raw(500, "down"),
        ],
    );
    assert!(c_sn == 0 && e_sn.len() == 1 && e_sn[0].starts_with("alpha: "));

    // Ranking: (a) two dead successors differing only by space_folder -> same space_folder wins (404 clears marker);
    // (b) two dead successors differing only by controller.since -> newer since wins (500 keeps marker).
    let r_dead = Runner(|p: &str, _: &[&str]| {
        if p == "herdr-app" {
            ok(
                r#"{"spaces":[{"id":"sp-sub","folder":"/r","machine":null,"tabs":[]},{"id":"sp-new","folder":"/r","machine":null,"tabs":[]},{"id":"sp-live","folder":"/r","machine":null,"tabs":[]}]}"#,
            )
        } else {
            ok(r#"{"terminals":[]}"#)
        }
    });
    let mut chosen = String::new();
    let h_sf = FakeHttp::new(&[
        raw(200, &j_towers(&[old.clone(), s_sub, s_new.clone()])),
        raw(200, &fl_one),
        raw(200, fl_empty),
        raw(200, fl_empty),
        raw(200, "{}"),
        raw(404, "gone"),
    ]);
    assert!(
        close_earlier_flights_with(
            &f.home,
            &r_dead,
            &f.clock,
            &h_sf.store(&f.home),
            |_, _, s, _, _| {
                chosen = s.into();
                Ok(())
            }
        )
        .is_empty()
    );
    assert!(chosen == "sp-sub" && !marker.exists());

    fs::write(&marker, "50000").unwrap();
    let h_tm = FakeHttp::new(&[
        raw(200, &j_towers(&[old, s_live, s_new])),
        raw(200, &fl_one),
        raw(200, fl_empty),
        raw(200, fl_empty),
        raw(200, "{}"),
        raw(500, "db busy"),
    ]);
    let e_tm = close_earlier_flights_with(
        &f.home,
        &r_dead,
        &f.clock,
        &h_tm.store(&f.home),
        |_, _, s, _, _| {
            chosen = s.into();
            Ok(())
        },
    );
    assert!(
        chosen == "sp-new" && e_tm.len() == 1 && e_tm[0].starts_with("alpha: ") && marker.exists()
    );
}

#[test]
fn start_news_uses_caller_controller_token_without_minting_and_sweep_works_without_host_token() {
    let f = EfFixture::new("tokens", 100_000);
    let old = mk_tower("sp-old", "/r", "/r", "t-old", 1_000);
    let succ = mk_tower("sp-succ", "/r", "/r", "t-succ", 5_000);
    let towers_j = j_towers(&[old, succ]);
    let fl_one = j_flights(&[mk_flight("f1", "tf1")]);
    let fl_empty = r#"{"flights":[]}"#;
    let marker = f.marker("sp-old");
    f.ensure_dir("sp-old");
    fs::write(&marker, "1000").unwrap();
    let r_gone = Runner(|p: &str, _: &[&str]| {
        if p == "herdr-app" {
            ok(r#"{"spaces":[{"id":"sp-succ","folder":"/r","machine":null,"tabs":[]}]}"#)
        } else {
            ok(r#"{"terminals":[]}"#)
        }
    });

    // 1. No controller.token link, no caller token -> start_news fails without minting (zero POST).
    let h_no = FakeHttp::new(&[raw(200, &towers_j), raw(200, &fl_one), raw(200, fl_empty)]);
    let errs_no = close_earlier_flights_with(
        &f.home,
        &r_gone,
        &f.clock,
        &h_no.store(&f.home),
        |_, _, _, _, _| Ok(()),
    );
    assert!(errs_no.len() == 1 && errs_no[0].contains("no controller token"));
    assert!(!h_no.calls.lock().unwrap().iter().any(|(m, _)| m == "POST"));

    // 2. Caller is successor's controller (no controller.token link) -> PATCH succeeds with zero POST.
    let h_own = FakeHttp::new(&[
        raw(200, &towers_j),
        raw(200, &fl_one),
        raw(200, fl_empty),
        raw(200, "{}"),
        raw(200, fl_empty),
    ]);
    let store_own = h_own
        .store(&f.home)
        .with_caller_controller("sp-succ".into(), f.tok.clone());
    assert!(
        close_earlier_flights_with(&f.home, &r_gone, &f.clock, &store_own, |_, _, _, _, _| Ok(
            ()
        ))
        .is_empty()
    );
    assert!(
        h_own
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|(m, p)| m == "PATCH" && p == "/api/v1/towers/sp-succ/controller")
    );
    assert!(!h_own.calls.lock().unwrap().iter().any(|(m, _)| m == "POST"));

    // 3. close_earlier_flights without host admin token falls back to AIRPORT_TOKEN_FILE with zero errors.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = std::thread::spawn(move || {
        use std::io::{Read, Write};
        let (mut s, _) = listener.accept().unwrap();
        let mut buf = [0u8; 1024];
        let _ = s.read(&mut buf);
        let body = r#"{"towers":[]}"#;
        let _ = write!(
            s,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{}",
            body.len(),
            body
        );
    });
    let url_file = f.root.join("server-url");
    fs::write(&url_file, format!("http://{addr}\n")).unwrap();
    let env = crate::test_env::env_of(&[
        ("AIRPORT_HOME", &f.home.display().to_string()),
        ("AIRPORT_SERVER_URL_FILE", &url_file.display().to_string()),
        ("AIRPORT_TOKEN_FILE", &f.tok.display().to_string()),
    ]);
    let errs = super::earlier_flights::close_earlier_flights(&env, &r_gone, &f.clock);
    assert!(errs.is_empty(), "unexpected errors: {errs:?}");
    srv.join().unwrap();
}
