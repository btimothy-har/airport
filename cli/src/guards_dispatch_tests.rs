use crate::cli::run_cli;
use crate::guards::refuse_change_in_agent_shell;
use airport_machine::SystemClock;
use airport_machine::env_of;
use airport_machine::run::{CommandOutput, CommandRunner, RunOptions};

struct ForbidRunner;

impl CommandRunner for ForbidRunner {
    fn run(&self, program: &str, args: &[&str], _options: RunOptions<'_>) -> CommandOutput {
        panic!("guard refusal must not run external commands: {program} {args:?}");
    }
}

fn argv(items: &[&str]) -> Vec<String> {
    items.iter().map(|s| (*s).to_string()).collect()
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
    }

    // install is not a flight-restricted command.
    let flight_env = env_of(&[("AIRPORT_FLIGHT", "owl-1")]);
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
fn agent_shell_guard_refuses_bare_forms_before_args_or_runner() {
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
            &["airport", "close"],
            "close is refused in an agent's shell: use the flight tool",
        ),
        (
            &["airport", "close", "owl-1"],
            "close is refused in an agent's shell: use the flight tool",
        ),
    ];

    for (args, expected) in cases {
        let out = run_cli(&argv(args), &ctrl_omp, None, &runner, &clock);
        assert_eq!(out.code, 1, "args={args:?}");
        assert!(out.stdout.is_empty(), "args={args:?}");
        assert_eq!(out.stderr, vec![*expected], "args={args:?}");
    }

    // Empty OMPCODE does not trigger the agent-shell refusal.
    let empty_omp = env_of(&[("OMPCODE", "")]);
    for op in ["new", "start", "close", "status"] {
        assert!(
            refuse_change_in_agent_shell(op, &empty_omp).is_ok(),
            "op={op}"
        );
    }
}
