use crate::{AirportError, Env, guards, version};
use clap::{Parser, Subcommand};
use std::path::Path;

pub const USAGE: &str = "usage: airport new | start <flight> | assign <flight> <ticket> [text...] | send <flight> [text...] | close <flight> | status [--json [--with-text]] | sessions [<flight>] [--limit <n>] | flightplan show <flight> | flightplan continue <flight> <holds> <words...> | flightplan approve <flight> <holds> [words...] | flightplan refuse <flight> <holds> <reason...> | tickets [--closed] | ticket <n> [--json [--space <id>]] | scratchpad [--space <id>] [--struck] | board <space id> [--scope tower|all|<place key>] [--assignee <name>|-] [--label <name>] [--find <text>] | open <yazi|lazygit|tickets|tickets-tab|tower> | tower release [<folder>] | place set|list|show|remove ... | tick [--boot] | install <herdr home> [--server <path> | --local] | server-agent <on|off|restart|status> | upgrade [<version>] [--force] | park | version";

#[derive(Debug, Parser)]
#[command(
    name = "airport",
    disable_help_flag = true,
    disable_help_subcommand = true,
    disable_version_flag = true
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    Version,
    New,
    Start,
    Assign,
    Send,
    Close,
    Status,
    Sessions,
    Flightplan,
    Tickets,
    Ticket,
    Scratchpad,
    Board,
    Open,
    Choose,
    Tick,
    Install,
    #[command(name = "server-agent")]
    ServerAgent,
    Upgrade,
    Park,
    Tower,
    Place,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliOutput {
    pub code: u8,
    pub stdout: Vec<String>,
    pub stderr: Vec<String>,
}

