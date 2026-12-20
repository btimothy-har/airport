use super::*;
use crate::ticket_format::terminal_of_session;
use airport_protocol::{PlaceRef, WorkingCopyRecord};

fn sample_flight(id: &str, title: &str, terminal: &str) -> FlightRecord {
    FlightRecord {
        id: id.into(),
        title: title.into(),
        charter: "scope".into(),
        repo: PlaceRef {
            key: "/p/alpha".into(),
            label: "alpha".into(),
            main: "/p/alpha".into(),
            folder: None,
        },
        effort: None,
        terminal: terminal.into(),
        launched: 1_000,
        copy: WorkingCopyRecord {
            kind: WorkingCopyKind::Full,
            path: format!("/wt/{id}"),
            branch: format!("wt/{id}"),
            base: "refs/heads/main".into(),
            subfolder: None,
            custom: None,
        },
    }
}

fn flight_view(flight: FlightRecord, session: StatusSession) -> FlightView {
    FlightView {
        flight,
        session,
        activity: None,
        worktree: None,
        omp: None,
        session_file: None,
        condition: None,
        plan: None,
        plan_holds: None,
        holds: vec![],
        given: vec![],
    }
}

fn status_view(flights: Vec<FlightView>, queues: Vec<QueueView>) -> StatusView {
    StatusView {
        label: "alpha".into(),
        version: "none (no version file)".into(),
        server: None,
        place: None,
        flights,
        queues,
        unreadable: false,
    }
}

fn empty_queue(label: &str) -> QueueView {
    QueueView {
        label: label.into(),
        ready: vec![],
        fresh: vec![],
        done: vec![],
    }
}

#[test]
fn parses_status_flags_ignoring_other_arguments() {
    let cases = [
        (
            &[][..],
            StatusArgs {
                json: false,
                with_text: false,
            },
        ),
        (
            &["--json"],
            StatusArgs {
                json: true,
                with_text: false,
            },
        ),
        (
            &["--with-text"],
            StatusArgs {
                json: false,
                with_text: true,
            },
        ),
        (
            &["--json", "--with-text", "extra"],
            StatusArgs {
                json: true,
                with_text: true,
            },
        ),
    ];
    for (args, expected) in cases {
        let owned: Vec<String> = args.iter().map(|s| (*s).into()).collect();
        assert_eq!(parse_status_args(&owned), expected);
    }
}

#[test]
fn extracts_terminal_after_last_at_sign() {
    assert_eq!(terminal_of_session("sp1/owl-1@t9"), Some("t9"));
    assert_eq!(terminal_of_session("sp1/a@b@t9"), Some("t9"));
    assert_eq!(terminal_of_session("controller:sp1"), None);
}

#[test]
fn renders_empty_single_and_full_status_text_with_place_plan_and_unreadable_footer() {
    let mut a = sample_flight("a", "Checkout flow", "t1");
    a.effort = Some(FlightEffort::Hi);
    a.copy.kind = WorkingCopyKind::Partial;
    a.copy.subfolder = Some("sub".into());
    let mut fv_a = flight_view(a, StatusSession::Live);
    fv_a.activity = Some("working".into());
    fv_a.worktree = Some("/wt/other".into());
    fv_a.omp = Some("omp-1".into());
    fv_a.session_file = Some("/s/sub/2026-12-20T01-02-03-000Z_omp-1.jsonl".into());
    fv_a.condition = Some(StatusCondition::Held);
    fv_a.plan = Some("plan 1 (held): build\t\x1b[31m".into());
    fv_a.plan_holds = Some(2);
    fv_a.holds = vec![
        FlightHold {
            id: 1,
            state: "claimed",
        },
        FlightHold {
            id: 2,
            state: "blocked",
        },
    ];
    fv_a.given = vec![3];

    let full = StatusView {
        label: "alpha".into(),
        version: "0.2.0 (0123456)".into(),
        server: None,
        place: None,
        flights: vec![fv_a],
        queues: vec![],
        unreadable: true,
    };

    let rendered = status_text(&full);
    assert!(!rendered.contains('\x1b'));
    assert!(rendered.contains("plan 1 (held): build \u{fffd}[31m"));
    assert!(
        rendered.find(PLAN_MARK).unwrap() < rendered.find("plan 1 (held):").unwrap(),
        "PLAN_MARK must precede plan line: {rendered:?}"
    );
    assert!(rendered.contains("The terminals could not be read: flights are shown as unknown."));
}

#[test]
fn appends_closing_errors_when_non_empty() {
    let rendered = append_closing_errors("base".into(), &["closing earlier flights: oops".into()]);
    assert!(rendered.contains("closing earlier flights: oops"));
}

