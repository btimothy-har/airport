# Where files are kept

What the install writes and where: Herdr's folder, the state folder with the airport's databases, the working copies, and omp's agent folder.

What the install writes is described here; the steps and the output are in [Install](install-and-upgrade.md#install).

The install copies everything it needs into the Herdr home (`~/.config/herdr-app`), lays the extras into omp's agent folder (see [Extras](extras.md)), and deletes the files of an earlier version under `<herdr home>/airport/`; nothing reads a checkout afterwards. From then on, starting Herdr is all it takes. It writes:

| What it writes | Where |
|---|---|
| The keeper mod | `<herdr home>/mods/airport/` |
| The ticket board mod | `<herdr home>/mods/airport-tickets/` |
| The airport's three keys (`cmd-shift-n`, `cmd-alt-n`, `cmd-shift-t`), when `layout:airport` is absent | `<herdr home>/keys.json` |
| The compiled program | `<herdr home>/airport/bin/airport` |
| The Rust server binary (when installed with `make airport SERVER=1`) | `<herdr home>/airport/bin/airport-server` |
| The `airport` wrapper, which unsets `AIRPORT_SERVER_URL` (and in local mode also `AIRPORT_SERVER_URL_FILE` and `AIRPORT_SERVER_HOME`), exports the Herdr home and the state folder (and `HC_SESSION`, `HC_SOCKET`, and in server mode `AIRPORT_SERVER_URL_FILE` and non-default `AIRPORT_SERVER_HOME`, when set) and the folders `bun`, `hc`, `herdr-app`, `git`, `omp`, `gh`, `yazi` and `lazygit` were found in, then starts the program; a terminal Herdr starts does not have your shell's `PATH` | `<herdr home>/airport/airport` |
| The `version` file, `<version> <commit>`, the last file an install writes: one that stopped short leaves none, and `airport upgrade` then asks for `--force` | `<herdr home>/airport/version` |
| The program's source files (the omp extension imports some), the ticket store, the controller's start script and prompt template, the controller's `coordinating-flights` and `thinking-with-the-user` skills (`prompts/commands/skills/<name>/SKILL.md`) and its five commands (`prompts/commands/commands/<name>.md`, with the manifest `prompts/commands/.claude-plugin/plugin.json`), the airport's own review unit, checker and adversary, which both roles load (the `flight-reviewer`, `flight-validator` and `devils-advocate` agents, `prompts/agents/<name>.md`, and the `flight-review` skill with its lens charters, `prompts/skills/flight-review/`), the `piloting`, `planning-flights`, `flightplan` and `writing-tests` skills both roles read (`prompts/skills/piloting/`, `prompts/skills/planning-flights/`, `prompts/skills/flightplan/`, `prompts/skills/writing-tests/`) and the flight plan engine with its steps and the view of a plan that `/flightplan` opens (`omp-session/flight/`), the flights' omp settings, the omp extension, the module that words the controller's standing rules and draws `/scratchpad`, the module that scrubs and posts a report, and the reporter's extension, prompt and omp settings | `<herdr home>/airport/` |
| The controller's prompt template (always) | `<herdr home>/airport/prompts/templates/CONTROLLER_TEMPLATE.md` |
| A flight's prompt template (always) | `<herdr home>/airport/prompts/templates/FLIGHT_TEMPLATE.md` |
| The `airport` layout | `<herdr home>/layouts/airport.json` |
| The link to the wrapper | `~/.local/bin/airport`, or `$XDG_BIN_HOME/airport` |
| State: each workspace's store, `airport.db` with every ticket, `scratchpad.db` with every controller's scratchpad (see [The scratchpad](scratchpad.md)), `deliveries.db` with the messages handed to flights' sessions and which sessions have armed their mailbox, `wake/` (one small file for each flight session, which the program touches to tell the session a message waits in `deliveries.db`) and `herdr-home` (the Herdr home the folder belongs to) | `~/.local/state/airport/`, or `AIRPORT_HOME`, else the folder under `XDG_STATE_HOME`, as they are when the install runs: the wrapper keeps that folder, so changing it means installing again, with the one line or `make airport`: `airport upgrade` runs under the wrapper and keeps it |
| Server state (when server mode is used): `airport.db`, `backups/`, `server.url`, `human-token`, `tokens/`, and `server.log` (written by the launchd agent) | `~/.local/state/airport-server/`, or `AIRPORT_SERVER_HOME`, else under `XDG_STATE_HOME`, as they are when `make airport SERVER=1` runs (a plain install keeps the earlier wrapper's `server.url` path) |
| The macOS launchd agent plist (when `airport server-agent on` is run) | `~/Library/LaunchAgents/com.btimothy-har.airport.server.plist` (overridable for testing only by setting `AIRPORT_SERVER_AGENT_LABEL`, `AIRPORT_SERVER_AGENT_DIR`, and `AIRPORT_SERVER_AGENT_LAUNCHCTL` together) |
| Launch turns, shared by every state folder of the user: `airport-launch.lock` (held while one flight's terminal is started) and `airport-launch-settled` (when the last launch's `hc run` finished; the next waits 5 s after it) | `~/.local/state`, whatever `XDG_STATE_HOME` or `AIRPORT_HOME` says, so airports started with other settings still take turns |
| A flight's working copy (a repository flight's own checkout, made by `flight new` and `flight start`, removed by `flight close` after it saved a patch of what was not committed) | `~/.airport/wt/<place>/<stamp>`, and beside it `<stamp>.patch` once a close saved one. The stamp is the local date and time followed by a UUID (see [Flights](flights.md)). |
| The extras, the manifest `airport-extras.json` of the files it laid, and `airport-extras.lock`, held while an install lays them (see [Extras](extras.md)) | omp's agent folder |

**Server database backups.** `airport-server backup <destination>` writes a consistent copy of the server database, whether or not the server is running. The copy has mode 0600, and the command refuses an existing destination.

While running, `airport-server serve` writes one copy per UTC date as `YYYY-MM-DD.db` (mode 0600) in `<server home>/backups/` (mode 0700). By default it checks once a day (`AIRPORT_BACKUP_INTERVAL_SECS=86400`) and keeps the newest seven daily copies (`AIRPORT_BACKUP_KEEP=7`). Set either variable to `0` to turn off automatic backups.

To restore a backup, stop the server. Move `airport.db` and any `airport.db-wal` and `airport.db-shm` files aside. Copy the chosen backup into place as `airport.db`, set its mode to 0600, and start the server again.

An agent folder that cannot be used never stops an install: it is said in a note and the extras are not laid.

The state folder is private to you (mode 0700) and belongs to one Herdr home; it cannot be inside `<herdr home>/airport/`, where an install deletes every file it did not write. A second Herdr home needs a state folder of its own: end the one line with `| AIRPORT_HOME=<its state folder> sh -s -- <folder>`, or run `make airport HERDR_HOME=<folder> AIRPORT_HOME=<its state folder>`.

- The ticket file's `PRAGMA user_version` is 3. A file of a higher version is refused, naming the file and its version: `airport.db has version <n>, which this airport does not read (it reads 3): restart this session if a newer airport is installed`. Any other version but 0 is refused with `airport.db has version <n>, which this airport does not read (it reads 3): give the airport a state folder of its own`. The scratchpad's and the deliveries' files are refused the same way, as `scratchpad.db` and `deliveries.db`, each reading 1.