/// Parses the subcommand name with `clap` and forwards the remaining arguments untouched so a
/// leading `--` is preserved, matching `program/cli/cli.ts`'s raw `argv` handling.
pub fn run_cli(args: &[String], env: &dyn Env, install_dir: &Path) -> CliOutput {
    let Some((bin, rest)) = args.split_first() else {
        return usage_error();
    };
    let Some((subcmd, tail)) = rest.split_first() else {
        return usage_error();
    };
    let parsed = match Cli::try_parse_from([bin.as_str(), subcmd.as_str()]) {
        Ok(cli) => cli,
        Err(_) => return usage_error(),
    };

    match dispatch(parsed.command, tail, env, install_dir) {
        Ok(stdout) => CliOutput {
            code: 0,
            stdout,
            stderr: Vec::new(),
        },
        Err(err) => CliOutput {
            code: 1,
            stdout: Vec::new(),
            stderr: vec![err.message],
        },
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
    cmd: Command,
    args: &[String],
    env: &dyn Env,
    install_dir: &Path,
) -> Result<Vec<String>, AirportError> {
    match cmd {
        Command::Version => Ok(vec![version::build_text(
            version::read_build(install_dir).as_ref(),
        )]),
        Command::Tickets => {
            guards::refuse_in_session(env)?;
            Err(AirportError::new("tickets is not implemented yet"))
        }
        Command::Ticket => {
            guards::refuse_in_session(env)?;
            if args.iter().any(|a| a == "--json") {
                guards::refuse_in_agent_shell(env)?;
            }
            Err(AirportError::new("ticket is not implemented yet"))
        }
        Command::Board => {
            guards::refuse_in_session(env)?;
            guards::refuse_in_agent_shell(env)?;
            Err(AirportError::new("board is not implemented yet"))
        }
        Command::Scratchpad => {
            guards::refuse_as_agent(
                env,
                "the scratchpad is the controller's tool: a person reads it with airport scratchpad in a terminal of their own",
            )?;
            Err(AirportError::new("scratchpad is not implemented yet"))
        }
        Command::Upgrade => {
            // Accident guard, not a barrier: AIRPORT_ROLE can be unset by a session.
            guards::refuse_upgrade_in_session(env)?;
            Err(AirportError::new("upgrade is not implemented yet"))
        }
        Command::ServerAgent => {
            let action = args.first().map(String::as_str).unwrap_or("");
            if !matches!(action, "on" | "off" | "restart" | "status") || args.len() != 1 {
                return Err(AirportError::new(
                    "server-agent needs on | off | restart | status",
                ));
            }
            guards::refuse_server_agent_in_session(action, env)?;
            Err(AirportError::new("server-agent is not implemented yet"))
        }
        Command::Flightplan
            if matches!(args.first().map(String::as_str), Some("resume" | "stop")) =>
        {
            guards::refuse_change_in_agent_shell("flightplan", env)?;
            Err(AirportError::new("flightplan is not implemented yet"))
        }
        Command::New
        | Command::Start
        | Command::Assign
        | Command::Send
        | Command::Close
        | Command::Status
        | Command::Sessions
        | Command::Flightplan => {
            let op = match cmd {
                Command::New => "new",
                Command::Start => "start",
                Command::Assign => "assign",
                Command::Send => "send",
                Command::Close => "close",
                Command::Status => "status",
                Command::Sessions => "sessions",
                Command::Flightplan => "flightplan",
                _ => unreachable!(),
            };
            // Accident guards, not barriers; run in this order before reading arguments or stdin,
            // so a flight's `assign` keeps "flights do not change the tower".
            guards::refuse_from_flight(op, env)?;
            guards::refuse_change_in_agent_shell(op, env)?;
            guards::refuse_outside_session(op, env)?;
            Err(AirportError::new(format!("{op} is not implemented yet")))
        }
        Command::Open => Err(AirportError::new("open is not implemented yet")),
        Command::Choose => Err(AirportError::new("choose is not implemented yet")),
        Command::Tick => Err(AirportError::new("tick is not implemented yet")),
        Command::Install => Err(AirportError::new("install is not implemented yet")),
        Command::Park => Err(AirportError::new("park is not implemented yet")),
        Command::Tower => Err(AirportError::new("tower is not implemented yet")),
        Command::Place => Err(AirportError::new("place is not implemented yet")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_env::env_of;
    use std::path::PathBuf;

    fn argv(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn dispatch_applies_guards_in_order_and_preserves_flags_and_double_dash() {
        type DispatchCase<'a> = (&'a [&'a str], &'a [(&'a str, &'a str)], &'a str);
        let dir = PathBuf::from("/nonexistent-airport-install");
        let cases: &[DispatchCase<'_>] = &[
            (
                &["airport", "assign", "a", "1"],
                &[("AIRPORT_FLIGHT", "owl-1")],
                "flights do not change the tower",
            ),
            (
                &["airport", "flightplan", "--", "stop", "s", "why"],
                &[("AIRPORT_FLIGHT", "owl-1")],
                "flights do not change the tower",
            ),
            (
                &["airport", "flightplan", "resume", "s", "1"],
                &[],
                "flightplan is not implemented yet",
            ),
            (
                &["airport", "flightplan", "show", "a"],
                &[("AIRPORT_ROLE", "controller"), ("OMPCODE", "1")],
                "flightplan is refused in an agent's shell: use the flightplan tool",
            ),
            (
                &["airport", "ticket", "5", "--json"],
                &[("OMPCODE", "1")],
                "the ticket board's data is for the board: in an agent's shell use airport tickets and airport ticket <n>, which mark agents' text",
            ),
            (
                &["airport", "ticket", "5"],
                &[("OMPCODE", "1")],
                "ticket is not implemented yet",
            ),
            (
                &["airport", "tickets", "--closed"],
                &[("AIRPORT_ROLE", "flight")],
                "airport sessions read tickets with the ticket tool",
            ),
            (
                &["airport", "board", "sp1"],
                &[("OMPCODE", "1")],
                "the ticket board's data is for the board: in an agent's shell use airport tickets and airport ticket <n>, which mark agents' text",
            ),
            (
                &["airport", "scratchpad"],
                &[("OMPCODE", "1")],
                "the scratchpad is the controller's tool: a person reads it with airport scratchpad in a terminal of their own",
            ),
            (
                &["airport", "upgrade"],
                &[("AIRPORT_ROLE", "controller")],
                "airport upgrade runs in a terminal of yours, not in a controller's or flight's session",
            ),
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
            (
                &["airport", "status", "--json"],
                &[],
                "status is not implemented yet",
            ),
        ];

        for (args, env_pairs, expected_err) in cases {
            let env = env_of(env_pairs);
            let out = run_cli(&argv(args), &env, &dir);
            assert_eq!(out.code, 1, "args={args:?}");
            assert!(out.stdout.is_empty(), "args={args:?}");
            assert_eq!(out.stderr, vec![*expected_err], "args={args:?}");
        }

        let ver = run_cli(&argv(&["airport", "version", "--x"]), &env_of(&[]), &dir);
        assert_eq!(ver.code, 0);
        assert_eq!(ver.stdout, vec!["none (no version file)"]);
        assert!(ver.stderr.is_empty());
    }
}
