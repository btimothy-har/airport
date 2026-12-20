use crate::SystemClock;
use crate::cli::run_cli;
use crate::guards::{refuse_change_in_agent_shell, refuse_outside_session};
use crate::messages::{format_assign_response, parse_assign_args};
use crate::run::{CommandOutput, CommandRunner, RunOptions};
use crate::test_env::env_of;
use airport_protocol::{AssignTicketResponse, CloseReason, Ticket, TicketState, WaitOutcome};

struct ForbidRunner;

impl CommandRunner for ForbidRunner {
    fn run(&self, program: &str, args: &[&str], _options: RunOptions<'_>) -> CommandOutput {
        panic!("guard refusal must not run external commands: {program} {args:?}");
    }
}

fn argv(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
}

fn sample_ticket(state: TicketState, holder: Option<&str>) -> Ticket {
    Ticket {
        id: 99999,
        place_key: "/repo/alpha".to_string(),
        place_label: "alpha".to_string(),
        title: "sample task".to_string(),
        body: "details".to_string(),
        state,
        rank: Some(1),
        filed_by: "controller".to_string(),
        holder: holder.map(str::to_string),
        assigned_to: None,
        claimed_at: None,
        branch: None,
        pull: None,
        closed_as: (state == TicketState::Closed).then_some(CloseReason::Completed),
        parent: None,
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_000_000,
    }
}

#[test]
fn format_assign_response_reports_unrecorded_claimed_and_closed_races() {
    let cases = [
        (
            "claimed holder delivered",
            AssignTicketResponse {
                recorded: false,
                sent_back: false,
                ticket: sample_ticket(TicketState::Claimed, Some("sp1/owl-2@t2")),
                delivery_id: Some(10),
                delivery_outcome: Some(WaitOutcome::IdleStarted),
            },
            "told owl-1 of #99999, but sp1/owl-2@t2 holds it now: nothing was recorded; tell owl-1's pilot with `flight send` that #99999 is not its ticket",
        ),
        (
            "claimed holder not delivered",
            AssignTicketResponse {
                recorded: false,
                sent_back: false,
                ticket: sample_ticket(TicketState::Claimed, Some("sp1/owl-2@t2")),
                delivery_id: None,
                delivery_outcome: None,
            },
            "#99999 was not assigned to owl-1 and nothing was sent: sp1/owl-2@t2 holds it now",
        ),
        (
            "closed ticket delivered",
            AssignTicketResponse {
                recorded: false,
                sent_back: false,
                ticket: sample_ticket(TicketState::Closed, None),
                delivery_id: Some(11),
                delivery_outcome: Some(WaitOutcome::QueuedAside),
            },
            "told owl-1 of #99999, but it was closed meanwhile: nothing was recorded; tell owl-1's pilot with `flight send` that #99999 is not its ticket",
        ),
        (
            "closed ticket not delivered",
            AssignTicketResponse {
                recorded: false,
                sent_back: false,
                ticket: sample_ticket(TicketState::Closed, None),
                delivery_id: None,
                delivery_outcome: None,
            },
            "#99999 was not assigned to owl-1 and nothing was sent: it was closed meanwhile",
        ),
        (
            "wait outcome failure wins over unrecorded",
            AssignTicketResponse {
                recorded: false,
                sent_back: false,
                ticket: sample_ticket(TicketState::Claimed, Some("sp1/owl-2@t2")),
                delivery_id: Some(12),
                delivery_outcome: Some(WaitOutcome::Withdrawn),
            },
            "flight owl-1 did not take the message within 5 s: it was withdrawn and will not arrive; try again shortly, or bring it to the user",
        ),
    ];

    for (label, res, expected) in cases {
        let err = format_assign_response(&res, "owl-1", 99999, "").unwrap_err();
        assert_eq!(err.message, expected, "case={label}");
    }

    let ok = format_assign_response(
        &AssignTicketResponse {
            recorded: true,
            sent_back: false,
            ticket: sample_ticket(TicketState::Ready, None),
            delivery_id: Some(13),
            delivery_outcome: Some(WaitOutcome::IdleStarted),
        },
        "owl-1",
        99999,
        "; rival note",
    )
    .unwrap();
    assert_eq!(ok, "assigned #99999 to owl-1; rival note");

    let back = format_assign_response(
        &AssignTicketResponse {
            recorded: true,
            sent_back: true,
            ticket: sample_ticket(TicketState::Ready, None),
            delivery_id: Some(14),
            delivery_outcome: Some(WaitOutcome::IdleStarted),
        },
        "owl-1",
        99999,
        "",
    )
    .unwrap();
    assert_eq!(back, "sent #99999 back to owl-1");
}

