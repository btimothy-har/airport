use crate::server_agent::{ServerAgentAction, run_server_agent_process};
use crate::{AirportError, guards, places, tower, version};
use airport_machine::run::CommandRunner;
use airport_machine::{Clock, Env};
use std::path::Path;

pub const USAGE: &str = "usage: airport open <yazi|lazygit|tower> | tower release|end|flights [<folder>] | place set|list|show|remove ... | install <herdr home> [--server <path>] | server-agent <on|off|restart|status> | version";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliOutput {
    pub code: u8,
    pub stdout: Vec<String>,
    pub stderr: Vec<String>,
}

#[derive(Debug, Default, Clone, Copy)]
pub struct CliIo<'a> {
    pub cwd: Option<&'a Path>,
    pub user_home: Option<&'a Path>,
}
pub fn run_cli(
    args: &[String],
    env: &dyn Env,
    install_dir: Option<&Path>,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
) -> CliOutput {
    run_cli_with_io(args, env, install_dir, runner, clock, CliIo::default())
}

pub fn run_cli_with_io(
    args: &[String],
    env: &dyn Env,
    install_dir: Option<&Path>,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
    io: CliIo<'_>,
) -> CliOutput {
    let Some((_, rest)) = args.split_first() else {
        return usage_error();
    };
    let Some((cmd, tail)) = rest.split_first() else {
        return usage_error();
    };

    match dispatch(cmd.as_str(), tail, env, install_dir, runner, clock, io) {
        Some(Ok(stdout)) => CliOutput {
            code: 0,
            stdout,
            stderr: Vec::new(),
        },
        Some(Err(err)) => {
            let mut stderr = vec![err.message];
            // The chooser's panel closes when this program ends: its error stays until a key is pressed.
            if cmd == "choose" {
                stderr.push("Press any key to close.".to_string());
            }
            CliOutput {
                code: 1,
                stdout: Vec::new(),
                stderr,
            }
        }
        None => usage_error(),
    }
}

fn usage_error() -> CliOutput {
    CliOutput {
        code: 1,
        stdout: Vec::new(),
        stderr: vec![USAGE.to_string()],
    }
}

fn dispatch(
    cmd: &str,
    args: &[String],
    env: &dyn Env,
    install_dir: Option<&Path>,
    runner: &dyn CommandRunner,
    clock: &dyn Clock,
    io: CliIo<'_>,
) -> Option<Result<Vec<String>, AirportError>> {
    Some(match cmd {
        "version" => Ok(vec![version::build_text(
            install_dir.and_then(version::read_build).as_ref(),
        )]),
        "server-agent" => {
            let action_str = args.first().map(String::as_str).unwrap_or("");
            let (Some(action), 1) = (ServerAgentAction::parse(action_str), args.len()) else {
                return Some(Err(AirportError::new(
                    "server-agent needs on | off | restart | status",
                )));
            };
            if let Err(err) = guards::refuse_server_agent_in_session(action_str, env) {
                return Some(Err(err));
            }
            run_server_agent_process(action, env, install_dir).map(|line| vec![line])
        }
        "install" => {
            crate::install::run_install(args, env, runner, &airport_machine::SystemClock, io)
        }
        "place" => places::run_place(args, env, io.cwd, io.user_home),
        "tower" => tower::run_tower(args, env, io.cwd, clock),
        "open" => tower::open::run_open(args, env, install_dir, runner, clock, io.user_home),
        "choose" => tower::open::run_choose(args, env, runner, io.cwd, io.user_home),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use airport_machine::env_of;

    fn argv(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn dispatch_applies_guards_in_order_and_preserves_flags_and_double_dash() {
        type DispatchCase<'a> = (&'a [&'a str], &'a [(&'a str, &'a str)], &'a str);
        let cases: &[DispatchCase<'_>] = &[
            (
                &["airport", "server-agent", "on", "extra"],
                &[],
                "server-agent needs on | off | restart | status",
            ),
            (
                &["airport", "server-agent", "--", "on"],
                &[],
                "server-agent needs on | off | restart | status",
            ),
        ];

        let runner = airport_machine::run::SystemRunner;
        let clock = airport_machine::SystemClock;
        for (args, env_pairs, expected_err) in cases {
            let env = env_of(env_pairs);
            let out = run_cli(&argv(args), &env, None, &runner, &clock);
            assert_eq!(out.code, 1, "args={args:?}");
            assert!(out.stdout.is_empty(), "args={args:?}");
            assert_eq!(out.stderr, vec![*expected_err], "args={args:?}");
        }
    }
}