#[test]
fn serializes_status_json_omitting_text_when_unset_and_including_plan_holds() {
    let payload = StatusJson {
        space: "sp1".into(),
        label: "alpha".into(),
        repos: vec![StatusRepoJson {
            key: "/p/alpha".into(),
            label: "alpha".into(),
        }],
        flights: vec![StatusFlightJson {
            id: "b".into(),
            title: "Two".into(),
            repo: "/p/alpha".into(),
            terminal: "t2".into(),
            session: StatusSession::Live,
            activity: Some("working".into()),
            worktree: Some("/wt/b".into()),
            omp: Some("omp-2".into()),
            condition: Some(StatusCondition::Held),
            plan_holds: Some(3),
        }],
        text: None,
    };
    let val = serde_json::to_value(&payload).unwrap();
    assert!(val.get("text").is_none());
    let f0 = val["flights"][0].as_object().unwrap();
    assert_eq!(f0["planHolds"], 3);
    assert_eq!(f0["condition"], "held");
}

#[test]
fn idle_long_passes_probe_timeout_to_runner() {
    use crate::run::{CommandOutput, CommandRunner, RunOptions};
    use std::sync::Mutex;
    use std::time::Duration;

    struct CaptureTimeout(Mutex<Option<Option<Duration>>>);
    impl CommandRunner for CaptureTimeout {
        fn run(&self, _program: &str, _args: &[&str], options: RunOptions<'_>) -> CommandOutput {
            *self.0.lock().unwrap() = Some(options.timeout);
            CommandOutput {
                code: 0,
                stdout: r#"{"status_ms":1000}"#.into(),
                stderr: String::new(),
            }
        }
    }

    let runner = CaptureTimeout(Mutex::new(None));
    let client = HttpClient::new(
        crate::http::BaseUrl::Static("http://127.0.0.1:1".into()),
        None,
    );
    let mut cache = Some(std::collections::HashSet::from(["sp1/a@t1".to_string()]));
    let idle = idle_long(
        &runner,
        &client,
        "/p",
        "t1",
        "sp1/a@t1",
        &mut cache,
        1000 + IDLE_MS,
    )
    .unwrap();
    assert!(idle);
    assert_eq!(
        *runner.0.lock().unwrap(),
        Some(Some(Duration::from_millis(PROBE_MS)))
    );
}