#[test]
fn flight_guard_refuses_blank_flight_and_bare_forms_before_args_or_runner() {
    let runner = ForbidRunner;
    let clock = SystemClock;
    let flight_values = ["owl-1", " ", "   ", "\t", "\n", " \t\n"];
    let tower_changing_argvs: &[&[&str]] = &[
        &["airport", "start"],
        &["airport", "start", "owl-1"],
        &["airport", "close"],
        &["airport", "close", "owl-1"],
        &["airport", "assign"],
        &["airport", "assign", "owl-1"],
        &["airport", "assign", "owl-1", "x"],
        &["airport", "assign", "owl-1", "0"],
        &["airport", "assign", "owl-1", "99999"],
        &["airport", "flightplan"],
        &["airport", "flightplan", "show", "owl-1"],
    ];

    for flight in flight_values {
        let env = env_of(&[("AIRPORT_FLIGHT", flight), ("AIRPORT_SPACE", "sp1")]);
        for args in tower_changing_argvs {
            let out = run_cli(&argv(args), &env, None, &runner, &clock);
            assert_eq!(out.code, 1, "flight={flight:?} args={args:?}");
            assert!(out.stdout.is_empty(), "flight={flight:?} args={args:?}");
            assert_eq!(
                out.stderr,
                vec!["flights do not change the tower"],
                "flight={flight:?} args={args:?}"
            );
        }
        for args in [
            &["airport", "sessions"][..],
            &["airport", "sessions", "owl-1"][..],
        ] {
            let out = run_cli(&argv(args), &env, None, &runner, &clock);
            assert_eq!(out.code, 1, "flight={flight:?} args={args:?}");
            assert!(out.stdout.is_empty(), "flight={flight:?} args={args:?}");
            assert_eq!(
                out.stderr,
                vec!["only the controller lists earlier sessions"],
                "flight={flight:?} args={args:?}"
            );
        }
    }

    // open, choose, and install are not flight-restricted commands.
    let flight_env = env_of(&[("AIRPORT_FLIGHT", "owl-1")]);
    let open_out = run_cli(
        &argv(&["airport", "open", "finder"]),
        &flight_env,
        None,
        &runner,
        &clock,
    );
    assert_eq!(open_out.code, 1);
    assert_eq!(
        open_out.stderr,
        vec![
            "open needs a chooser, a board or the tower: yazi or lazygit or tickets or tickets-tab or tower"
        ]
    );

    let choose_out = run_cli(
        &argv(&["airport", "choose", "finder"]),
        &flight_env,
        None,
        &runner,
        &clock,
    );
    assert_eq!(choose_out.code, 1);
    assert_eq!(
        choose_out.stderr,
        vec![
            "choose needs a chooser: yazi or lazygit",
            "Press any key to close."
        ]
    );

    let install_out = run_cli(
        &argv(&["airport", "install"]),
        &flight_env,
        None,
        &runner,
        &clock,
    );
    assert_eq!(install_out.code, 1);
    assert_eq!(install_out.stderr, vec!["install needs <herdr home>"]);
}

