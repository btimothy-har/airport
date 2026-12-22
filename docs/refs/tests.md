# Tests and the scratch window

## The testing folder

- `testing/world.ts`: the scripted Herdr, herdr-core and omp for the tests, over real git.

- `testing/templates.ts`: what the tests that need the prompt templates share, since the checkout is read-only in the test image and has no built ones. `controllerTemplate()` reads the controller's template, the tracked file `prompts/templates/CONTROLLER_TEMPLATE.md`, and `builtTemplates()` runs `build.ts` once per process and answers the flight template.

- `testing/provider.ts`: `standInProvider(script, plain)`, with `partsOf(message)` (a message's parts, none for a plain-string content) and `resultText(part)` (a tool result's text, sent as a string or as blocks) for reading what it records, a stand-in for the Anthropic API on a port of its own for a real omp in a test: each request with tools gets the next scripted tool call or text (`script` is a list whose last entry repeats, or a function of the request that may wait), the others (omp's title model) get `plain`, and every request is kept.
- `testing/cli-spec.ts` and `testing/herdr-shim.ts`: black-box subprocess test harness for the Rust `airport` binary (`AIRPORT_RUST_CLI_BIN`, defaulting to `target/debug/airport`). Each fixture runs a loopback bridge over `World` (`testing/world.ts`) with executable `hc` and `herdr-app` shims on `PATH` (failing the test hard on unexpected commands), an isolated scratch git repository, and optionally a real scratch `airport-server` (`testing/server.ts`).

## Tests

- `image=$(make -s image) && podman run --rm -v "$PWD":/repo:ro "$image" bun test <folder or file>` runs less than `make check` (`bun test` alone runs everything): the tests of one area (`core/tests`, `omp-session/tests`, `herdr-views/tests`, `prompts/tests`, or `extras/tests`) or one file.
- `server/tests/` exercises the airport server's HTTP API and SQLite persistence (tickets, plans, scratchpad, deliveries, presence, places, message board, auth, and backup) against a real scratch `airport-server` through `testing/server.ts`.
- `omp-session/tests/` tests `omp-session/shared/`, `omp-session/controller/`, and `omp-session/flight/` through `testing/extension-rig.ts` (the offline unit tests run in `make check`; the server-backed tests, `server-omp.test.ts`, and `flight-plan.test.ts` run natively under `make server-check` and CI's `server-test` job).
- `cli/tests/` holds the black-box behaviour specs built on `testing/cli-spec.ts`, and `extras/tests/extras-omp.test.ts` verifies the laid extras through the built Rust `airport install` against pinned `omp`; both run natively under `make server-check` and CI's `server-test` job.
- `crates/machine/tests/` tests `airport-machine`'s Herdr core connection and terminal actions against a scripted Unix-socket stand-in (`stand_in.rs`, `stand_in_actions.rs`) and, natively when `hc` is on `PATH`, against an isolated real scratch `herdr-core` with its own `HOME` and `XDG_*` folders (`scratch_herdr.rs`); without `hc` (such as on CI runners) the scratch test skips cleanly unless `AIRPORT_REQUIRE_HERDR=1` is set. `server/src/machine/checker_live_tests.rs` runs the screenless checker end-to-end against a scratch `herdr-core`, the pinned `omp` in `server/target/omp`, and an in-process Anthropic SSE stand-in, skipping cleanly when `hc` or the pinned `omp` is absent unless `AIRPORT_REQUIRE_HERDR=1` is set.
- The mod and everything that needs a real window are checked on the host, in a scratch window.

## The scratch window

A second Herdr with its own herdr-core, so nothing reaches your own window.

- **First rule — empty environment and scratch `HOME`:** Start the scratch `herdr-core`, the scratch Herdr app, and every scratch command through `env -i` (passing only the listed variables) with a scratch `HOME=$r/home`, before the first session is started: a real `HOME` (or inherited host variables) puts the host's `omp`, shell startup files, and provider settings in front of the scratch ones. Before opening any session, verify in that clean environment which `omp` resolves (`which omp && omp --version`) and which provider URL it has (`ANTHROPIC_BASE_URL` / `$r/omp/models.yml`), and confirm `herdr-app ls` and `hc ls --all` are empty and `hc server status` shows a distinct core id.

```sh
r=$(mktemp -d /tmp/apc.XXXX)                 # short: a socket path over 103 bytes is refused
mkdir -p $r/home $r/app $r/omp $r/cfg $r/bin $r/tmp $r/state $r/config $r/data $r/run $r/cache
printf '{"frame.welcomed":"finished"}' > $r/app/shared.json
printf 'setupVersion: 2\nstartup:\n  setupWizard: false\nworktree:\n  base: %s/wt\n' $r > $r/omp/config.yml
# Run hc, Herdr, and make airport through env -i with only these variables (plus PATH with the pinned omp first):
env -i "PATH=$PATH" HOME=$r/home SHELL=/bin/zsh TMPDIR=$r/tmp \
       HC_SESSION=apc XDG_STATE_HOME=$r/state XDG_CONFIG_HOME=$r/config XDG_DATA_HOME=$r/data \
       XDG_RUNTIME_DIR=$r/run XDG_CACHE_HOME=$r/cache HERDR_APP_HOME=$r/app XDG_BIN_HOME=$r/bin \
       PI_CODING_AGENT_DIR=$r/omp PI_CONFIG_DIR=$r/cfg ANTHROPIC_API_KEY=placeholder-no-requests-are-sent \
       hc server start
# Start /path/to/Herdr.app/Contents/MacOS/Herdr & and `make -o template airport HERDR_HOME=$r/app` with the same env -i wrapper.
```

- Start the core before the app and from that `env -i` environment: terminals inherit its environment. The two omp variables give every controller and flight an omp with no credentials, so nothing is spent (a turn fails at once with a 401), or point `ANTHROPIC_BASE_URL` at a local stand-in provider. `startup.setupWizard: false` keeps a flight's first start from stopping at omp's setup screen. `worktree.base` keeps flight worktrees out of your own `~/.omp/wt`; for a run with your real omp settings, export `OMP_WORKTREE_DIR=$r/wt` before the core starts instead.
- `PI_CONFIG_DIR` (an absolute path; a relative one is taken under your home) keeps the omp plugins you installed (`~/.omp/plugins`) out of the scratch omp: without it their skills would sit beside the extras and every count of what a session lists would be doubled. With it, `omp plugin list` there says `No plugins installed`.
- `XDG_BIN_HOME` and `TMPDIR` keep an install test off your own machine: without them the install links your `~/.local/bin/airport`, and the install's temporary folders (`airport-install-*`) land in your temp folder. The install lays the extras into `$r/omp` (`PI_CODING_AGENT_DIR`).
- `make airport` there would run podman with the moved `XDG_*` folders. Run `make template` in a shell with none of the scratch variables first, then `make -o template airport HERDR_HOME=$r/app SERVER=1` in the scratch one.
- Any `hc` command there starts a scratch core when none runs, the keeper's included; quit the window before restarting the core.
- To rehearse the airport server in the scratch window without touching the real server home, default port (`7420`), `~/Library/LaunchAgents`, or real `launchctl`:
  1. Create a stub `launchctl` script that logs its arguments and tracks loaded state in `$r/launchctl.loaded`, and export scratch server and all three agent overrides in the scratch shell (never invoke real `launchctl` in a rehearsal):
     `printf '#!/bin/sh\necho "$*" >> %s/launchctl.log\ncase "$1" in\n  bootstrap) touch %s/launchctl.loaded ;;\n  bootout) rm -f %s/launchctl.loaded ;;\n  print) [ -f %s/launchctl.loaded ] || exit 113 ;;\nesac\n' "$r" "$r" "$r" "$r" > "$r/stub-launchctl" && chmod 755 "$r/stub-launchctl"`
     `export AIRPORT_SERVER_HOME=$r/server AIRPORT_BIND=127.0.0.1:0 AIRPORT_SERVER_AGENT_LABEL=com.btimothy-har.airport.server.scratch AIRPORT_SERVER_AGENT_DIR=$r/agents AIRPORT_SERVER_AGENT_LAUNCHCTL=$r/stub-launchctl`
  2. Install with the server (after running `make template` in a clean shell):
     `make -o template airport HERDR_HOME=$r/app SERVER=1`
  3. Rehearse the login agent commands against the stub first (while no server is running outside launchd): `$r/app/airport/airport server-agent on`, `status`, `off`, and inspect `$r/launchctl.log`. Then start the server directly on a free loopback port (`AIRPORT_SERVER_HOME=$r/server AIRPORT_BIND=127.0.0.1:0 $r/app/airport/bin/airport-server serve &`); because `AIRPORT_BIND=127.0.0.1:0` writes the chosen port to `$r/server/server.url`, the default port is never taken.
  4. To stop and verify nothing is left before cleaning `$r`: run `$r/app/airport/airport server-agent off` (if the agent plist exists), stop any background `airport-server` process, confirm `AIRPORT_SERVER_HOME=$r/server $r/app/airport/bin/airport-server status` exits non-zero, and check `pgrep -fl "$r/app/airport/bin/airport-server"` is empty. To rehearse updating an existing server install without rebuilding the server binary, run `make -o template airport HERDR_HOME=$r/app`.
- To finish: `herdr-app do app.quit`, then wait for the Herdr process itself to end (`wait`, when it was started with `&`): its socket closes earlier. Then `hc server stop` after comparing `hc server status` with the core id you noted. Then look with `pgrep -fl $r`, not with `hc`: twice a core was running again seconds after the stop, with the tabs' terminals back as shells, each time before the Herdr process had ended. A core launchd started again (`hc --hc-launchd /tmp/hc-launchd-…/ready`) does not name `$r` in its command, though its holder (`herdr-core hold --socket $r/run/…`) does. Find the core with `lsof -p <pid> | grep $r` for each `pgrep -f hc-launchd`, and the holder with `pgrep -fl $r`; then `kill <core pid> <holder pid>`. Nothing came back after that kill (checked at 4 s and 12 s); repeat `pgrep -fl $r` until it is empty. Never stop a core that holds none of `$r`'s files: your own core is an `hc --hc-launchd` too. Remove `$r` last.
- Run all of this in a shell of its own and close it afterwards. While the variables are exported every `hc` in that shell goes to the scratch core, and a plain `hc` after `$r` is gone starts a stray core under it. The shells of the scratch window share your home, so they add lines to your shell's history file unless `HISTFILE` points elsewhere.
