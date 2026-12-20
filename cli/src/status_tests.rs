use super::*;
use crate::herdr::hc_json_with_timeout;
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::ticket_format::terminal_of_session;
use airport_protocol::{PlaceRef, WorkingCopyRecord};
use std::sync::Mutex;
use std::time::Duration;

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
    let mut empty = status_view(vec![], vec![empty_queue("alpha")]);
    empty.place = Some(PlaceSettings {
        folder: "/p/alpha".into(),
        worktree_folder: None,
        extra_paths: vec![],
        setup_command: None,
        updated_at: 0,
    });
    assert_eq!(
        status_text(&empty),
        "Tower alpha: no flights, airport none (no version file)\n\nQueue of alpha\nready: none\nnew: none\ndone: none"
    );

    let mut one_flight = sample_flight("c", "Single", "t3");
    one_flight.effort = Some(FlightEffort::Med);
    let single = status_view(
        vec![flight_view(one_flight, StatusSession::Starting)],
        vec![QueueView {
            label: "alpha".into(),
            ready: vec![],
            fresh: vec![],
            done: vec![DoneTicket {
                id: 9,
                flight: String::new(),
            }],
        }],
    );
    assert_eq!(
        status_text(&single),
        "Tower alpha: 1 flight, airport none (no version file)\n- c [starting] Single\n  repo alpha, effort med (default role), terminal t3\n  working copy /wt/c, branch wt/c\n\nQueue of alpha\nready: none\nnew: none\ndone: #9 ()"
    );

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

    let mut b = sample_flight("b", "Search", "t2");
    b.effort = Some(FlightEffort::Lo);
    b.copy.branch.clear();
    let mut fv_b = flight_view(b, StatusSession::Ended);
    fv_b.worktree = Some("/wt/b".into());
    fv_b.condition = Some(StatusCondition::Ended);

    let full = StatusView {
        label: "alpha".into(),
        version: "0.2.0 (0123456)".into(),
        server: Some("abcdef0".into()),
        place: Some(PlaceSettings {
            folder: "/p/alpha".into(),
            worktree_folder: Some("/wt".into()),
            extra_paths: vec!["x".into(), "y".into()],
            setup_command: Some("make init".into()),
            updated_at: 0,
        }),
        flights: vec![fv_a, fv_b],
        queues: vec![QueueView {
            label: "alpha".into(),
            ready: vec![3, 7],
            fresh: vec![4],
            done: vec![DoneTicket {
                id: 5,
                flight: "a".into(),
            }],
        }],
        unreadable: true,
    };

    assert_eq!(
        status_text(&full),
        [
            "Tower alpha: 2 flights, airport 0.2.0 (0123456), server abcdef0",
            "Place settings from /p/alpha: worktree folder /wt, extra paths x, y, setup command set",
            PLAN_MARK,
            "- a [live] Checkout flow",
            "  repo alpha, effort hi (slow role, else thinking high), terminal t1 (working), worktree /wt/other, omp session omp-1",
            "  session file /s/sub/2026-12-20T01-02-03-000Z_omp-1.jsonl",
            "  working copy /wt/a (partial), branch wt/a, subfolder sub",
            "  condition: held",
            "  plan 1 (held): build \u{fffd}[31m",
            "  holds: #1 claimed, #2 blocked",
            "  assigned, not claimed yet: #3",
            "- b [ended] Search",
            "  repo alpha, effort lo (smol role, else thinking low), terminal t2",
            "  working copy /wt/b",
            "  condition: ended",
            "",
            "Queue of alpha",
            "ready: #3, #7",
            "new: #4",
            "done: #5 (a)",
            "",
            "The terminals could not be read: flights are shown as unknown.",
        ]
        .join("\n")
    );
}

#[test]
fn appends_closing_errors_only_when_non_empty() {
    assert_eq!(append_closing_errors("base".into(), &[]), "base");
    assert_eq!(
        append_closing_errors("base".into(), &["closing earlier flights: oops".into()]),
        "base\nclosing earlier flights: oops"
    );
}

#[test]
fn serializes_status_json_omitting_absent_optionals_and_keeping_null_activity() {
    let payload = StatusJson {
        space: "sp1".into(),
        label: "alpha".into(),
        repos: vec![StatusRepoJson {
            key: "/p/alpha".into(),
            label: "alpha".into(),
        }],
        flights: vec![
            StatusFlightJson {
                id: "a".into(),
                title: "One".into(),
                repo: "/p/alpha".into(),
                terminal: "t1".into(),
                session: StatusSession::Live,
                activity: None,
                worktree: None,
                omp: None,
                condition: None,
                plan_holds: None,
            },
            StatusFlightJson {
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
            },
        ],
        text: None,
    };
    let val = serde_json::to_value(&payload).unwrap();
    assert!(val.get("text").is_none());
    let f0 = val["flights"][0].as_object().unwrap();
    assert_eq!(f0.get("activity"), Some(&serde_json::Value::Null));
    for omitted in ["worktree", "omp", "condition", "planHolds"] {
        assert!(!f0.contains_key(omitted), "unexpected key {omitted}");
    }
    let f1 = val["flights"][1].as_object().unwrap();
    assert_eq!(f1["planHolds"], 3);
    assert_eq!(f1["condition"], "held");
}

#[test]
fn hc_json_with_timeout_forwards_timeout_to_runner() {
    struct CapturingRunner(Mutex<Option<Duration>>);
    impl CommandRunner for CapturingRunner {
        fn run(&self, _program: &str, _args: &[&str], options: RunOptions<'_>) -> CommandOutput {
            *self.0.lock().unwrap() = options.timeout;
            CommandOutput {
                code: 0,
                stdout: r#"{"status_ms":1234}"#.into(),
                stderr: String::new(),
            }
        }
    }
    let runner = CapturingRunner(Mutex::new(None));
    let val: serde_json::Value = hc_json_with_timeout(
        &runner,
        &["get", "t1", "--json"],
        Duration::from_millis(PROBE_MS),
    )
    .unwrap();
    assert_eq!(val["status_ms"], 1234);
    assert_eq!(
        *runner.0.lock().unwrap(),
        Some(Duration::from_millis(PROBE_MS))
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