#[test]
fn agent_shell_guard_refuses_bare_and_flight_send_forms_before_args_or_runner() {
    let runner = ForbidRunner;
    let clock = SystemClock;
    let ctrl_omp = env_of(&[("AIRPORT_ROLE", "controller"), ("OMPCODE", "1")]);

    let cases: &[(&[&str], &str)] = &[
        (
            &["airport", "start"],
            "start is refused in an agent's shell: use the flight tool",
        ),
        (
            &["airport", "start", "owl-1"],
            "start is refused in an agent's shell: use the flight tool",
        ),
        (
            &["airport", "assign"],
            "assign is refused in an agent's shell: use the flight tool",
        ),
        (
            &["airport", "assign", "owl-1", "99999"],
            "assign is refused in an agent's shell: use the flight tool",
        ),
        (
            &["airport", "send", "owl-1", "hi"],
            "send is refused in an agent's shell: use the flight tool",
        ),
        (
            &["airport", "close"],
            "close is refused in an agent's shell: use the flight tool",
        ),
        (
            &["airport", "close", "owl-1"],
            "close is refused in an agent's shell: use the flight tool",
        ),
        (
            &["airport", "sessions"],
            "sessions is refused in an agent's shell: use the flight tool",
        ),
        (
            &["airport", "flightplan"],
            "flightplan is refused in an agent's shell: use the flightplan tool",
        ),
        (
            &["airport", "flightplan", "show", "owl-1"],
            "flightplan is refused in an agent's shell: use the flightplan tool",
        ),
        (
            &["airport", "flightplan", "resume", "s", "1"],
            "flightplan is refused in an agent's shell: use the flightplan tool",
        ),
        (
            &["airport", "flightplan", "stop", "s", "why"],
            "flightplan is refused in an agent's shell: use the flightplan tool",
        ),
    ];

    for (args, expected) in cases {
        let out = run_cli(&argv(args), &ctrl_omp, None, &runner, &clock);
        assert_eq!(out.code, 1, "args={args:?}");
        assert!(out.stdout.is_empty(), "args={args:?}");
        assert_eq!(out.stderr, vec![*expected], "args={args:?}");
    }

    // Flight sender to controller is refused under OMPCODE before runner or server.
    let flight_omp = env_of(&[
        ("AIRPORT_ROLE", "flight"),
        ("AIRPORT_FLIGHT", "owl-1"),
        ("AIRPORT_SPACE", "sp1"),
        ("OMPCODE", "1"),
    ]);
    let send_ctrl = run_cli(
        &argv(&["airport", "send", "controller", "hello"]),
        &flight_omp,
        None,
        &runner,
        &clock,
    );
    assert_eq!(send_ctrl.code, 1);
    assert!(send_ctrl.stdout.is_empty());
    assert_eq!(
        send_ctrl.stderr,
        vec!["send is refused in an agent's shell: use the flight tool"]
    );

    // Empty OMPCODE does not trigger the agent-shell refusal.
    let empty_omp = env_of(&[("OMPCODE", "")]);
    for op in [
        "new",
        "start",
        "assign",
        "send",
        "close",
        "sessions",
        "flightplan",
        "status",
    ] {
        assert!(
            refuse_change_in_agent_shell(op, &empty_omp).is_ok(),
            "op={op}"
        );
    }
}

