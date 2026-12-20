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
    fn link_token(&self, id: &str) {
        let dir = SpacePaths::new(&self.home, id).unwrap().dir;
        fs::create_dir_all(&dir).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&self.tok, dir.join("controller.token")).unwrap();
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
        let path = url.strip_prefix("http://x").unwrap_or(url);
        self.calls.lock().unwrap().push((m.into(), path.into()));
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

#[test]
fn close_earlier_flights_fails_closed_on_unreadable_herdr_or_hc_and_keeps_markers() {
    let f = EfFixture::new("unreadable", 100_000);
    let old = mk_tower("sp-old", "/r", "/r", "t-old", 1_000);
    let succ = mk_tower("sp-new", "/r", "/r", "t-new", 5_000);
    let towers_j = serde_json::to_string(&serde_json::json!({ "towers": [old, succ] })).unwrap();
    let fl_old =
        serde_json::to_string(&serde_json::json!({ "flights": [mk_flight("f1", "tf1")] })).unwrap();
    let fl_empty = r#"{"flights":[]}"#;

    let marker = f.marker("sp-old");
    fs::create_dir_all(marker.parent().unwrap()).unwrap();
    fs::write(&marker, "1000").unwrap();

    // 1. herdr-app ls failure closes nothing and preserves gone-since marker.
    let r_ls_err = Runner(|_: &str, _: &[&str]| fail("herdr down"));
    let http1 = FakeHttp::new(&[raw(200, &towers_j), raw(200, &fl_old), raw(200, fl_empty)]);
    let mut closed = 0usize;
    let errs1 = close_earlier_flights_with(
        &f.home,
        &r_ls_err,
        &f.clock,
        &http1.store(&f.home),
        |_, _, _, _, _| {
            closed += 1;
            Ok(())
        },
    );
    assert_eq!(closed, 0);
    assert!(errs1[0].starts_with("closing earlier flights:"));
    assert_eq!(fs::read_to_string(&marker).unwrap(), "1000");

    // 2. hc ls failure closes nothing and preserves gone-since marker.
    let r_hc_err = Runner(|p: &str, a: &[&str]| match (p, a[0]) {
        ("herdr-app", "ls") => {
            ok(r#"{"spaces":[{"id":"sp-new","folder":"/r","machine":null,"tabs":[]}]}"#)
        }
        _ => fail("hc down"),
    });
    let http2 = FakeHttp::new(&[raw(200, &towers_j), raw(200, &fl_old), raw(200, fl_empty)]);
    let errs2 = close_earlier_flights_with(
        &f.home,
        &r_hc_err,
        &f.clock,
        &http2.store(&f.home),
        |_, _, _, _, _| {
            closed += 1;
            Ok(())
        },
    );
    assert_eq!(closed, 0);
    assert!(errs2[0].starts_with("closing earlier flights:"));
    assert_eq!(fs::read_to_string(&marker).unwrap(), "1000");
}

#[test]
fn close_earlier_flights_enforces_listed_live_shown_successor_confirm_time_and_errors() {
    let f = EfFixture::new("guards", 50_000);
    let old = mk_tower("sp-old", "/r", "/r/sub", "t-old", 1_000);
    let succ_dead = mk_tower("sp-dead", "/r", "/r/sub", "t-dead", 9_000);
    let succ_live = mk_tower("sp-live", "/r", "/r", "t-live", 2_000);
    let towers_j =
        serde_json::to_string(&serde_json::json!({ "towers": [old, succ_dead, succ_live] }))
            .unwrap();
    let fl_old = serde_json::to_string(&serde_json::json!({ "flights": [mk_flight("f1", "tf1"), mk_flight("f2", "tf2"), mk_flight("f3", "tf3")] })).unwrap();
    let fl_empty = r#"{"flights":[]}"#;
    let marker = f.marker("sp-old");
    f.link_token("sp-live");

    // 1. Listed workspace or live controller clears gone-since and closes nothing.
    for (ls_json, hc_json_s) in [
        (
            r#"{"spaces":[{"id":"sp-old","folder":"/r","machine":null,"tabs":[]},{"id":"sp-live","folder":"/r","machine":null,"tabs":[]}]}"#,
            r#"{"terminals":[]}"#,
        ),
        (
            r#"{"spaces":[{"id":"sp-live","folder":"/r","machine":null,"tabs":[]}]}"#,
            r#"{"terminals":[{"address":"t-old","state":"live"}]}"#,
        ),
        (
            r#"{"spaces":[{"id":"sp-live","folder":"/r","machine":null,"tabs":[{"id":"tb","name":"1","terminals":[{"terminal":"tf1","pane":"p1"}]}]}]}"#,
            r#"{"terminals":[]}"#,
        ),
    ] {
        fs::create_dir_all(marker.parent().unwrap()).unwrap();
        fs::write(&marker, "1000").unwrap();
        let ls_s = ls_json.to_string();
        let hc_s = hc_json_s.to_string();
        let r = Runner(move |p: &str, a: &[&str]| {
            if (p, a[0]) == ("herdr-app", "ls") {
                ok(&ls_s)
            } else {
                ok(&hc_s)
            }
        });
        let http = FakeHttp::new(&[
            raw(200, &towers_j),
            raw(200, &fl_old),
            raw(200, fl_empty),
            raw(200, fl_empty),
        ]);
        let mut closed = 0usize;
        assert!(
            close_earlier_flights_with(
                &f.home,
                &r,
                &f.clock,
                &http.store(&f.home),
                |_, _, _, _, _| {
                    closed += 1;
                    Ok(())
                }
            )
            .is_empty()
        );
        assert_eq!(closed, 0);
        assert!(!marker.exists());
    }

    // 2. First gone sighting writes gone-since; before GONE_CONFIRM_MS closes nothing; at GONE_CONFIRM_MS ranks live successor over newer dead one, calls start_news once, skips concurrent-close error, formats other errors, removes marker when empty.
    let r_gone = Runner(|p: &str, a: &[&str]| match (p, a[0]) {
        ("herdr-app", "ls") => ok(
            r#"{"spaces":[{"id":"sp-dead","folder":"/r","machine":null,"tabs":[]},{"id":"sp-live","folder":"/r","machine":null,"tabs":[]}]}"#,
        ),
        _ => ok(r#"{"terminals":[{"address":"t-live","state":"live"}]}"#),
    });
    let http_first = FakeHttp::new(&[
        raw(200, &towers_j),
        raw(200, &fl_old),
        raw(200, fl_empty),
        raw(200, fl_empty),
    ]);
    let mut seen: Vec<(String, String)> = Vec::new();
    assert!(
        close_earlier_flights_with(
            &f.home,
            &r_gone,
            &f.clock,
            &http_first.store(&f.home),
            |_, fl, s, _, _| {
                seen.push((fl.id.clone(), s.into()));
                Ok(())
            }
        )
        .is_empty()
    );
    assert!(seen.is_empty());
    assert_eq!(fs::read_to_string(&marker).unwrap(), "50000");

    f.clock.0.set(50_000 + GONE_CONFIRM_MS - 1);
    let http_early = FakeHttp::new(&[
        raw(200, &towers_j),
        raw(200, &fl_old),
        raw(200, fl_empty),
        raw(200, fl_empty),
    ]);
    assert!(
        close_earlier_flights_with(
            &f.home,
            &r_gone,
            &f.clock,
            &http_early.store(&f.home),
            |_, fl, s, _, _| {
                seen.push((fl.id.clone(), s.into()));
                Ok(())
            }
        )
        .is_empty()
    );
    assert!(seen.is_empty());

    f.clock.0.set(50_000 + GONE_CONFIRM_MS);
    let http_go = FakeHttp::new(&[
        raw(200, &towers_j),
        raw(200, &fl_old),
        raw(200, fl_empty),
        raw(200, fl_empty),
        raw(200, "{}"),
        raw(200, fl_empty),
    ]);
    let errs = close_earlier_flights_with(
        &f.home,
        &r_gone,
        &f.clock,
        &http_go.store(&f.home),
        |_, fl, s, _, held| {
            assert!(held.contains("t-live") && held.contains("t-dead"));
            seen.push((fl.id.clone(), s.into()));
            match fl.id.as_str() {
                "f1" => Ok(()),
                "f2" => Err(AirportError::new(
                    "flight f2 was started or closed by another command",
                )),
                _ => Err(AirportError::new("hc kill failed")),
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
    assert_eq!(errs, vec!["alpha: flight f3: hc kill failed"]);
    assert_eq!(
        http_go
            .calls
            .lock()
            .unwrap()
            .iter()
            .filter(|(m, p)| m == "PATCH" && p == "/api/v1/towers/sp-live/controller")
            .count(),
        1
    );
    assert!(!marker.exists());

    // 3. Post-close list_flights 404 clears gone-since (gone tower); 500 reports an error and preserves gone-since.
    fs::write(&marker, "50000").unwrap();
    let http_404 = FakeHttp::new(&[
        raw(200, &towers_j),
        raw(200, &fl_old),
        raw(200, fl_empty),
        raw(200, fl_empty),
        raw(200, "{}"),
        raw(404, "missing"),
    ]);
    assert!(
        close_earlier_flights_with(
            &f.home,
            &r_gone,
            &f.clock,
            &http_404.store(&f.home),
            |_, _, _, _, _| Ok(())
        )
        .is_empty()
    );
    assert!(!marker.exists());

    fs::write(&marker, "50000").unwrap();
    let http_500 = FakeHttp::new(&[
        raw(200, &towers_j),
        raw(200, &fl_old),
        raw(200, fl_empty),
        raw(200, fl_empty),
        raw(200, "{}"),
        raw(500, "db busy"),
    ]);
    let errs_500 = close_earlier_flights_with(
        &f.home,
        &r_gone,
        &f.clock,
        &http_500.store(&f.home),
        |_, _, _, _, _| Ok(()),
    );
    assert!(errs_500.len() == 1 && errs_500[0].starts_with("alpha: "));
    assert!(marker.exists());
}
