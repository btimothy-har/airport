use super::earlier_flights::{close_earlier_flights, close_earlier_flights_with};
use super::earlier_flights_tests::{EfFixture, j_flights, j_towers, mk_flight, mk_tower, ok, raw};
use crate::http::{ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::install::tests::snapshot_tree;
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::test_env::env_of;
use crate::test_support::{FakeHttp, spawn_http_with_body};
use std::collections::HashSet;
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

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
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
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

#[test]
fn sweep_refuses_tower_without_controller_or_without_flights_and_removes_marker() {
    let f = EfFixture::new("no-ctrl-no-fl", 100_000);
    let succ = mk_tower("sp-new", "/r", "/r", "t-new", 5_000);
    let mut no_ctrl = mk_tower("sp-noctrl", "/r", "/r", "t-none", 1_000);
    no_ctrl.controller = None;
    no_ctrl.controller_terminal_key = None;
    let no_flights = mk_tower("sp-nofl", "/r", "/r", "t-old", 1_000);

    f.ensure_dir("sp-noctrl");
    f.ensure_dir("sp-nofl");
    // Link successor token so a missing no-flights guard would actually PATCH start_news.
    f.link_token("sp-new");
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
    let http = FakeHttp::new(&[
        raw(200, &j_towers(&[no_ctrl, no_flights, succ])),
        raw(200, &j_flights(&[mk_flight("f1", "tf1")])),
        raw(200, r#"{"flights":[]}"#),
        raw(200, r#"{"flights":[]}"#),
    ]);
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
    assert!(
        !http.has("PATCH", "/api/v1/towers/sp-new/controller"),
        "must not PATCH start_news for towers with no controller or no flights"
    );
    assert_eq!(runner.calls(), vec!["herdr-app ls", "hc ls --all --json"]);
    assert!(!m_noctrl.exists(), "no-controller marker must be removed");
    assert!(!m_nofl.exists(), "no-flights marker must be removed");
}

#[test]
fn sweep_idle_nothing_to_do_and_repeat_run_issue_zero_commands() {
    let f = EfFixture::new("idle", 100_000);
    let fl_one = j_flights(&[mk_flight("f1", "tf1")]);
    let fl_empty = r#"{"flights":[]}"#;

    let panic_runner = CountingRunner::new(|p: &str, a: &[&str]| {
        panic!("idle sweep must run no commands, saw {p} {a:?}")
    });

    // 1. Alone on folder with flights and no marker -> zero commands.
    let alone = mk_tower("sp-alone", "/r", "/r", "t1", 1_000);
    let h1 = FakeHttp::new(&[raw(200, &j_towers(&[alone])), raw(200, &fl_one)]);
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
    assert!(panic_runner.calls().is_empty());

    // 2. Two towers on different folders, no markers -> zero commands.
    let a = mk_tower("sp-a", "/r1", "/r1", "ta", 1_000);
    let b = mk_tower("sp-b", "/r2", "/r2", "tb", 2_000);
    let h2 = FakeHttp::new(&[
        raw(200, &j_towers(&[a, b])),
        raw(200, &fl_one),
        raw(200, fl_empty),
    ]);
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
    assert!(panic_runner.calls().is_empty());

    // 3. Repeat run after flights are closed (empty flights, no marker) -> zero commands.
    let old = mk_tower("sp-old", "/r", "/r", "t-old", 1_000);
    let succ = mk_tower("sp-new", "/r", "/r", "t-new", 5_000);
    for _ in 0..2 {
        let h_rep = FakeHttp::new(&[
            raw(200, &j_towers(&[old.clone(), succ.clone()])),
            raw(200, fl_empty),
            raw(200, fl_empty),
        ]);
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
    assert!(panic_runner.calls().is_empty());
}

#[test]
fn sweep_handles_future_marker_remote_same_id_invalid_successors_and_list_towers_error() {
    let f = EfFixture::new("edge-guards", 100_000);
    let old = mk_tower("sp-old", "/r", "/r", "t-old", 1_000);
    let succ = mk_tower("sp-new", "/r", "/r", "t-new", 5_000);
    let other_folder_succ = mk_tower("sp-other", "/other", "/other", "t-o", 5_000);
    let mut no_ctrl_succ = mk_tower("sp-noctrl", "/r", "/r", "t-n", 5_000);
    no_ctrl_succ.controller = None;
    no_ctrl_succ.controller_terminal_key = None;
    let fl_one = j_flights(&[mk_flight("f1", "tf1")]);
    let fl_empty = r#"{"flights":[]}"#;

    f.ensure_dir("sp-old");
    let marker = f.marker("sp-old");

    // 1. Failing list_towers returns error, runs zero commands, leaves marker intact.
    fs::write(&marker, "1000").unwrap();
    let panic_runner = CountingRunner::new(|p: &str, a: &[&str]| {
        panic!("list_towers error must run no commands, saw {p} {a:?}")
    });
    let h_err = FakeHttp::new(&[raw(500, r#"{"error":"internal","message":"db down"}"#)]);
    let errs = close_earlier_flights_with(
        &f.home,
        &panic_runner,
        &f.clock,
        &h_err.store(&f.home),
        |_, _, _, _, _| Ok(()),
    );
    assert_eq!(errs.len(), 1);
    assert!(errs[0].contains("db down"));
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
    let h_fut = FakeHttp::new(&[
        raw(200, &j_towers(&[old.clone(), succ.clone()])),
        raw(200, &fl_one),
        raw(200, fl_empty),
    ]);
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
    let h_rem = FakeHttp::new(&[
        raw(200, &j_towers(&[old.clone(), succ])),
        raw(200, &fl_one),
        raw(200, fl_empty),
    ]);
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
    let h_bad = FakeHttp::new(&[
        raw(200, &j_towers(&[old, other_folder_succ, no_ctrl_succ])),
        raw(200, &fl_one),
        raw(200, fl_empty),
        raw(200, fl_empty),
    ]);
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
    let f = EfFixture::new("tiebreak", 100_000);
    let old1 = mk_tower("sp-old1", "/r", "/r", "t-old1", 1_000);
    let old2 = mk_tower("sp-old2", "/r", "/r", "t-old2", 1_100);
    // sp-b and sp-a tie on alive, space_folder, and since -> sp-a wins by id.
    let s_b = mk_tower("sp-b", "/r", "/r", "t-b", 5_000);
    let s_a = mk_tower("sp-a", "/r", "/r", "t-a", 5_000);
    f.ensure_dir("sp-old1");
    f.ensure_dir("sp-old2");
    fs::write(f.marker("sp-old1"), "1000").unwrap();
    fs::write(f.marker("sp-old2"), "1000").unwrap();
    f.link_token("sp-a");
    f.link_token("sp-b");

    let events = Arc::new(Mutex::new(Vec::new()));
    let http = FakeHttp::new(&[
        raw(200, &j_towers(&[old1, old2, s_b, s_a])),
        raw(200, &j_flights(&[mk_flight("f1", "tf1")])),
        raw(200, &j_flights(&[mk_flight("f2", "tf2")])),
        raw(200, &j_flights(&[mk_flight("f-other", "tf-other")])),
        raw(200, r#"{"flights":[]}"#),
        raw(200, "{}"),
        raw(200, r#"{"flights":[]}"#),
        raw(200, r#"{"flights":[]}"#),
    ])
    .with_event_log(Arc::clone(&events));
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
    let f = EfFixture::new("tree-snapshot", 100_000);
    let wt = f.root.join("wt");
    fs::create_dir_all(&wt).unwrap();
    fs::write(wt.join("dirty.txt"), "keep-me").unwrap();

    let old = mk_tower("sp-old", "/r", "/r", "t-old", 1_000);
    let succ = mk_tower("sp-new", "/r", "/r", "t-new", 5_000);
    let mut fl = mk_flight("f1", "tf1");
    fl.copy.path = wt.display().to_string();

    let old_dir = f.ensure_dir("sp-old");
    fs::write(old_dir.join("gone-since"), "1000").unwrap();
    fs::write(old_dir.join("flight-f1.token-id"), "tok-f1\n").unwrap();
    fs::write(old_dir.join("role.md"), "keep-role").unwrap();
    f.link_token("sp-old");
    f.link_token("sp-new");

    let mut before_home = snapshot_tree(&f.home);
    let before_wt = snapshot_tree(&wt);

    let towers_j = j_towers(&[old, succ]);
    let fl_one = j_flights(&[fl]);
    let fl_empty = r#"{"flights":[]}"#.to_string();
    let old_lists = AtomicUsize::new(0);
    let (url, server) = spawn_http_with_body(8, move |method, path, _| {
        let body = match (method, path) {
            ("GET", "/api/v1/towers") => towers_j.clone(),
            ("GET", "/api/v1/towers/sp-old/flights") => {
                if old_lists.fetch_add(1, Ordering::SeqCst) == 0 {
                    fl_one.clone()
                } else {
                    fl_empty.clone()
                }
            }
            ("GET", "/api/v1/towers/sp-new/flights") => fl_empty.clone(),
            ("PATCH", "/api/v1/towers/sp-new/controller") => "{}".into(),
            ("DELETE", "/api/v1/tokens/tok-f1") => String::new(),
            ("POST", "/api/v1/tickets/release-all") => r#"{"tickets":[]}"#.into(),
            ("DELETE", "/api/v1/towers/sp-old/flights/f1?expected_terminal=tf1") => String::new(),
            other => panic!("unexpected HTTP {other:?}"),
        };
        (200, body)
    });

    let env = env_of(&[
        ("AIRPORT_HOME", f.home.to_str().unwrap()),
        (SERVER_URL_ENV, &url),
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
    assert_eq!(server.join().unwrap().len(), 8);
    assert!(before_home.remove("F:spaces/sp-old/gone-since").is_some());
    assert!(
        before_home
            .remove("F:spaces/sp-old/flight-f1.token-id")
            .is_some()
    );
    assert_eq!(snapshot_tree(&f.home), before_home);
    assert_eq!(snapshot_tree(&wt), before_wt);
}
