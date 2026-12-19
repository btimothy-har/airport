use crate::{AirportError, Env, guards, version};
use clap::{Args, Parser, Subcommand};
use std::ffi::OsString;
use std::path::Path;

pub const USAGE: &str = "usage: airport new | start <flight> | assign <flight> <ticket> [text...] | send <flight> [text...] | close <flight> | status [--json [--with-text]] | sessions [<flight>] [--limit <n>] | flightplan show <flight> | flightplan continue <flight> <holds> <words...> | flightplan approve <flight> <holds> [words...] | flightplan refuse <flight> <holds> <reason...> | tickets [--closed] | ticket <n> [--json [--space <id>]] | scratchpad [--space <id>] [--struck] | board <space id> [--scope tower|all|<place key>] [--assignee <name>|-] [--label <name>] [--find <text>] | open <yazi|lazygit|tickets|tickets-tab|tower> | tick [--boot] | install <herdr home> [--server <path> | --local] | server-agent <on|off|restart|status> | upgrade [<version>] [--force] | park | version";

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

#[derive(Debug, Args)]
struct Rest {
    #[arg(trailing_var_arg = true, allow_hyphen_values = true)]
    args: Vec<String>,
}

#[derive(Debug, Subcommand)]
enum Command {
    Version(Rest),
    New(Rest),
    Start(Rest),
    Assign(Rest),
    Send(Rest),
    Close(Rest),
    Status(Rest),
    Sessions(Rest),
    Flightplan(Rest),
    Tickets(Rest),
    Ticket(Rest),
    Scratchpad(Rest),
    Board(Rest),
    Open(Rest),
    Choose(Rest),
    Tick(Rest),
    Install(Rest),
    #[command(name = "server-agent")]
    ServerAgent(Rest),
    Upgrade(Rest),
    Park(Rest),
    Tower(Rest),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliOutput {
    pub code: u8,
    pub stdout: Vec<String>,
    pub stderr: Vec<String>,
}

pub fn run_cli<I, T>(args: I, env: &dyn Env, install_dir: &Path) -> CliOutput
where
    I: IntoIterator<Item = T>,
    T: Into<OsString> + Clone,
{
    let parsed = match Cli::try_parse_from(args) {
        Ok(cli) => cli,
        Err(_) => {
            return CliOutput {
                code: 1,
                stdout: Vec::new(),
                stderr: vec![USAGE.to_string()],
            };
        }
    };

    match dispatch(parsed.command, env, install_dir) {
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

fn dispatch(cmd: Command, env: &dyn Env, install_dir: &Path) -> Result<Vec<String>, AirportError> {
    match cmd {
        Command::Version(_) => Ok(vec![version::build_text(
            version::read_build(install_dir).as_ref(),
        )]),
        Command::Tickets(_) => {
            guards::refuse_in_session(env)?;
            Err(AirportError::new("tickets is not implemented yet"))
        }
        Command::Ticket(rest) => {
            guards::refuse_in_session(env)?;
            if rest.args.iter().any(|a| a == "--json") {
                guards::refuse_in_agent_shell(env)?;
            }
            Err(AirportError::new("ticket is not implemented yet"))
        }
        Command::Board(_) => {
            guards::refuse_in_session(env)?;
            guards::refuse_in_agent_shell(env)?;
            Err(AirportError::new("board is not implemented yet"))
        }
        Command::Scratchpad(_) => {
            guards::refuse_as_agent(
                env,
                "the scratchpad is the controller's tool: a person reads it with airport scratchpad in a terminal of their own",
            )?;
            Err(AirportError::new("scratchpad is not implemented yet"))
        }
        Command::Upgrade(_) => {
            guards::refuse_upgrade_in_session(env)?;
            Err(AirportError::new("upgrade is not implemented yet"))
        }
        Command::ServerAgent(rest) => {
            let action = rest.args.first().map(String::as_str).unwrap_or("");
            if !matches!(action, "on" | "off" | "restart" | "status") || rest.args.len() != 1 {
                return Err(AirportError::new(
                    "server-agent needs on | off | restart | status",
                ));
            }
            guards::refuse_server_agent_in_session(action, env)?;
            Err(AirportError::new("server-agent is not implemented yet"))
        }
        Command::Flightplan(rest)
            if matches!(
                rest.args.first().map(String::as_str),
                Some("resume" | "stop")
            ) =>
        {
            guards::refuse_change_in_agent_shell("flightplan", env)?;
            Err(AirportError::new("flightplan is not implemented yet"))
        }
        Command::New(_)
        | Command::Start(_)
        | Command::Assign(_)
        | Command::Send(_)
        | Command::Close(_)
        | Command::Status(_)
        | Command::Sessions(_)
        | Command::Flightplan(_) => {
            let op = match cmd {
                Command::New(_) => "new",
                Command::Start(_) => "start",
                Command::Assign(_) => "assign",
                Command::Send(_) => "send",
                Command::Close(_) => "close",
                Command::Status(_) => "status",
                Command::Sessions(_) => "sessions",
                Command::Flightplan(_) => "flightplan",
                _ => unreachable!(),
            };
            guards::refuse_from_flight(op, env)?;
            guards::refuse_change_in_agent_shell(op, env)?;
            guards::refuse_outside_session(op, env)?;
            Err(AirportError::new(format!("{op} is not implemented yet")))
        }
        Command::Open(_) => Err(AirportError::new("open is not implemented yet")),
        Command::Choose(_) => Err(AirportError::new("choose is not implemented yet")),
        Command::Tick(_) => Err(AirportError::new("tick is not implemented yet")),
        Command::Install(_) => Err(AirportError::new("install is not implemented yet")),
        Command::Park(_) => Err(AirportError::new("park is not implemented yet")),
        Command::Tower(_) => Err(AirportError::new("tower is not implemented yet")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::path::PathBuf;

    fn env_of(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect()
    }

    #[test]
    fn missing_or_unknown_commands_print_exact_usage_and_exit_one() {
        let env = env_of(&[]);
        let dir = PathBuf::from("/nonexistent-airport-install");
        for args in [
            vec!["airport"],
            vec!["airport", "nope"],
            vec!["airport", "plan"],
            vec!["airport", "land", "a"],
            vec!["airport", "Status"],
            vec!["airport", "STATUS"],
            vec!["airport", "statusx"],
            vec!["airport", "--json"],
            vec!["airport", "--help"],
            vec!["airport", ""],
        ] {
            let out = run_cli(args, &env, &dir);
            assert_eq!(out.code, 1);
            assert!(out.stdout.is_empty());
            assert_eq!(out.stderr, vec![USAGE]);
        }
    }

    #[test]
    fn session_guards_fire_on_dispatched_commands() {
        let dir = PathBuf::from("/nonexistent-airport-install");
        let flight = env_of(&[("AIRPORT_FLIGHT", "owl-1")]);
        let out = run_cli(["airport", "new"], &flight, &dir);
        assert_eq!(out.code, 1);
        assert_eq!(out.stderr, vec!["flights do not change the tower"]);

        let omp = env_of(&[("OMPCODE", "1")]);
        let out = run_cli(["airport", "board", "sp1"], &omp, &dir);
        assert_eq!(out.code, 1);
        assert_eq!(
            out.stderr,
            vec![
                "the ticket board's data is for the board: in an agent's shell use airport tickets and airport ticket <n>, which mark agents' text"
            ]
        );

        let role = env_of(&[("AIRPORT_ROLE", "controller")]);
        let out = run_cli(["airport", "upgrade"], &role, &dir);
        assert_eq!(out.code, 1);
        assert_eq!(
            out.stderr,
            vec![
                "airport upgrade runs in a terminal of yours, not in a controller's or flight's session"
            ]
        );
    }
}
