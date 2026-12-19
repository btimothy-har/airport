use super::*;
use crate::herdr::hc_json_with_timeout;
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::test_env::env_of;
use crate::ticket_format::terminal_of_session;
use airport_protocol::{PlaceRef, WorkingCopyRecord};
use std::sync::Mutex;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn temp_dir(tag: &str) -> PathBuf {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "airport-cli-status-{tag}-{}-{nanos}",
        std::process::id()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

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
    assert!(close_earlier_flights_seam().is_empty());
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
fn resolves_omp_sessions_folder_and_finds_matching_session_files() {
    let dir = temp_dir("sessions");
    let (home, xdg, pi) = (dir.join("home"), dir.join("xdg"), dir.join("pi"));
    fs::create_dir_all(&home).unwrap();
    fs::create_dir_all(&xdg).unwrap();

    let env_xdg = env_of(&[("XDG_DATA_HOME", xdg.to_str().unwrap())]);
    assert_eq!(
        omp_sessions_folder(&env_xdg, &home),
        home.join(".omp/agent/sessions")
    );
    fs::create_dir_all(xdg.join("omp")).unwrap();
    assert_eq!(
        omp_sessions_folder(&env_xdg, &home),
        xdg.join("omp/sessions")
    );
    let env_pi = env_of(&[
        ("PI_CODING_AGENT_DIR", pi.to_str().unwrap()),
        ("XDG_DATA_HOME", xdg.to_str().unwrap()),
    ]);
    assert_eq!(omp_sessions_folder(&env_pi, &home), pi.join("sessions"));

    let root = dir.join("root");
    let (good, bad) = (root.join("proj-a"), root.join("bad\x07dir"));
    fs::create_dir_all(&good).unwrap();
    fs::create_dir_all(&bad).unwrap();
    let expected_file = good.join("2026-12-20T07-30-00-000Z_omp-1.jsonl");
    fs::write(&expected_file, "{}\n").unwrap();
    fs::write(good.join("not-a-timestamp_omp-2.jsonl"), "{}\n").unwrap();
    fs::write(bad.join("2026-12-20T07-30-00-000Z_omp-3.jsonl"), "{}\n").unwrap();

    let found = session_files(&root, &["omp-1".into(), "omp-2".into(), "omp-3".into()]);
    assert_eq!(
        found.get("omp-1").map(String::as_str),
        Some(expected_file.to_str().unwrap())
    );
    assert!(!found.contains_key("omp-2"));
    assert!(!found.contains_key("omp-3"));
    assert!(session_files(&root, &[]).is_empty());
    assert!(session_files(&dir.join("missing"), &["omp-1".into()]).is_empty());

    let _ = fs::remove_dir_all(&dir);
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