#[test]
fn place_resolve_and_plan_lookup_distinguish_error_codes() {
    use crate::SystemClock;
    use crate::http::{BaseUrl, RawResponse, RetryPolicy, Transport, TransportError};

    struct StaticTransport(u16, &'static str);
    impl Transport for StaticTransport {
        fn send(
            &self,
            _: &str,
            _: &str,
            _: Option<&str>,
            _: Option<&str>,
        ) -> Result<RawResponse, TransportError> {
            Ok(RawResponse {
                status: self.0,
                reason: String::new(),
                body: self.1.into(),
            })
        }
    }
    let mk = |status, body| {
        HttpClient::with_parts(
            StaticTransport(status, body),
            SystemClock,
            BaseUrl::Static("http://127.0.0.1:1".into()),
            None,
            RetryPolicy::default(),
        )
    };
    for (status, body, is_ok) in [
        (404, r#"{"error":"http_error","message":"no route"}"#, true),
        (
            405,
            r#"{"error":"method_not_allowed","message":"old"}"#,
            true,
        ),
        (404, r#"{"error":"not_found","message":"missing"}"#, false),
        (500, r#"{"error":"internal","message":"boom"}"#, false),
    ] {
        let res = resolve_place(&mk(status, body), "/p", OlderServer::Ignore);
        assert_eq!(res.is_ok(), is_ok);
        if is_ok {
            assert_eq!(res.unwrap(), None);
        }
    }
    for (status, body, is_ok) in [
        (404, r#"{"error":"not_found","message":"missing"}"#, true),
        (400, r#"{"error":"unreadable","message":"bad doc"}"#, true),
        (404, r#"{"error":"http_error","message":"old"}"#, false),
        (500, r#"{"error":"internal","message":"boom"}"#, false),
    ] {
        let res = plan_of(&mk(status, body), Some("omp-1"));
        assert_eq!(res.is_ok(), is_ok);
        if is_ok {
            assert!(res.unwrap().is_none());
        }
    }
}

#[test]
fn classifies_live_conditions_in_precedence_order_and_enforces_idle_boundary() {
    let t0 = 1_000_000;
    assert!(!is_idle_elapsed(Some((t0 - 599_999) as f64), t0));
    assert!(is_idle_elapsed(Some((t0 - 600_000) as f64), t0));
    assert!(!is_idle_elapsed(None, t0));

    let (no, yes) = (|| Ok(false), || Ok(true));
    let cases = [
        (
            false,
            false,
            t0 + 119_999,
            Some("working"),
            None,
            false,
            (None, None),
        ),
        (
            false,
            false,
            t0 + 120_000,
            Some("blocked"),
            None,
            false,
            (Some(StatusCondition::Unregistered), None),
        ),
        (
            false,
            true,
            t0,
            Some("error"),
            Some(2),
            true,
            (Some(StatusCondition::Error), None),
        ),
        (
            false,
            true,
            t0,
            Some("idle"),
            Some(2),
            true,
            (Some(StatusCondition::Held), Some(2)),
        ),
        (
            true,
            false,
            t0 + 120_000,
            Some("error"),
            Some(2),
            true,
            (Some(StatusCondition::Unplaced), None),
        ),
    ];
    for (unplaced, reg, now, act, held, idle, expected) in cases {
        let got = classify_live_condition(
            unplaced,
            no,
            reg,
            t0,
            now,
            act,
            held,
            if idle { yes } else { no },
        )
        .unwrap();
        assert_eq!(got, expected);
    }
}

#[test]
fn status_text_scrubs_session_worktree_and_activity() {
    let flight = sample_flight("owl-1", "task", "t1");
    let missing_worktree = "/no/such/worktree/\x1b[31m\u{202e}dir";
    let raw_activity = "working\x1b[31m\u{202e}now";
    let mut fv = flight_view(flight, StatusSession::Live);
    fv.worktree = Some(missing_worktree.into());
    fv.activity = Some(raw_activity.into());
    let view = status_view(vec![fv], vec![empty_queue("alpha")]);

    let rendered = status_text(&view);
    assert!(
        !rendered.contains('\x1b'),
        "escape sequence leaked into status text: {rendered:?}"
    );
    assert!(
        !rendered.contains('\u{202e}'),
        "direction mark leaked into status text: {rendered:?}"
    );
    assert!(
        rendered.contains("(working\u{fffd}[31m\u{fffd}now)"),
        "scrubbed activity missing: {rendered:?}"
    );
    assert!(
        rendered.contains(", worktree /no/such/worktree/\u{fffd}[31m\u{fffd}dir"),
        "scrubbed worktree missing: {rendered:?}"
    );
}

#[test]
fn run_status_skips_close_earlier_flights_when_session_token_is_set() {
    use crate::http::{SERVER_URL_ENV, TOKEN_FILE_ENV};
    use crate::run::CommandOutput;
    use crate::test_env::env_of;
    use crate::test_support::{FakeClock, RecordingHttp, ScriptedRunner};
    use std::fs;

    let dir = std::env::temp_dir().join(format!("airport-status-skip-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).unwrap();
    let tok = dir.join("ctrl.token");
    fs::write(&tok, "ctrl-secret").unwrap();
    let rec = RecordingHttp::with_responses(vec![
        (
            200,
            r#"{"id":"sp1","place_key":"/work/alpha","place_path":"/work/alpha","repo_label":"alpha","reports_enabled":false,"created_at":1}"#
                .into(),
        ),
        (200, r#"{"flights":[]}"#.into()),
        (
            200,
            r#"{"tickets":[{"ticket":{"id":99999,"place_key":"/work/alpha","place_label":"alpha","title":"earlier","body":"b","state":"claimed","rank":1,"filed_by":"controller","holder":"othertower/owl-1@t-dead","assigned_to":null,"claimed_at":1,"branch":null,"pull":null,"closed_as":null,"parent":null,"created_at":1,"updated_at":1},"labels":[],"open_waits_for":[]}]}"#
                .into(),
        ),
    ]);
    let runner = ScriptedRunner::new(|prog, args| match (prog, args) {
        ("hc", ["get", "t1", "--json"]) => CommandOutput {
            code: 0,
            stdout: r#"{"labels":{"herdr.space":"sp1"}}"#.into(),
            stderr: String::new(),
        },
        ("hc", ["ls", "--all", "--json"]) => CommandOutput {
            code: 0,
            stdout: r#"{"terminals":[]}"#.into(),
            stderr: String::new(),
        },
        other => panic!("unexpected command {other:?}"),
    });
    let env = env_of(&[
        (SERVER_URL_ENV, &rec.url),
        (TOKEN_FILE_ENV, tok.to_str().unwrap()),
        ("HC_TERMINAL_ID", "t1"),
        ("AIRPORT_SPACE", "sp1"),
        ("AIRPORT_HOME", dir.to_str().unwrap()),
    ]);
    let clock = FakeClock::new(10_000);
    let out = run_status(&["--json".into()], &env, None, &runner, &clock, None).unwrap();
    assert!(out.contains(r#""space":"sp1""#));
    let seen: Vec<(String, String)> = rec.finish().into_iter().map(|(m, p, _)| (m, p)).collect();
    assert_eq!(
        seen,
        vec![
            ("GET".into(), "/api/v1/towers/sp1".into()),
            ("GET".into(), "/api/v1/towers/sp1/flights".into()),
            (
                "GET".into(),
                "/api/v1/tickets?place=%2Fwork%2Falpha&state=claimed&state=blocked".into()
            ),
        ]
    );
    let _ = fs::remove_dir_all(&dir);
}
