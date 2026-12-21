# airport: working on this extension

A Herdr extension, not an omp plugin. Four parts: `airport-server` (the HTTP server that owns flight operations and records, tickets, message board persistence, scratchpads, deliveries, and flight plans), the `airport` CLI (local entry points for opening towers and views, managing places, install, and `server-agent`), a small Herdr key-bridge mod that forwards airport keys to `airport open` (no timer), and one omp extension that every controller and flight is started with; a flight also loads the flight plan engine (`omp-session/flight/`), a second extension. The CLI and the extensions talk to `airport-server` over HTTP. What it does and how to install it: [README.md](README.md), with the reference in [docs/](docs/README.md).

This file is a map. The detail is in [docs/refs/](docs/refs/README.md): read the file there that covers what you change before you change it, and keep it true in the same change.

## Folders

`core/` holds what the TypeScript extensions share: `core/store/` the shared types, limits, and server-mapping helpers (for tickets, scratchpad, deliveries, and flight plans), `core/host/` the injected `Run`, server environment helpers, the build record, and the templates' paths, and `core/format/` the formatters and words the extensions share. `omp-session/` holds what runs inside omp (the extensions, the flight plan engine and the reporter), `herdr-views/` the Herdr mods, `prompts/` the controller's and the flight's prompt templates and the plugin roots omp reads, `testing/` the scripted Herdr, herdr-core and omp and the stand-in provider that the tests share, and `extras/` the units the install lays into omp's agent folder, each with a README.md of its own. `core/` and `omp-session/` are the TypeScript areas (`omp-session/` may import `core/`); nothing else in the repository is imported, but for `testing/`, which the tests import. Each area but `testing/` keeps its tests in a `tests/` folder of its own that mirrors the area's subfolders. `imports.test.ts` at the root checks that every test sits so, and the import boundaries. Paths are relative to the repository's root.

The Rust HTTP server, shared wire types, machine library, and Rust CLI live in a root Cargo workspace (`Cargo.toml`): `contract/` holds the HTTP interface description (`contract/openapi.json`, reviewed like code), `client/` holds the TypeScript client and generated types (`client/schema.d.ts`, regenerated from `contract/openapi.json`), `crates/protocol/` holds the shared wire types (`airport-protocol`, wire types only) used by both Rust binaries, `crates/machine/` holds the local machine library (`airport-machine`: live connection to Herdr core's event feed, reconnect, terminal labels and terminal actions, host env/clock seams, text sanitizers, the subprocess runner, git working copies, and local omp transcript readers; never depends on `airport-server` or SQLite), `server/` holds the Rust server (`server/src/<area>/` with one folder per area owning its `contract.rs`, `store.rs`, and `routes.rs`, shared database/events/OpenAPI assembly at `server/src/`, and `server/tests/` driving the built binary over HTTP), and `cli/` holds the Rust `airport` command (`cli/src/` and `cli/tests/`, which includes the shared black-box behaviour specs built on `testing/cli-spec.ts`). The omp extensions and web app use `client/`, never the server's code or database. The Rust CLI reaches the server only over HTTP using `crates/protocol/` (never the `airport-server` crate or the database). The server owns flight operations (`server/src/machine/`), tower and flight records (`server/src/agents/`), tickets (`server/src/tickets/`), and message board persistence (`server/src/message_board/`).

## Checks

- `make typecheck` typechecks in the test container.
- `make check` runs every TypeScript/container test (about four minutes); `make -s image` prints the image's id.
- `make server-check` runs Rust workspace formatting, clippy, unit tests, `contract/openapi.json` and `client/schema.d.ts` freshness checks, builds `airport-server` and `airport`, installs the pinned `omp` from `ci/package.json` into `server/target/omp`, and runs `server/tests/`, `client/tests/`, `cli/tests/`, the server-backed `omp-session/` tests (the offline ones run in `make check`), including live-omp `omp-session/tests/shared/server-omp.test.ts` and `omp-session/tests/flight/flight-plan.test.ts`, and `extras/tests/extras-omp.test.ts` natively on the host.
- `make typecheck check server-check` runs everything.
- `image=$(make -s image) && podman run --rm -v "$PWD":/repo:ro "$image" bun test <folder or file>` runs less: one area's tests (`core/tests`, `omp-session/tests`, `herdr-views/tests`, `prompts/tests`, `extras/tests`, or one unit's under `extras/tests/<unit>`) or one file.
- `make airport SERVER=1` is the first install from this checkout; `make airport` updates an existing server install without rebuilding the server. [docs/refs/tests.md](docs/refs/tests.md) describes the scratch Herdr window.

