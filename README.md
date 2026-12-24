# Airport

> **Airport is frozen.** [Boathouse](https://github.com/btimothy-har/boathouse) replaces it and is being built now. Until Boathouse launches, airport takes only fixes for lost work, lost messages, or agents that can't start, and no fix changes the database format. The frozen version is commit `0631dae`.

The airport is for people who run several coding agents at once and want one of them to coordinate the rest. It extends Herdr (a terminal workspace manager): where you ask for it, a workspace gets a `tower` tab with a controller agent. You tell the controller what you want. It writes the work down as tickets and hands them to flights, agents that each work in a copy of your repository of their own.

- **Controller**: the agent that coordinates a tower. It does not do the work itself.
- **Flight**: an agent that works one assigned scope in a working copy of its own, on its own branch.
- **Ticket**: the written record of a piece of work, stored on `airport-server` and shared by the agents and the airport.

## What you need

On `PATH`:

- [Herdr](https://github.com/herdrdev/herdr-app) 0.1.16 or newer, running (it provides `herdr-app` and `hc`; it is never installed for you).
- `omp` ([oh-my-pi](https://github.com/can1357/oh-my-pi), the npm package `@oh-my-pi/pi-coding-agent`), the coding agent every controller and flight runs. Nothing checks its version; the airport is tested with omp 19.7.1 and relies on omp's isolated subagents (`task.isolation.enabled`, turned on for airport sessions by the role launch settings without modifying your own config).
- [bun](https://bun.sh), which omp runs on, and [git](https://git-scm.com).
- `make`, the Rust toolchain specified in [`rust-toolchain.toml`](rust-toolchain.toml), and `podman` (or another container runtime set via `CONTAINER`) to build and install from a checkout.
- A POSIX login shell such as zsh or bash (not fish).
- `gh`, logged in, only if you want the controller to check pull requests.

Releases are currently paused. For a first install, open Herdr and run from a checkout of this repository:

```sh
make airport SERVER=1
```

On macOS, run `airport server-agent on` to start the server and enable it at login.

[Install and uninstall](docs/install.md) has the output, the options and what is written where.

## A first session

1. In Herdr, press `cmd-shift-n`. A folder chooser opens (yazi); pick a git repository that has at least one commit. A new workspace opens on it with its `tower` tab. (`cmd-n` is Herdr's own and makes a plain workspace without one; `cmd-alt-t` or `airport open tower` gives the workspace you are in a tower.)
2. The controller sits at the top and waits for you, though an unread-update notice can also start a turn. Tell it what you want, for example: "The login page loses the user's draft on a failed submit; find out why and fix it."
3. The controller works out the task with you, then files it as a ticket and starts a flight for it. The flight appears nested under the controller in Herdr's agents list and works in its own copy of the repository, under `~/.airport/wt/`.
4. The flight reports back through its ticket, usually with a draft pull request. The controller tells you what needs your decision; it merges nothing without your yes.
5. Ask the controller to list or read tickets (and type `/scratchpad` in the controller's session to view its scratchpad).

When a flight is finished, ask the controller to close it (`flight close`). The flight disappears from the open-flight list, but its record stays. When removing its working copy, the airport saves uncommitted work as a patch if there is any; it deletes no branch.

## Commands

You run these in a terminal of your own (the controller runs the rest through its tools):

| Command | What it does |
|---|---|
| `airport open tower` | Gives the workspace you are in a tower, or puts a closed tab or pane back. |
| `airport version` | Prints the installed build. |

All of them, with their output and refusals, are in [Commands](docs/commands.md).

## Reinstall, uninstall, problems

- Pull the repository and run `make airport` (`make airport SERVER=1` to rebuild `airport-server` as well), then type `/restart` in each controller while its input box is empty, and end each flight's omp and have the controller start it again (`flight start`). A session that is not restarted keeps running the files it started with.
- If the server refuses a store made by another build, move the store and its person token aside to start fresh; see [A store made by another build](docs/install.md#a-store-made-by-another-build).
- Uninstalling means removing the files the install wrote; the list is in [Install and uninstall](docs/install.md#uninstall).
- Questions and problems: open an issue at <https://github.com/btimothy-har/airport/issues>.

## Reading further

- [Towers](docs/towers.md): when a workspace gets one, and how it is restored on demand.
- [The controller](docs/controller.md) and [what it is told](docs/controller-updates.md).
- [Flights](docs/flights.md): how they start, where they work and how they end.
- [Tickets](docs/tickets.md).
- [The scratchpad](docs/scratchpad.md), [extras](docs/extras.md) and [reporting a problem with the airport](docs/reporting.md).
- [Where files are kept](docs/where-files-are-kept.md).
- [Running the tests](docs/tests.md).
- [The documentation index](docs/README.md), with the words used.
