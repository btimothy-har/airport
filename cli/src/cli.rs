use crate::run::CommandRunner;
use crate::server_agent::{ServerAgentAction, run_server_agent_process};
use crate::{
    AirportError, Clock, Env, board, close_flight, delivery, flightplan, guards, messages,
    new_flight, ops, page, park, places, scratchpad, sessions, start_flight, status, ticket_views,
    tower, upgrade, version,
};
use std::path::Path;

pub const USAGE: &str = "usage: airport new | start <flight> | assign <flight> <ticket> [text...] | send <flight> [text...] | close <flight> | status [--json [--with-text]] | sessions [<flight>] [--limit <n>] | flightplan show <flight> | flightplan continue <flight> <holds> <words...> | flightplan approve <flight> <holds> [words...] | flightplan refuse <flight> <holds> <reason...> | tickets [--closed] | ticket <n> [--json [--space <id>]] | scratchpad [--space <id>] [--struck] | board <space id> [--scope tower|all|<place key>] [--assignee <name>|-] [--label <name>] [--find <text>] | open <yazi|lazygit|tickets|tickets-tab|tower> | tower release [<folder>] | place set|list|show|remove ... | install <herdr home> [--server <path> | --local] | server-agent <on|off|restart|status> | upgrade [<version>] [--force] | park | version";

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
    pub columns: Option<usize>,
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
    if cmd == "upgrade" {
        // Accident guard, not a barrier: AIRPORT_ROLE can be unset by a session.
        if let Err(err) = guards::refuse_upgrade_in_session(env) {
            return CliOutput {
                code: 1,
                stdout: Vec::new(),
                stderr: vec![err.message],
            };
        }
        return match upgrade::run_upgrade_process(tail, env, install_dir, runner) {
            Ok(code) => CliOutput {
                code,
                stdout: Vec::new(),
                stderr: Vec::new(),
            },
            Err(err) => CliOutput {
                code: 1,
                stdout: Vec::new(),
                stderr: vec![err.message],
            },
        };
    }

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
        "tickets" => {
            if let Err(err) = guards::refuse_in_session(env) {
                return Some(Err(err));
            }
            ticket_views::run_tickets(args, env, runner, io.columns)
        }
        "ticket" => {
            if let Err(err) = guards::refuse_in_session(env) {
                return Some(Err(err));
            }
            if args.iter().any(|a| a == "--json") {
                if let Err(err) = guards::refuse_in_agent_shell(env) {
                    return Some(Err(err));
                }
                page::run_ticket_json(args, env)
            } else {
                ticket_views::run_ticket(args, env, runner, io.columns)
            }
        }
        "board" => {
            if let Err(err) = guards::refuse_in_session(env) {
                return Some(Err(err));
            }
            if let Err(err) = guards::refuse_in_agent_shell(env) {
                return Some(Err(err));
            }
            board::run_board(args, env)
        }
        "scratchpad" => {
            if let Err(err) = guards::refuse_as_agent(
                env,
                "the scratchpad is the controller's tool: a person reads it with airport scratchpad in a terminal of their own",
            ) {
                return Some(Err(err));
            }
            scratchpad::run_scratchpad(args, env, runner, io.columns)
        }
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
        "install" => crate::install::run_install(args, env, runner, &crate::SystemClock, io),
        "flightplan" if matches!(args.first().map(String::as_str), Some("resume" | "stop")) => {
            if let Err(err) = guards::refuse_from_flight("flightplan", env) {
                return Some(Err(err));
            }
            if let Err(err) = guards::refuse_change_in_agent_shell("flightplan", env) {
                return Some(Err(err));
            }
            flightplan::run_flightplan_person(args, runner, env).map(|s| vec![s])
        }
        op @ ("new" | "start" | "assign" | "send" | "close" | "status" | "sessions"
        | "flightplan") => {
            // Accident guards, not barriers; run in this order before reading arguments or stdin,
            // so a flight's `assign` keeps "flights do not change the tower".
            if let Err(err) = guards::refuse_from_flight(op, env) {
                return Some(Err(err));
            }
            if let Err(err) = guards::refuse_change_in_agent_shell(op, env) {
                return Some(Err(err));
            }
            if let Err(err) = guards::refuse_outside_session(op, env) {
                return Some(Err(err));
            }
            match op {
                "new" => {
                    let mut bytes = Vec::new();
                    std::io::Read::read_to_end(&mut std::io::stdin(), &mut bytes)
                        .map_err(|e| AirportError::new(e.to_string()))
                        .and_then(|_| {
                            new_flight::parse_new_flight(&String::from_utf8_lossy(&bytes))
                        })
                        .and_then(|input| {
                            ops::run_flight_op(runner, env, |cfg, ctx| {
                                new_flight::create(
                                    cfg,
                                    ctx,
                                    input,
                                    env,
                                    runner,
                                    clock,
                                    install_dir,
                                    io.user_home,
                                )
                            })
                        })
                        .map(|s| vec![s])
                }
                "start" => args
                    .iter()
                    .find(|a| !a.starts_with("--"))
                    .filter(|a| !a.is_empty())
                    .ok_or_else(|| AirportError::new("start needs flight"))
                    .and_then(|id| {
                        ops::run_flight_op(runner, env, |cfg, ctx| {
                            start_flight::start(
                                cfg,
                                ctx,
                                id,
                                env,
                                runner,
                                clock,
                                install_dir,
                                io.user_home,
                            )
                        })
                    })
                    .map(|s| vec![s]),
                "assign" => messages::parse_assign_args(args)
                    .and_then(|(flight, ticket, text)| {
                        ops::run_flight_op(runner, env, |cfg, ctx| {
                            messages::run_assign(
                                cfg,
                                ctx,
                                &flight,
                                ticket,
                                text,
                                &messages::Runtime {
                                    runner,
                                    env,
                                    clock,
                                    stop: delivery::stop_flag(),
                                },
                            )
                        })
                    })
                    .map(|s| vec![s]),
                "send" => messages::parse_send_args(args, None)
                    .and_then(|(flight, text)| {
                        ops::run_flight_op(runner, env, |cfg, ctx| {
                            messages::run_send(
                                cfg,
                                ctx,
                                &flight,
                                text,
                                &messages::Runtime {
                                    runner,
                                    env,
                                    clock,
                                    stop: delivery::stop_flag(),
                                },
                            )
                        })
                    })
                    .map(|s| vec![s]),
                "close" => args
                    .iter()
                    .find(|a| !a.starts_with("--"))
                    .filter(|a| !a.is_empty())
                    .ok_or_else(|| AirportError::new("close needs flight"))
                    .and_then(|id| {
                        ops::run_flight_op(runner, env, |cfg, ctx| {
                            close_flight::close(cfg, ctx, id, env, runner, clock, io.user_home)
                        })
                    })
                    .map(|s| vec![s]),
                "flightplan" => flightplan::parse_plan(args)
                    .and_then(|(flight, ask)| {
                        ops::run_flight_op(runner, env, |cfg, ctx| {
                            flightplan::run_flightplan(cfg, ctx, &flight, ask, env, clock)
                        })
                    })
                    .map(|s| vec![s]),
                "sessions" => sessions::parse_sessions(args)
                    .and_then(|(flight, limit)| {
                        ops::run_flight_op(runner, env, |cfg, ctx| {
                            sessions::run_sessions(
                                cfg,
                                ctx,
                                flight.as_deref(),
                                limit,
                                env,
                                io.user_home,
                            )
                        })
                    })
                    .map(|s| vec![s]),
                "status" => status::run_status(args, env, install_dir, runner, clock, io.user_home)
                    .map(|s| vec![s]),
                _ => Err(AirportError::new(format!("{op} is not implemented yet"))),
            }
        }
        "park" => park::run_park(runner, env).map(|s| vec![s]),
        "place" => places::run_place(args, env, io.cwd, io.user_home),
        "tower" => tower::run_tower(args, env, io.cwd),
        "open" => tower::open::run_open(args, env, install_dir, runner, clock, io.user_home),
        "choose" => {
            tower::open::run_choose(args, env, install_dir, runner, clock, io.cwd, io.user_home)
        }
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_env::env_of;

    fn argv(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| (*s).to_string()).collect()
    }

    #[test]
    fn dispatch_applies_guards_in_order_and_preserves_flags_and_double_dash() {
        type DispatchCase<'a> = (&'a [&'a str], &'a [(&'a str, &'a str)], &'a str);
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
                "no tower here: run this in a terminal of a Herdr workspace",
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
                "server URL is not configured",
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
                "no tower here: run this in a terminal of a Herdr workspace",
            ),
        ];

        let runner = crate::run::SystemRunner;
        let clock = crate::SystemClock;
        for (args, env_pairs, expected_err) in cases {
            let env = env_of(env_pairs);
            let out = run_cli(&argv(args), &env, None, &runner, &clock);
            assert_eq!(out.code, 1, "args={args:?}");
            assert!(out.stdout.is_empty(), "args={args:?}");
            assert_eq!(out.stderr, vec![*expected_err], "args={args:?}");
        }

        let ver = run_cli(
            &argv(&["airport", "version", "--x"]),
            &env_of(&[]),
            None,
            &runner,
            &clock,
        );
        assert_eq!(ver.code, 0);
        assert_eq!(ver.stdout, vec!["none (no version file)"]);
        assert!(ver.stderr.is_empty());
    }
}
