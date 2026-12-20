# Airport

The airport is for people who run several coding agents at once and want one of them to coordinate the rest. It extends Herdr (a terminal workspace manager): where you ask for it, a workspace gets a `tower` tab with a controller agent on top and a shell below. You tell the controller what you want. It writes the work down as tickets and hands them to flights, agents that each work in a copy of your repository of their own.

- **Controller**: the agent that coordinates a tower. It does not do the work itself.
- **Flight**: an agent that works one assigned scope in a working copy of its own, on its own branch.
- **Ticket**: the written record of a piece of work, kept in a file the agents and the airport share.

## What you need

On `PATH`:

- [Herdr](https://github.com/herdrdev/herdr-app) 0.1.16 or newer, running (it provides `herdr-app` and `hc`; it is never installed for you).
- `omp` ([oh-my-pi](https://github.com/can1357/oh-my-pi), the npm package `@oh-my-pi/pi-coding-agent`), the coding agent every controller and flight runs. Nothing checks its version; the airport is tested with omp 19.7.1.
- [bun](https://bun.sh), which omp runs on, and [git](https://git-scm.com).
- `make`, the Rust toolchain specified in [`rust-toolchain.toml`](rust-toolchain.toml), and `podman` (or another container runtime set via `CONTAINER`) to build and install from a checkout.
- A POSIX login shell such as zsh or bash (not fish).
- `gh`, logged in, only if you want the controller to check pull requests.

Releases are currently paused. For a first install, open Herdr and run from a checkout of this repository:

Already running an airport installed from a release? Follow [Switching from an older airport](docs/switching-from-an-older-airport.md) before running `make airport SERVER=1`.

```sh
make airport SERVER=1
```

On macOS, run `airport server-agent on` to start the server and enable it at login.

[Install, upgrade and uninstall](docs/install-and-upgrade.md) has the output, the options and what is written where.

## A first session

1. In Herdr, press `cmd-shift-n`. A folder chooser opens (yazi); pick a git repository that has at least one commit. A new workspace opens on it with its `tower` tab. (`cmd-n` is Herdr's own and makes a plain workspace without one; `cmd-alt-t` or `airport open tower` gives the workspace you are in a tower.)
2. The controller sits at the top and waits. It sends nothing to a model until you type. Tell it what you want, for example: "The login page loses the user's draft on a failed submit; find out why and fix it."
3. The controller works out the task with you, then files it as a ticket and starts a flight for it. The flight appears nested under the controller in Herdr's agents list and works in its own copy of the repository, under `~/.airport/wt/`.
4. The flight reports back through its ticket, usually with a draft pull request. The controller tells you what needs your decision; it merges nothing without your yes.
5. Look at the tickets with `cmd-shift-t` (the board) or `airport tickets` in any terminal.

When a flight is finished, `airport close <flight>` ends it. It saves what was not committed as a patch and deletes no branch.

## Commands

You run these in a terminal of your own (the controller runs the rest through its tools):

| Command | What it does |
|---|---|
| `airport open tower` | Gives the workspace you are in a tower, or puts a closed tab or pane back. |
| `airport status` | Lists the tower's flights, what each holds, and the tower's queue (read-only from the server). |
| `airport check [--dry-run]` | Inspects this tower's terminals on the machine and settles confirmed-gone sessions. |
| `airport tickets` / `airport ticket <n>` | Lists the tickets / shows one with its log and notes. |
| `airport start <flight>` | Starts a flight whose session ended, in the same working copy. |
| `airport close <flight>` | Ends a flight and removes its working copy, keeping its branch. |
| `airport scratchpad` | Shows the controller's scratchpad. |
| `airport upgrade` | Releases are paused; prints how to update from a checkout. |
| `airport version` | Prints the installed build. |

All of them, with their output and refusals, are in [Commands](docs/commands.md).

## Upgrade, uninstall, problems

- Pull the repository and run `make airport` (`make airport SERVER=1` to rebuild `airport-server` as well), then type `/restart` in each controller while its input box is empty, and end each flight's omp and start the flight again with `airport start <flight>`. A session that is not restarted keeps running the files it started with. Already running an airport installed from a release? Follow [Switching from an older airport](docs/switching-from-an-older-airport.md) before running `make airport SERVER=1` (running plain `make airport` over a local-mode release install stops with `airport install: a server binary is needed: pass --server <path> (or run make airport SERVER=1)`).
- Uninstalling means removing the files the install wrote; the list is in [Install, upgrade and uninstall](docs/install-and-upgrade.md#uninstall).
- Questions and problems: open an issue at <https://github.com/btimothy-har/airport/issues>.

## Reading further

- [Switching from an older airport](docs/switching-from-an-older-airport.md): moving from a local-mode release to server mode, and when you can go back.
- [Towers](docs/towers.md): when a workspace gets one, and how it is restored on demand.
- [The controller](docs/controller.md) and [what it is told](docs/controller-updates.md).
- [Flights](docs/flights.md): how they start, where they work and how they end.
- [Tickets](docs/tickets.md) and [the ticket board](docs/ticket-board.md).
- [The scratchpad](docs/scratchpad.md), [extras](docs/extras.md) and [reporting a problem with the airport](docs/reporting.md).
- [Where files are kept](docs/where-files-are-kept.md).
- [Running the tests](docs/tests.md).
- [The documentation index](docs/README.md), with the words used.
