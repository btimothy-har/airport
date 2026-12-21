# Airport documentation

The reference for the airport: what each part does, what the commands print and when they refuse. The [README](../README.md) is the short front page; start there.

## Pages

- [Install and uninstall](install.md)
- [Towers](towers.md): when a workspace gets a tower, and how it is restored on demand
- [The controller](controller.md) and [what it is told](controller-updates.md)
- [Flights](flights.md)
- [Tickets](tickets.md)
- [The scratchpad](scratchpad.md)
- [Commands](commands.md)
- [Extras](extras.md)
- [Reporting a problem with the airport](reporting.md)
- [Where files are kept](where-files-are-kept.md)
- [Running the tests](tests.md)
- [Reference for working on the airport](refs/README.md): what each file does and the rules that must hold, for people changing the code

## Words used

- **Herdr**: the terminal workspace manager the airport extends (workspaces, tabs, panes), with its terminal host herdr-core, which the `hc` command drives.
- **omp**: the coding agent that every controller and flight runs.
- **Tower**: a workspace's `tower` tab and what stands behind it: its controller, flights and tickets.
- **Controller**: the omp session that coordinates a tower. It does no ticket's work itself.
- **Flight**: an omp session that works one assigned scope, in a working copy of its own.
- **Pilot**: the agent in a flight's session.
- **Ticket**: the record of a piece of work, stored on `airport-server` and shared by the program and the sessions. Work sent to a flight as a chore or cleanup has no ticket and is called a task.
- **Herdr home**: Herdr's own folder, `~/.config/herdr-app` unless you say otherwise; the install puts the airport's files and Herdr mods (small panes and key bridges Herdr loads) there.

## How the parts fit

The airport is not an omp plugin. A small CLI program, `airport`, handles the local entry points (`open`, `tower`, `place`, `install`, `server-agent`, `version`); there is no background timer, no polling, and no `airport tick`. The keeper Herdr mod (`herdr-views/keeper/main.js`) is only a small key bridge that forwards `airport.<name>` to `airport open <name>` (the command works without it). One omp extension, loaded into every controller and flight, gives them `ticket`, `board`, and `flight` tools (a flight's `flight` tool has `status` and `send` only), and gives the controller a `scratchpad` tool (and `/scratchpad`) and its `flightplan` tool; a flight also loads a second omp extension, the flight plan engine (`omp-session/flight/`), which gives the pilot its `flightplan` tool and `/flightplan` command. A `report` tool for problems with the airport is in the shared extension too, but it is off by default (see [Reporting a problem with the airport](reporting.md)). The CLI and the extensions talk to `airport-server` over HTTP; `airport-server` owns the flight operations and holds the towers, flights, sessions, tickets, message board, scratchpads, deliveries, and flight plans.