## Rules for every change

- Follow the conventions the code around it already uses; `imports.test.ts` at the root checks the import boundaries above and that every test sits in its area's `tests/` folder.
- The mods in `herdr-views/` hold no rules. Anything that decides goes in the program, where tests reach it.
- A schema change raises its file's `PRAGMA user_version`.
- No text a session wrote reaches a model outside the tools that mark it as agents' text ([docs/refs/rules-omp-half.md](docs/refs/rules-omp-half.md)).
- Releases are paused: no change creates an `airport-v*` tag or GitHub release ([docs/refs/releasing.md](docs/refs/releasing.md)).
- Nothing in the code merges, pushes, rebases or deletes a branch for a person.
- No test reads this file or `docs/refs/`, and the install ships neither.

## Where to read more

| Before you change | Read |
|---|---|
| shared types and server-mapping helpers, `core/host/`, `core/format/` | [docs/refs/layout-core.md](docs/refs/layout-core.md) |
| flight and tower machine operations | [`server/src/machine/`](server/src/machine/) |
| tower, flight, and session records | [`server/src/agents/`](server/src/agents/) |
| message board data and routes | [`server/src/message_board/`](server/src/message_board/) |
| `airport` CLI entry points (`open`, `tower`, `place`, `install`, `server-agent`, `version`) | [`cli/src/`](cli/src/) |
| checkout install, server login agent, extras | [docs/refs/layout-install.md](docs/refs/layout-install.md) |
| the omp extensions, the flight plan engine, the reporter | [docs/refs/layout-omp-session.md](docs/refs/layout-omp-session.md) |
| a role prompt, the template builder, a skill or agent | [docs/refs/layout-prompts.md](docs/refs/layout-prompts.md) |
| names, environment variables, the tools the halves share, assigning and claiming | [docs/refs/how-the-halves-meet.md](docs/refs/how-the-halves-meet.md) |
| the Herdr key bridge, folder claims, when a workspace gets a tower | [docs/refs/rules-tower.md](docs/refs/rules-tower.md) |
| sessions, claims, launches, closing, how a flight is started and ended | [docs/refs/rules-flights.md](docs/refs/rules-flights.md) |
| how a working copy is made or removed | [docs/refs/rules-working-copies.md](docs/refs/rules-working-copies.md) |
| the ticket store or how tickets are read | [docs/refs/rules-tickets.md](docs/refs/rules-tickets.md) |
| the scratchpad | [docs/refs/rules-scratchpad.md](docs/refs/rules-scratchpad.md) |
| how a message reaches a session | [docs/refs/rules-delivery.md](docs/refs/rules-delivery.md) |
| what an extension shows a model, subagents, the reporter | [docs/refs/rules-omp-half.md](docs/refs/rules-omp-half.md) |
| the scrub of reports | [docs/refs/rules-scrub.md](docs/refs/rules-scrub.md) |
| a lock, a time limit or the order of an operation's steps | [docs/refs/invariants.md](docs/refs/invariants.md) |
| paths, `hc read`, registering a session | [docs/refs/traps.md](docs/refs/traps.md) |
| a release | [docs/refs/releasing.md](docs/refs/releasing.md) |
| tests, the scratch Herdr window | [docs/refs/tests.md](docs/refs/tests.md) |
| anything that relies on how Herdr, hc, yazi or lazygit behave | [docs/refs/observed/herdr.md](docs/refs/observed/herdr.md) |
| anything that relies on how omp behaves | [docs/refs/observed/omp.md](docs/refs/observed/omp.md) |

Usage, commands and what the airport prints are in [README.md](README.md) and [docs/](docs/README.md).
