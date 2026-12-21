use super::*;
use crate::cli::run_cli;
use crate::http::{SERVER_URL_ENV, TOKEN_FILE_ENV};
use crate::test_env::env_of;
use crate::test_support::{FakeClock, RecordingHttp, ScriptedRunner};
use airport_machine::run::CommandOutput;
use airport_protocol::{
    PlaceRef, SessionPresence, TicketState, TowerStatusQueue, TowerStatusTicketRef,
    WorkingCopyKind, WorkingCopyRecord,
};
use std::sync::atomic::{AtomicU64, Ordering};

static NEXT_DIR: AtomicU64 = AtomicU64::new(1);

struct CheckFixture {
    root: PathBuf,
    home: PathBuf,
    server_home: PathBuf,
    tok: PathBuf,
    copy_dir: PathBuf,
}

impl CheckFixture {
    fn new(tag: &str) -> Self {
        let n = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let root =
            std::env::temp_dir().join(format!("airport-check-{tag}-{}-{n}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let home = root.join("home");
        let server_home = root.join("empty-server-home");
        let copy_dir = root.join("wt-owl-10");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir_all(&server_home).unwrap();
        fs::create_dir_all(&copy_dir).unwrap();
        let tok = root.join("token");
        fs::write(&tok, "ctrl-secret\n").unwrap();
        Self {
            root,
            home,
            server_home,
            tok,
            copy_dir,
        }
    }

    fn controller_env<'a>(&'a self, url: &'a str) -> Vec<(&'a str, &'a str)> {
        vec![
            ("AIRPORT_ROLE", "controller"),
            ("AIRPORT_SPACE", "sp1"),
            ("HC_TERMINAL_ID", "t_ctrl"),
            ("AIRPORT_HOME", self.home.to_str().unwrap()),
            ("AIRPORT_SERVER_HOME", self.server_home.to_str().unwrap()),
            (SERVER_URL_ENV, url),
            (TOKEN_FILE_ENV, self.tok.to_str().unwrap()),
        ]
    }
}
impl Drop for CheckFixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn ok_out(stdout: impl Into<String>) -> CommandOutput {
    CommandOutput {
        code: 0,
        stdout: stdout.into(),
        stderr: String::new(),
    }
}

fn err_out(stdout: impl Into<String>, stderr: impl Into<String>) -> CommandOutput {
    CommandOutput {
        code: 1,
        stdout: stdout.into(),
        stderr: stderr.into(),
    }
}

fn make_flight(
    id: &str,
    terminal: &str,
    launched: i64,
    presence: Option<SessionPresence>,
    grace_until: Option<i64>,
    copy_path: &Path,
    holds: Vec<i64>,
) -> TowerStatusFlight {
    TowerStatusFlight {
        id: id.into(),
        title: format!("Work for {id}"),
        terminal: terminal.into(),
        effort: None,
        launched,
        repo: PlaceRef {
            key: "/repo/alpha".into(),
            label: "alpha".into(),
            main: "/repo/alpha".into(),
            folder: None,
        },
        copy: WorkingCopyRecord {
            kind: WorkingCopyKind::Full,
            path: copy_path.display().to_string(),
            branch: format!("wt/{id}"),
            base: "refs/heads/main".into(),
            subfolder: None,
            custom: None,
        },
        presence,
        run_id: None,
        worktree: None,
        omp_session_id: None,
        presence_changed_at: None,
        grace_until,
        activity: None,
        activity_changed_at: None,
        condition: None,
        hold_number: None,
        plan: None,
        holds: holds
            .into_iter()
            .map(|tid| TowerStatusTicketRef {
                id: tid,
                title: format!("Ticket {tid}"),
                state: TicketState::Claimed,
                assigned_to: None,
                done_by: None,
            })
            .collect(),
        assigned: Vec::new(),
    }
}

fn status_json(flights: Vec<TowerStatusFlight>) -> String {
    let resp = TowerStatusResponse {
        tower_id: "sp1".into(),
        label: Some("alpha".into()),
        place_key: "/repo/alpha".into(),
        place_path: "/repo/alpha".into(),
        server_commit: "abcdef123456".into(),
        controller_presence: Some(SessionPresence::Live),
        place: None,
        flights,
        queue: TowerStatusQueue {
            ready: Vec::new(),
            fresh: Vec::new(),
            done: Vec::new(),
        },
    };
    serde_json::to_string(&resp).unwrap()
}

fn empty_tickets_json() -> String {
    r#"{"tickets":[]}"#.into()
}

fn ticket_json(id: i64, state: &str, holder: Option<&str>) -> serde_json::Value {
    serde_json::json!({"id": id, "place_key": "/repo/alpha", "place_label": "alpha", "title": format!("T{id}"), "body": "b", "state": state, "rank": null, "filed_by": "controller:sp1", "holder": holder, "assigned_to": null, "claimed_at": null, "branch": null, "pull": null, "closed_as": null, "parent": null, "created_at": 1, "updated_at": 1})
}

fn claimed_tickets_json(items: &[(i64, &str)]) -> String {
    let tickets: Vec<_> = items
        .iter()
        .map(|(id, holder)| {
            serde_json::json!({
                "ticket": ticket_json(*id, "claimed", Some(*holder)),
                "latest_update": null,
                "done_by": null,
                "under": null,
                "open_waits_for": [],
                "labels": []
            })
        })
        .collect();
    serde_json::json!({ "tickets": tickets }).to_string()
}

fn released_tickets_json(ids: &[i64]) -> String {
    let tickets: Vec<_> = ids
        .iter()
        .map(|id| ticket_json(*id, "ready", None))
        .collect();
    serde_json::json!({ "tickets": tickets }).to_string()
}
fn runner_with_terminals(terminals: serde_json::Value) -> ScriptedRunner {
    let ls = serde_json::json!({ "error": false, "terminals": terminals }).to_string();
    ScriptedRunner::new(move |prog, args| match (prog, args) {
        ("hc", ["get", "t_ctrl", "--json"]) => ok_out(r#"{"labels":{"herdr.space":"sp1"}}"#),
        ("hc", ["ls", "--all", "--json"]) => ok_out(ls.clone()),
        other => panic!("unexpected command: {other:?}"),
    })
}

fn argv(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
}

#[test]
fn empty_tower_reports_no_flights_and_makes_only_two_reads() {
    let f = CheckFixture::new("empty");
    let http = RecordingHttp::with_responses(vec![
        (200, status_json(vec![])),
        (200, empty_tickets_json()),
    ]);
    let env = env_of(&f.controller_env(&http.url));
    let runner = runner_with_terminals(serde_json::json!([]));
    let clock = FakeClock::new(100_000);

    let out = run_cli(&argv(&["airport", "check"]), &env, None, &runner, &clock);
    let reqs = http.finish();

    assert_eq!(out.code, 0);
    assert!(out.stderr.is_empty());
    assert_eq!(out.stdout, vec!["Tower alpha: no flights to check"]);
    assert_eq!(
        reqs.iter()
            .map(|(m, p, _)| (m.as_str(), p.as_str()))
            .collect::<Vec<_>>(),
        vec![
            ("GET", "/api/v1/towers/sp1/status"),
            (
                "GET",
                "/api/v1/tickets?place=%2Frepo%2Falpha&state=claimed&state=blocked"
            ),
        ]
    );
}

#[test]
fn healthy_starting_blocked_and_error_flights_clear_stale_markers_without_writes() {
    let f = CheckFixture::new("healthy");
    let flights = vec![
        make_flight(
            "owl-10",
            "t1",
            50_000,
            Some(SessionPresence::Live),
            None,
            &f.copy_dir,
            vec![],
        ),
        make_flight("jay-11", "t2", 90_000, None, None, &f.copy_dir, vec![]),
        make_flight(
            "fox-12",
            "t3",
            50_000,
            Some(SessionPresence::Live),
            None,
            &f.copy_dir,
            vec![],
        ),
        make_flight(
            "wren-13",
            "t4",
            50_000,
            Some(SessionPresence::Live),
            None,
            &f.copy_dir,
            vec![],
        ),
    ];
    let gone_dir = f.home.join("spaces/sp1/gone");
    fs::create_dir_all(&gone_dir).unwrap();
    for (id, term) in [
        ("owl-10", "t1"),
        ("jay-11", "t2"),
        ("fox-12", "t3"),
        ("wren-13", "t4"),
    ] {
        fs::write(gone_dir.join(id), format!("1000\n{term}\n")).unwrap();
    }

    let http = RecordingHttp::with_responses(vec![
        (200, status_json(flights)),
        (200, empty_tickets_json()),
    ]);
    let env = env_of(&f.controller_env(&http.url));
    let runner = runner_with_terminals(serde_json::json!([
        {"address": "t1", "state": "live", "status": "working"},
        {"address": "t2", "state": "live", "status": null},
        {"address": "t3", "state": "live", "status": "blocked"},
        {"address": "t4", "state": "live", "status": "error"}
    ]));
    let clock = FakeClock::new(100_000);

    let out = run_cli(&argv(&["airport", "check"]), &env, None, &runner, &clock);
    let reqs = http.finish();

    assert_eq!(out.code, 0);
    assert_eq!(
        out.stdout,
        vec![
            [
                "Tower alpha: 4 flights checked",
                "- owl-10 (t1): ok",
                "- jay-11 (t2): starting",
                "- fox-12 (t3): blocked on a dialog",
                "- wren-13 (t4): terminal error",
            ]
            .join("\n")
        ]
    );
    for id in ["owl-10", "jay-11", "fox-12", "wren-13"] {
        assert!(
            !gone_dir.join(id).exists(),
            "stale marker for {id} must be cleared"
        );
    }
    assert_eq!(reqs.len(), 2);
}

#[test]
fn live_presence_and_active_disconnect_wait_are_skipped_and_clear_aged_markers() {
    let f = CheckFixture::new("live-grace");
    let flights = vec![
        make_flight(
            "owl-10",
            "t1",
            10_000,
            Some(SessionPresence::Live),
            None,
            &f.copy_dir,
            vec![10001],
        ),
        make_flight(
            "jay-11",
            "t2",
            10_000,
            Some(SessionPresence::OutOfContact),
            Some(120_000),
            &f.copy_dir,
            vec![10002],
        ),
    ];
    let gone_dir = f.home.join("spaces/sp1/gone");
    fs::create_dir_all(&gone_dir).unwrap();
    fs::write(gone_dir.join("owl-10"), "1000\nt1\n").unwrap();
    fs::write(gone_dir.join("jay-11"), "1000\nt2\n").unwrap();

    let http = RecordingHttp::with_responses(vec![
        (200, status_json(flights)),
        (200, empty_tickets_json()),
    ]);
    let env = env_of(&f.controller_env(&http.url));
    let runner = runner_with_terminals(serde_json::json!([]));
    let clock = FakeClock::new(100_000);

    let out = run_cli(&argv(&["airport", "check"]), &env, None, &runner, &clock);
    let reqs = http.finish();

    assert_eq!(out.code, 0);
    assert_eq!(
        out.stdout,
        vec![
            [
                "Tower alpha: 2 flights checked",
                "- owl-10 (t1): skipped (server sees session live, terminal not listed)",
                "- jay-11 (t2): skipped (server sees session out of contact; disconnect wait active)",
            ]
            .join("\n")
        ]
    );
    assert!(!gone_dir.join("owl-10").exists());
    assert!(!gone_dir.join("jay-11").exists());
    assert_eq!(reqs.len(), 2, "zero write requests when skipped");
}

#[test]
fn two_sighting_confirmation_records_waits_and_settles_without_removing_working_copy() {
    let f = CheckFixture::new("two-sight");
    let flight = || {
        let mut fl = make_flight(
            "owl-10",
            "t1",
            10_000,
            Some(SessionPresence::OutOfContact),
            None,
            &f.copy_dir,
            vec![10001, 10002],
        );
        fl.run_id = Some("run-1".into());
        fl
    };
    let marker = f.home.join("spaces/sp1/gone/owl-10");

    // First sighting at t=100_000: writes marker, zero HTTP writes.
    let http1 = RecordingHttp::with_responses(vec![
        (200, status_json(vec![flight()])),
        (200, empty_tickets_json()),
    ]);
    let env1 = env_of(&f.controller_env(&http1.url));
    let runner1 = runner_with_terminals(serde_json::json!([]));
    let out1 = run_cli(
        &argv(&["airport", "check"]),
        &env1,
        None,
        &runner1,
        &FakeClock::new(100_000),
    );
    let reqs1 = http1.finish();
    assert_eq!(out1.code, 0);
    assert_eq!(
        out1.stdout,
        vec![
            "Tower alpha: 1 flight checked\n- owl-10 (t1): gone (first sighting; run again after 30s to settle)"
        ]
    );
    assert_eq!(fs::read_to_string(&marker).unwrap(), "100000\nt1|10000|0\n");
    assert_eq!(reqs1.len(), 2);

    // Waiting at t=112_000: 18s remaining, zero HTTP writes.
    let http2 = RecordingHttp::with_responses(vec![
        (200, status_json(vec![flight()])),
        (200, empty_tickets_json()),
    ]);
    let env2 = env_of(&f.controller_env(&http2.url));
    let runner2 = runner_with_terminals(serde_json::json!([]));
    let out2 = run_cli(
        &argv(&["airport", "check"]),
        &env2,
        None,
        &runner2,
        &FakeClock::new(112_000),
    );
    let reqs2 = http2.finish();
    assert_eq!(out2.code, 0);
    assert_eq!(
        out2.stdout,
        vec![
            "Tower alpha: 1 flight checked\n- owl-10 (t1): gone (waiting for confirmation; 18s remaining)"
        ]
    );
    assert_eq!(reqs2.len(), 2);

    // Second sighting at t=130_000: marks session ended and releases tickets; leaves token, flight record, and copy.
    let token_id_file = f.home.join("spaces/sp1/flight-owl-10.token-id");
    fs::create_dir_all(token_id_file.parent().unwrap()).unwrap();
    fs::write(&token_id_file, "tok_owl\n").unwrap();

    let http3 = RecordingHttp::with_responses(vec![
        (200, status_json(vec![flight()])),
        (200, empty_tickets_json()),
        (200, "{}".into()),
        (200, released_tickets_json(&[10002, 10001])),
    ]);
    let env3 = env_of(&f.controller_env(&http3.url));
    let runner3 = runner_with_terminals(serde_json::json!([]));
    let out3 = run_cli(
        &argv(&["airport", "check"]),
        &env3,
        None,
        &runner3,
        &FakeClock::new(130_000),
    );
    let reqs3 = http3.finish();

    assert_eq!(out3.code, 0);
    assert_eq!(
        out3.stdout,
        vec![
            "Tower alpha: 1 flight checked\n- owl-10 (t1): gone (session ended; released #10001, #10002; start it again or close it)"
        ]
    );
    assert_eq!(
        reqs3
            .iter()
            .map(|(m, p, _)| (m.as_str(), p.as_str()))
            .collect::<Vec<_>>(),
        vec![
            ("GET", "/api/v1/towers/sp1/status"),
            (
                "GET",
                "/api/v1/tickets?place=%2Frepo%2Falpha&state=claimed&state=blocked"
            ),
            (
                "POST",
                "/api/v1/towers/sp1/sessions/sp1%2Fowl-10%40t1/ended"
            ),
            ("POST", "/api/v1/tickets/release-all"),
        ]
    );
    assert_eq!(reqs3[2].2, r#"{"run_id":"run-1"}"#);
    assert!(reqs3[3].2.contains("\"holder\":\"sp1/owl-10@t1\""));
    assert!(reqs3[3].2.contains(SESSION_ENDED));
    assert!(
        token_id_file.exists(),
        "check must never revoke flight token"
    );
    assert!(!marker.exists());
    assert!(f.copy_dir.exists(), "working copy must never be deleted");
}

#[test]
fn restarted_flight_with_new_terminal_resets_confirmation_marker() {
    let f = CheckFixture::new("restart");
    let gone_dir = f.home.join("spaces/sp1/gone");
    fs::create_dir_all(&gone_dir).unwrap();
    let marker = gone_dir.join("owl-10");
    fs::write(&marker, "100000\nt_old\n").unwrap();

    let flight = make_flight(
        "owl-10",
        "t_new",
        150_000,
        Some(SessionPresence::Ended),
        None,
        &f.copy_dir,
        vec![],
    );
    let http = RecordingHttp::with_responses(vec![
        (200, status_json(vec![flight])),
        (200, empty_tickets_json()),
    ]);
    let env = env_of(&f.controller_env(&http.url));
    let runner = runner_with_terminals(serde_json::json!([]));

    let out = run_cli(
        &argv(&["airport", "check"]),
        &env,
        None,
        &runner,
        &FakeClock::new(200_000),
    );
    let reqs = http.finish();

    assert_eq!(out.code, 0);
    assert!(out.stdout[0].contains("gone (first sighting; run again after 30s to settle)"));
    assert_eq!(
        fs::read_to_string(&marker).unwrap(),
        "200000\nt_new|150000|0\n"
    );
    assert_eq!(
        reqs.len(),
        2,
        "must not close on mismatched terminal marker"
    );
}

#[test]
fn dry_run_makes_zero_http_writes_and_touches_no_marker_files() {
    let f = CheckFixture::new("dry-run");
    let gone_dir = f.home.join("spaces/sp1/gone");
    fs::create_dir_all(&gone_dir).unwrap();
    let aged_marker = gone_dir.join("owl-10");
    let healthy_marker = gone_dir.join("jay-11");
    let blocked_marker = gone_dir.join("wren-13");
    let skipped_marker = gone_dir.join("lark-14");
    for (m, t) in [
        (&aged_marker, "t1"),
        (&healthy_marker, "t2"),
        (&blocked_marker, "t4"),
        (&skipped_marker, "t5"),
    ] {
        fs::write(m, format!("100000\n{t}|10000|0\n")).unwrap();
    }

    let flights = vec![
        make_flight(
            "owl-10",
            "t1",
            10_000,
            Some(SessionPresence::Ended),
            None,
            &f.copy_dir,
            vec![10001, 10002],
        ),
        make_flight(
            "jay-11",
            "t2",
            10_000,
            Some(SessionPresence::Live),
            None,
            &f.copy_dir,
            vec![],
        ),
        make_flight(
            "fox-12",
            "t3",
            10_000,
            Some(SessionPresence::Ended),
            None,
            &f.copy_dir,
            vec![],
        ),
        make_flight(
            "wren-13",
            "t4",
            10_000,
            Some(SessionPresence::Live),
            None,
            &f.copy_dir,
            vec![],
        ),
        make_flight(
            "lark-14",
            "t5",
            10_000,
            Some(SessionPresence::Live),
            None,
            &f.copy_dir,
            vec![],
        ),
    ];
    let http = RecordingHttp::with_responses(vec![
        (200, status_json(flights)),
        (200, empty_tickets_json()),
    ]);
    let env = env_of(&f.controller_env(&http.url));
    let runner = runner_with_terminals(serde_json::json!([
        {"address": "t2", "state": "live", "status": "working"},
        {"address": "t4", "state": "live", "status": "blocked"}
    ]));

    let out = run_cli(
        &argv(&["airport", "check", "--dry-run"]),
        &env,
        None,
        &runner,
        &FakeClock::new(135_000),
    );
    let reqs = http.finish();

    assert_eq!(out.code, 0);
    assert_eq!(
        out.stdout,
        vec![
            [
                "Tower alpha: 5 flights checked (dry run)",
                "- owl-10 (t1): gone (would end session; would release #10001, #10002; dry run)",
                "- jay-11 (t2): ok",
                "- fox-12 (t3): gone (first sighting; dry run)",
                "- wren-13 (t4): blocked on a dialog",
                "- lark-14 (t5): skipped (server sees session live, terminal not listed)",
            ]
            .join("\n")
        ]
    );
    assert!(
        blocked_marker.exists(),
        "dry-run must not delete blocked marker"
    );
    assert!(
        skipped_marker.exists(),
        "dry-run must not delete skipped marker"
    );
    assert_eq!(reqs.len(), 2, "dry-run must issue zero write requests");
    assert_eq!(
        fs::read_to_string(&aged_marker).unwrap(),
        "100000\nt1|10000|0\n"
    );
    assert_eq!(
        fs::read_to_string(&healthy_marker).unwrap(),
        "100000\nt2|10000|0\n"
    );
    assert!(
        !gone_dir.join("fox-12").exists(),
        "dry-run must not create markers"
    );
}

#[test]
fn hc_ls_failure_fails_closed_with_zero_writes_and_markers_untouched() {
    let f = CheckFixture::new("fail-closed");
    let gone_dir = f.home.join("spaces/sp1/gone");
    fs::create_dir_all(&gone_dir).unwrap();
    let marker = gone_dir.join("owl-10");
    fs::write(&marker, "100000\nt1\n").unwrap();

    let flight = make_flight(
        "owl-10",
        "t1",
        10_000,
        Some(SessionPresence::Ended),
        None,
        &f.copy_dir,
        vec![10001],
    );
    let http = RecordingHttp::with_responses(vec![
        (200, status_json(vec![flight])),
        (200, empty_tickets_json()),
    ]);
    let env = env_of(&f.controller_env(&http.url));
    let runner = ScriptedRunner::new(|prog, args| match (prog, args) {
        ("hc", ["get", "t_ctrl", "--json"]) => ok_out(r#"{"labels":{"herdr.space":"sp1"}}"#),
        ("hc", ["ls", "--all", "--json"]) => err_out("", "herdr-core unreachable"),
        other => panic!("unexpected command: {other:?}"),
    });

    let out = run_cli(
        &argv(&["airport", "check"]),
        &env,
        None,
        &runner,
        &FakeClock::new(140_000),
    );
    let reqs = http.finish();

    assert_eq!(out.code, 1);
    assert!(out.stdout.is_empty());
    assert_eq!(out.stderr, vec!["hc ls failed: herdr-core unreachable"]);
    assert_eq!(fs::read_to_string(&marker).unwrap(), "100000\nt1\n");
    assert_eq!(reqs.len(), 2, "fail-closed must issue zero write requests");
}

#[test]
fn orphaned_own_tower_holder_is_settled_on_second_sighting_while_foreign_tower_is_ignored() {
    let f = CheckFixture::new("orphaned");
    let tickets = claimed_tickets_json(&[
        (10005, "sp1/old-99@t_old"),
        (10006, "sp_other/hawk-1@t_other"),
    ]);

    // First sighting at t=100_000.
    let http1 =
        RecordingHttp::with_responses(vec![(200, status_json(vec![])), (200, tickets.clone())]);
    let env1 = env_of(&f.controller_env(&http1.url));
    let runner1 = runner_with_terminals(serde_json::json!([]));
    let out1 = run_cli(
        &argv(&["airport", "check"]),
        &env1,
        None,
        &runner1,
        &FakeClock::new(100_000),
    );
    let reqs1 = http1.finish();
    assert_eq!(out1.code, 0);
    assert_eq!(
        out1.stdout,
        vec![
            "Tower alpha: no flights to check\n- holder old-99@t_old (holds #10005): gone (first sighting; run again after 30s to settle)"
        ]
    );
    assert!(!out1.stdout[0].contains("hawk-1"));
    assert_eq!(reqs1.len(), 2);

    // Second sighting at t=130_000 releases own-tower holder only.
    let http2 = RecordingHttp::with_responses(vec![
        (200, status_json(vec![])),
        (200, tickets),
        (200, released_tickets_json(&[10005])),
    ]);
    let env2 = env_of(&f.controller_env(&http2.url));
    let runner2 = runner_with_terminals(serde_json::json!([]));
    let out2 = run_cli(
        &argv(&["airport", "check"]),
        &env2,
        None,
        &runner2,
        &FakeClock::new(130_000),
    );
    let reqs2 = http2.finish();
    assert_eq!(out2.code, 0);
    assert_eq!(
        out2.stdout,
        vec!["Tower alpha: no flights to check\n- holder old-99@t_old: released #10005"]
    );
    assert_eq!(
        reqs2
            .iter()
            .map(|(m, p, _)| (m.as_str(), p.as_str()))
            .collect::<Vec<_>>(),
        vec![
            ("GET", "/api/v1/towers/sp1/status"),
            (
                "GET",
                "/api/v1/tickets?place=%2Frepo%2Falpha&state=claimed&state=blocked"
            ),
            ("POST", "/api/v1/tickets/release-all"),
        ]
    );
    assert!(reqs2[2].2.contains("\"holder\":\"sp1/old-99@t_old\""));
}

#[test]
fn check_guards_and_usage_and_older_server_errors() {
    let f = CheckFixture::new("guards");
    let runner = runner_with_terminals(serde_json::json!([]));
    let clock = FakeClock::new(100_000);

    // Flight refused.
    let flight_env = env_of(&[("AIRPORT_FLIGHT", "owl-10")]);
    let out = run_cli(
        &argv(&["airport", "check"]),
        &flight_env,
        None,
        &runner,
        &clock,
    );
    assert_eq!(out.code, 1);
    assert_eq!(out.stderr, vec!["flights do not change the tower"]);

    // Non-controller OMPCODE shell refused.
    let agent_env = env_of(&[("OMPCODE", "1")]);
    let out = run_cli(
        &argv(&["airport", "check"]),
        &agent_env,
        None,
        &runner,
        &clock,
    );
    assert_eq!(out.code, 1);
    assert_eq!(
        out.stderr,
        vec!["check is refused in an agent's shell: use the flight tool"]
    );

    // Unknown flag returns usage error.
    let ctrl_env = env_of(&[("AIRPORT_ROLE", "controller"), ("OMPCODE", "1")]);
    let out = run_cli(
        &argv(&["airport", "check", "--bogus"]),
        &ctrl_env,
        None,
        &runner,
        &clock,
    );
    assert_eq!(out.code, 1);
    assert_eq!(out.stderr, vec![CHECK_USAGE]);

    // Controller bash with OMPCODE=1 is allowed.
    let http = RecordingHttp::with_responses(vec![
        (200, status_json(vec![])),
        (200, empty_tickets_json()),
    ]);
    let mut pairs = f.controller_env(&http.url);
    pairs.push(("OMPCODE", "1"));
    let env = env_of(&pairs);
    let out = run_cli(&argv(&["airport", "check"]), &env, None, &runner, &clock);
    let _ = http.finish();
    assert_eq!(out.code, 0);
    assert_eq!(out.stdout, vec!["Tower alpha: no flights to check"]);

    // Older server 404 (non-not_found) returns SERVER_OLDER_MESSAGE; missing tower returns plain message.
    for (status_code, body, expected) in [
        (404, "", SERVER_OLDER_MESSAGE),
        (405, "", SERVER_OLDER_MESSAGE),
        (
            404,
            r#"{"error":"not_found","message":"tower 'sp1' not found"}"#,
            "this workspace has no tower yet",
        ),
    ] {
        let http = RecordingHttp::with_responses(vec![(status_code, body.into())]);
        let env = env_of(&f.controller_env(&http.url));
        let out = run_cli(&argv(&["airport", "check"]), &env, None, &runner, &clock);
        let _ = http.finish();
        assert_eq!(out.code, 1);
        assert_eq!(out.stderr, vec![expected]);
    }
}

#[test]
fn live_terminal_without_agent_past_starting_window_is_reported_not_killed() {
    let f = CheckFixture::new("no-agent");
    let gone_dir = f.home.join("spaces/sp1/gone");
    fs::create_dir_all(&gone_dir).unwrap();
    let marker = gone_dir.join("owl-10");
    fs::write(&marker, "100000\nt1\n").unwrap();

    let flight = make_flight(
        "owl-10",
        "t1",
        10_000,
        Some(SessionPresence::Ended),
        None,
        &f.copy_dir,
        vec![],
    );
    let http = RecordingHttp::with_responses(vec![
        (200, status_json(vec![flight])),
        (200, empty_tickets_json()),
    ]);
    let env = env_of(&f.controller_env(&http.url));
    let runner = ScriptedRunner::new(|prog, args| match (prog, args) {
        ("hc", ["get", "t_ctrl", "--json"]) => ok_out(r#"{"labels":{"herdr.space":"sp1"}}"#),
        ("hc", ["ls", "--all", "--json"]) => {
            ok_out(r#"{"error":false,"terminals":[{"address":"t1","state":"live","status":null}]}"#)
        }
        other => panic!("must not kill or inspect lingering terminal: {other:?}"),
    });
    let out = run_cli(
        &argv(&["airport", "check"]),
        &env,
        None,
        &runner,
        &FakeClock::new(140_000),
    );
    let reqs = http.finish();
    assert_eq!(out.code, 0);
    assert_eq!(
        out.stdout,
        vec!["Tower alpha: 1 flight checked\n- owl-10 (t1): no agent running"]
    );
    assert_eq!(reqs.len(), 2, "must not settle or delete flight");
    assert!(!marker.exists());
}

#[test]
fn state_order_table_enforces_settlement_invariants_across_blip_recovery_and_dry_run() {
    struct OrderStep<'a>(
        &'a str,
        &'a [&'a str],
        i64,
        SessionPresence,
        bool,
        usize,
        bool,
        &'a str,
    );
    let f = CheckFixture::new("orders");
    let marker = f.home.join("spaces/sp1/gone/owl-10");
    let steps = [
        OrderStep(
            "initial blip",
            &["airport", "check"],
            100_000,
            SessionPresence::OutOfContact,
            false,
            2,
            true,
            "first sighting",
        ),
        OrderStep(
            "healthy clears marker",
            &["airport", "check"],
            110_000,
            SessionPresence::Live,
            true,
            2,
            false,
            ": ok",
        ),
        OrderStep(
            "second blip restarts confirmation",
            &["airport", "check"],
            200_000,
            SessionPresence::OutOfContact,
            false,
            2,
            true,
            "first sighting",
        ),
        OrderStep(
            "dry-run leaves marker and skips writes",
            &["airport", "check", "--dry-run"],
            235_000,
            SessionPresence::OutOfContact,
            false,
            2,
            true,
            "would end session",
        ),
        OrderStep(
            "live second sighting settles",
            &["airport", "check"],
            235_000,
            SessionPresence::OutOfContact,
            false,
            4,
            false,
            "gone (session ended; start it again or close it)",
        ),
    ];
    for OrderStep(label, cmd, now, presence, live_term, exp_reqs, exp_marker, needle) in &steps {
        let fl = make_flight(
            "owl-10",
            "t1",
            10_000,
            Some(*presence),
            None,
            &f.copy_dir,
            vec![],
        );
        let mut resps = vec![(200, status_json(vec![fl])), (200, empty_tickets_json())];
        if *exp_reqs == 4 {
            resps.push((200, "{}".into()));
            resps.push((200, r#"{"tickets":[]}"#.into()));
        }
        let http = RecordingHttp::with_responses(resps);
        let terms = if *live_term {
            serde_json::json!([{"address":"t1","state":"live","status":"working"}])
        } else {
            serde_json::json!([])
        };
        let runner = runner_with_terminals(terms);
        let out = run_cli(
            &argv(cmd),
            &env_of(&f.controller_env(&http.url)),
            None,
            &runner,
            &FakeClock::new(*now),
        );
        assert_eq!(out.code, 0, "step={label}");
        assert!(
            out.stdout[0].contains(needle),
            "step={label} stdout={:?}",
            out.stdout
        );
        assert_eq!(http.finish().len(), *exp_reqs, "step={label}");
        assert_eq!(marker.exists(), *exp_marker, "step={label}");
    }
}

#[test]
fn stale_marker_before_launch_or_presence_change_does_not_settle_on_first_sighting_and_orphan_dry_run_and_spares_work()
 {
    let f = CheckFixture::new("stale-and-orphan-dry");
    let gone_dir = f.home.join("spaces/sp1/gone");
    let holders_dir = f.home.join("spaces/sp1/gone-holders");
    fs::create_dir_all(&gone_dir).unwrap();
    fs::create_dir_all(&holders_dir).unwrap();

    // Stale marker from an earlier outage (different presence_changed_at) must start a fresh first sighting.
    let marker = gone_dir.join("owl-10");
    fs::write(&marker, "100000\nt1|120000|110000\n").unwrap();
    let mut fl = make_flight(
        "owl-10",
        "t1",
        120_000,
        Some(SessionPresence::OutOfContact),
        None,
        &f.copy_dir,
        vec![],
    );
    fl.presence_changed_at = Some(125_000);
    let fl_live = make_flight(
        "jay-11",
        "t2",
        10_000,
        Some(SessionPresence::Live),
        None,
        &f.copy_dir,
        vec![10002],
    );
    let aged_holder = holders_dir.join("sp1_old-99_t_old");
    fs::write(&aged_holder, "100000\nsp1/old-99@t_old\n").unwrap();
    let live_holder = holders_dir.join("sp1_live-88_t_live");
    fs::write(&live_holder, "100000\nsp1/live-88@t_live\n").unwrap();
    let tickets = claimed_tickets_json(&[
        (10002, "sp1/jay-11@t2"),
        (10005, "sp1/old-99@t_old"),
        (10006, "sp1/live-88@t_live"),
    ]);
    let runner = runner_with_terminals(
        serde_json::json!([{"address":"t_live","state":"live","status":"working"}]),
    );

    // Dry run: aged orphan holder reports would release without writes; live holder marker kept; active flight session excluded from orphan path.
    let http_dry = RecordingHttp::with_responses(vec![
        (200, status_json(vec![fl.clone(), fl_live.clone()])),
        (200, tickets.clone()),
    ]);
    let out_dry = run_cli(
        &argv(&["airport", "check", "--dry-run"]),
        &env_of(&f.controller_env(&http_dry.url)),
        None,
        &runner,
        &FakeClock::new(200_000),
    );
    assert_eq!(out_dry.code, 0);
    assert_eq!(http_dry.finish().len(), 2);
    assert!(out_dry.stdout[0].contains("- owl-10 (t1): gone (first sighting; dry run)"));
    assert!(out_dry.stdout[0].contains("- holder old-99@t_old: would release #10005 (dry run)"));
    assert!(!out_dry.stdout[0].contains("jay-11@t2"));
    assert!(!out_dry.stdout[0].contains("live-88@t_live"));
    assert!(live_holder.exists());

    // Real run: owl-10 still only writes fresh first-sighting marker (zero settle), live-88 marker cleared, old-99 released.
    let http_real = RecordingHttp::with_responses(vec![
        (200, status_json(vec![fl, fl_live])),
        (200, tickets),
        (200, released_tickets_json(&[10005])),
    ]);
    let out_real = run_cli(
        &argv(&["airport", "check"]),
        &env_of(&f.controller_env(&http_real.url)),
        None,
        &runner,
        &FakeClock::new(200_000),
    );
    assert_eq!(out_real.code, 0);
    assert_eq!(http_real.finish().len(), 3);
    assert!(
        out_real.stdout[0]
            .contains("- owl-10 (t1): gone (first sighting; run again after 30s to settle)")
    );
    assert_eq!(
        fs::read_to_string(&marker).unwrap(),
        "200000\nt1|120000|125000\n"
    );
    assert!(!live_holder.exists());
    assert!(!aged_holder.exists());

    // Launch-part guard: marker with same terminal and presence_changed_at but earlier launch
    // timestamp must start a fresh first sighting with zero write requests.
    fs::write(&marker, "100000\nt1|100000|125000\n").unwrap();
    let mut fl_relaunch = make_flight(
        "owl-10",
        "t1",
        120_000,
        Some(SessionPresence::OutOfContact),
        None,
        &f.copy_dir,
        vec![10009],
    );
    fl_relaunch.presence_changed_at = Some(125_000);
    let http_launch = RecordingHttp::with_responses(vec![
        (200, status_json(vec![fl_relaunch])),
        (200, empty_tickets_json()),
    ]);
    let out_launch = run_cli(
        &argv(&["airport", "check"]),
        &env_of(&f.controller_env(&http_launch.url)),
        None,
        &runner,
        &FakeClock::new(200_000),
    );
    assert_eq!(out_launch.code, 0);
    assert_eq!(
        http_launch.finish().len(),
        2,
        "earlier-launch marker must issue zero write requests"
    );
    assert!(
        out_launch.stdout[0]
            .contains("- owl-10 (t1): gone (first sighting; run again after 30s to settle)")
    );
}
