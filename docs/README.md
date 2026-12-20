# Airport documentation

The reference for the airport: what each part does, what the commands print and when they refuse. The [README](../README.md) is the short front page; start there.

## Pages

- [Install, upgrade and uninstall](install-and-upgrade.md)
- [Switching from an older airport](switching-from-an-older-airport.md): moving from local mode to server mode, and when you can go back
- [Towers](towers.md): when a workspace gets a tower, and how it is restored on demand
- [The controller](controller.md) and [what it is told](controller-updates.md)
- [Flights](flights.md)
- [Tickets](tickets.md) and [the ticket board](ticket-board.md)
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

The airport is not an omp plugin. A small program, `airport`, holds the rules for Herdr; there is no background timer, no polling, and no `airport tick`. The keeper Herdr mod (`herdr-views/keeper/main.js`) is only a small key bridge that forwards `airport.<name>` to `airport open <name>` (the command works without it). One omp extension, loaded into every controller and flight, gives them a `ticket` tool and a `flight` tool (a flight's `flight` tool has `status` and `send` only), and the controller alone a `scratchpad` tool and a `flightplan` tool. A `report` tool for problems with the airport is in the extension too, but it is off by default (see [Reporting a problem with the airport](reporting.md)). The program and the extension talk to `airport-server` over HTTP, which holds the towers, flights, tickets, scratchpads, deliveries, and flight plans.