#[test]
fn assign_outside_session_guard_refuses_non_controller_roles_before_args() {
    let runner = ForbidRunner;
    let clock = SystemClock;
    let role_envs = [
        ("unset", env_of(&[])),
        ("empty", env_of(&[("AIRPORT_ROLE", "")])),
        ("flight", env_of(&[("AIRPORT_ROLE", "flight")])),
        ("wrong case", env_of(&[("AIRPORT_ROLE", "Controller")])),
    ];
    let bare_argvs: &[&[&str]] = &[
        &["airport", "assign"],
        &["airport", "assign", "owl-1"],
        &["airport", "assign", "owl-1", "x"],
        &["airport", "assign", "owl-1", "0"],
    ];

    for (label, env) in &role_envs {
        if *label != "unset" {
            assert_eq!(
                refuse_outside_session("assign", env).unwrap_err().message,
                "assign runs in a controller's session: use the flight tool",
                "role={label}"
            );
        }
        for args in bare_argvs {
            let out = run_cli(&argv(args), env, None, &runner, &clock);
            assert_eq!(out.code, 1, "role={label} args={args:?}");
            assert!(out.stdout.is_empty(), "role={label} args={args:?}");
            assert_eq!(
                out.stderr,
                vec!["assign runs in a controller's session: use the flight tool"],
                "role={label} args={args:?}"
            );
        }
    }

    // Leading zeros are accepted; exotic numeric forms and line breaks are refused.
    for (word, expected_id) in [("03", 3), ("#00003", 3)] {
        assert_eq!(
            parse_assign_args(&argv(&["owl-1", word])).unwrap(),
            ("owl-1".to_string(), expected_id, String::new()),
            "word={word:?}"
        );
    }
    for bad in [
        &["owl-1", " 3"][..],
        &["owl-1", "3 "][..],
        &["owl-1", "+3"][..],
        &["owl-1", "-3"][..],
        &["owl-1", "1e3"][..],
        &["owl-1", "0x10"][..],
        &["owl-1", "0b11"][..],
        &["owl-1", "3.0"][..],
        &["owl-1", "٣"][..],
        &["owl-1", "3\n"][..],
        &["owl-1", "#3\n"][..],
        &["owl-1", "3\r"][..],
        &["owl-1", "3\r\n"][..],
        &["owl-1", "\n3"][..],
        &["owl-1", "3\u{2028}"][..],
        &["owl-1", "1.5"][..],
        &["", "99999"][..],
    ] {
        assert_eq!(
            parse_assign_args(&argv(bad)).unwrap_err().message,
            "assign needs flight, ticket",
            "bad={bad:?}"
        );
    }
}

#[test]
fn flightplan_person_commands_refuse_flight_identity_without_agent_shell_and_run_nothing() {
    struct RecordingRunner(std::sync::Mutex<Vec<(String, Vec<String>)>>);
    impl CommandRunner for RecordingRunner {
        fn run(&self, program: &str, args: &[&str], _options: RunOptions<'_>) -> CommandOutput {
            self.0.lock().unwrap().push((
                program.to_string(),
                args.iter().map(|s| (*s).to_string()).collect(),
            ));
            CommandOutput {
                code: 0,
                stdout: r#"{"terminals":[{"id":"t1","space_id":"sp1"}]}"#.to_string(),
                stderr: String::new(),
            }
        }
    }

    let clock = SystemClock;
    for args in [
        &["airport", "flightplan", "stop", "s", "why"][..],
        &["airport", "flightplan", "resume", "s", "1"][..],
    ] {
        let http = crate::test_support::RecordingHttp::start();
        let runner = RecordingRunner(std::sync::Mutex::new(Vec::new()));
        // Flight identity set, no OMPCODE and no AIRPORT_ROLE.
        let env = env_of(&[
            ("AIRPORT_FLIGHT", "sp1/owl-1@t1"),
            ("HC_TERMINAL_ID", "t1"),
            ("AIRPORT_SERVER_URL", &http.url),
            ("AIRPORT_SERVER_TOKEN", "host-token"),
        ]);
        let out = run_cli(&argv(args), &env, None, &runner, &clock);
        let requests = http.finish();
        let calls = runner.0.lock().unwrap().clone();
        assert_eq!(out.code, 1, "args={args:?}");
        assert!(out.stdout.is_empty(), "args={args:?}");
        assert_eq!(
            out.stderr,
            vec!["flights do not change the tower"],
            "args={args:?}"
        );
        assert!(
            calls.is_empty(),
            "unexpected runner calls for {args:?}: {calls:?}"
        );
        assert!(
            requests.is_empty(),
            "unexpected HTTP requests for {args:?}: {requests:?}"
        );
    }
}
