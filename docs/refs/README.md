# Reference for working on the airport

`AGENTS.md` at the root is the map; these files hold the detail. Each file is one topic. Read the one that covers what you change before you change it, and keep it true in the same change.

## Layout: what each file does

| File | Read it before changing |
|---|---|
| [layout-core.md](layout-core.md) | shared types and server-mapping helpers, `core/host/`, `core/format/` |
| [`server/src/machine/`](../../server/src/machine/) | flight and tower machine operations (opening towers, launching/closing/parking flights, assigning, messaging) |
| [`server/src/agents/`](../../server/src/agents/) | tower, flight, and session records |
| [`server/src/message_board/`](../../server/src/message_board/) | message board data and routes |
| [`cli/src/`](../../cli/src/) | `airport` CLI entry points (`open`, `tower`, `place`, `install`, `server-agent`, `version`) |
| [`crates/machine/src/`](../../crates/machine/src/) | Herdr core connection, host env/clock seams, text sanitizers, subprocess runner, git working copies, local omp transcript readers |
| [layout-install.md](layout-install.md) | checkout install, server login agent, extras |
| [layout-omp-session.md](layout-omp-session.md) | the omp extensions, the flight plan engine, the reporter |
| [layout-prompts.md](layout-prompts.md) | the role prompts and their builder, the plugin roots, skills and agents |
| [tests.md](tests.md) | how the tests are run, the helpers under `testing/`, the scratch Herdr window |

## Rules that must hold

| File | Read it before changing |
|---|---|
| [how-the-halves-meet.md](how-the-halves-meet.md) | names, environment, the mark, the `flight`, `ticket` and `report` tools, assigning and claiming |
| [rules-tower.md](rules-tower.md) | the Herdr key bridge, locks, when a workspace gets a tower |
| [rules-flights.md](rules-flights.md) | session states, claims and releases, launches, a flight's name, closing, delivery and killing |
| [rules-working-copies.md](rules-working-copies.md) | how a flight's working copy is made and removed |
| [rules-tickets.md](rules-tickets.md) | reading tickets, the ticket store |
| [rules-scratchpad.md](rules-scratchpad.md) | the controller's scratchpad |
| [rules-delivery.md](rules-delivery.md) | how a message reaches a session |
| [rules-omp-half.md](rules-omp-half.md) | what an extension may show a model, subagents, the reporter, the report switch |
| [rules-scrub.md](rules-scrub.md) | the scrub and the refusal of secret-shaped text |
| [invariants.md](invariants.md) | locks, time limits, the order of an operation's steps, the poll |
| [traps.md](traps.md) | paths, `hc read`, registering a session |
| [releasing.md](releasing.md) | why releases are paused |

## Observed behaviour of other programs

[observed/herdr.md](observed/herdr.md) and [observed/omp.md](observed/omp.md) record what was seen of Herdr, `hc`, yazi, lazygit and omp, on the versions they name. Read them before relying on, or changing code for, how those programs behave.

## Sections named in bold

The text refers to a section by its bold name, for example "see **Delivery and killing**". Where each one is:

| Section | File |
|---|---|
| Mod and tower | rules-tower.md |
| Flights and claims, Launches take turns, Delivery and killing, A flight's name | rules-flights.md |
| Working copies | rules-working-copies.md |
| Reading tickets, The ticket store | rules-tickets.md |
| The scratchpad | rules-scratchpad.md |
| Delivering a message | rules-delivery.md |
| The omp half, The report switch | rules-omp-half.md |
| The scrub | rules-scrub.md |
| The mark, Assigning and claiming, The `report` tool | how-the-halves-meet.md |
| Herdr facts | observed/herdr.md |
| omp facts, The `/scratchpad` view | observed/omp.md |
| Releasing | releasing.md |
