# Where files are kept

What the install writes and where: Herdr's folder, the state folder, the working copies, and omp's agent folder.

What the install writes is described here; the steps and the output are in [Install](install.md#install).

The checkout install copies everything it needs into the Herdr home (`~/.config/herdr-app` by default), lays the extras into omp's agent folder (see [Extras](extras.md)), and removes files under `<herdr home>/airport/` that the install no longer uses. The installed airport does not need the checkout to run, but it does need a running server. The install writes:

| What it writes | Where |
|---|---|
| The keeper mod (key bridge) | `<herdr home>/mods/airport/` |
| The airport's three keys (`cmd-shift-n`, `cmd-alt-n`, `cmd-alt-t`), when `layout:airport` is absent | `<herdr home>/keys.json` |
| The Rust CLI binary | `<herdr home>/airport/bin/airport` |
| The Rust server binary (written by `make airport SERVER=1`, kept by a plain `make airport` or `make airport SERVER=0`) | `<herdr home>/airport/bin/airport-server` |
| The `server-version` file, `<version> <commit>` of the airport build that laid `bin/airport-server` (written and kept along with the binary) | `<herdr home>/airport/server-version` |
| The `airport` wrapper: unsets `AIRPORT_SERVER_URL`, exports the Herdr home, state folder and `AIRPORT_SERVER_URL_FILE`, and exports `HC_SESSION`, `HC_SOCKET` and a non-default `AIRPORT_SERVER_HOME` as applicable. It adds the directories of tools found at install time to `PATH` and runs `bin/airport`. | `<herdr home>/airport/airport` |
| The `version` file, `<version> <commit>`, written at the end of the install | `<herdr home>/airport/version` |
| The TypeScript client and shared modules used by the omp extensions, the extensions themselves, and the prompts and their skills, commands, and agents | `<herdr home>/airport/client/`, `<herdr home>/airport/core/`, `<herdr home>/airport/omp-session/`, and `<herdr home>/airport/prompts/` |
| The controller's prompt template (always) | `<herdr home>/airport/prompts/templates/CONTROLLER_TEMPLATE.md` |
| A flight's prompt template (always) | `<herdr home>/airport/prompts/templates/FLIGHT_TEMPLATE.md` |
| The `airport` layout | `<herdr home>/layouts/airport.json` |
| The link to the wrapper | `~/.local/bin/airport`, or `$XDG_BIN_HOME/airport` |
| Session state: workspace files under `spaces/`, including rendered role prompts and controller sessions, and `herdr-home` (the Herdr home the folder belongs to) | `AIRPORT_HOME`, else `$XDG_STATE_HOME/airport`, else `~/.local/state/airport/`, resolved when the install runs and recorded in the wrapper. Pass your custom `AIRPORT_HOME` each time you run `make airport`. |
| Server state: `airport.db`, `backups/`, `server.url`, `tokens/`, `requests.log.YYYY-MM-DD` (daily UTC request logs, newest 7 kept by default via `AIRPORT_LOG_MAX_DAYS`; see the [server README](../server/README.md)), and `server.log` (written by the launchd agent) | `AIRPORT_SERVER_HOME`, else `$XDG_STATE_HOME/airport-server`, else `~/.local/state/airport-server/`, resolved when `make airport SERVER=1` runs. A plain install keeps the earlier wrapper's `server.url` path. |
| The files of flight plan checks, in `plan-checks/` (mode `0700`): each look's two patches (`p<plan>-<step>-l<look>.patch` and `…-whole.patch`, which may be overwritten by a retry), removed when the plan completes or ends, and a folder for each try (`p<plan>-<step>-l<look>-a<attempt>/check-<id>/`) with the checker's prompt, report form and result, which may be cleaned up once the checker is known to have ended even after a failed or cancelled try with no usable result. On startup recovery the server takes up current checks and sweeps other artifacts once Herdr is reachable. | `<server home>/plan-checks/` |
| The host human token (`human-token`, mode `0600` in a `0700` folder) | `$AIRPORT_ADMIN_TOKEN_FILE`, else `$XDG_CONFIG_HOME/airport/human-token`, else `~/.config/airport/human-token` |
| The macOS launchd agent plist (when `airport server-agent on` is run) | `~/Library/LaunchAgents/com.btimothy-har.airport.server.plist` (overridable for testing only by setting `AIRPORT_SERVER_AGENT_LABEL`, `AIRPORT_SERVER_AGENT_DIR`, and `AIRPORT_SERVER_AGENT_LAUNCHCTL` together) |
| A flight's working copy (a repository flight's own checkout, made by `flight new` and `flight start`, removed by `flight close` after it saved a patch of what was not committed) | `~/.airport/wt/<place>/<stamp>`, and beside it `<stamp>.patch` once a close saved one. The stamp is the local date and time followed by a UUID (see [Flights](flights.md)). |
| A tower's controller checkout (a detached linked worktree at the default branch, made when the tower opens; nothing removes it — remove by hand with `git worktree remove`) | `~/.airport/wt/<place>/controller-<tower id>` (or `<worktree folder>/controller-<tower id>` when `airport place` sets one) |
| The extras, the manifest `airport-extras.json` of the files it laid, and `airport-extras.lock`, held while an install lays them (see [Extras](extras.md)) | omp's agent folder |

**Reinstalling.** See [Reinstall](install.md#reinstall) in [Install and uninstall](install.md).

**Server database backups.** `<herdr home>/airport/bin/airport-server backup <destination>` writes a consistent copy of the server database (`AIRPORT_SERVER_DB_PATH`, else `<server home>/airport.db`), whether or not the server is running. The copy has mode 0600, and the command refuses an existing destination or stale SQLite sidecars beside it; `<destination>` must reside on a filesystem that supports hard links. If the source database was left with an unmerged WAL after a crash, running `backup` recovers and merges that WAL into the source database (no data is lost). `server.lock` guards `<server home>`, not the database file: never point two server homes at the same `AIRPORT_SERVER_DB_PATH`.

While running, `airport-server serve` checks hourly while awake and writes one copy per UTC date as `YYYY-MM-DD.db` (mode 0600) in `<server home>/backups/` (mode 0700), keeping the newest seven daily copies by default (`AIRPORT_BACKUP_KEEP=7`; set to `0` to turn off automatic backups; `AIRPORT_BACKUP_NOW_SECS` fixes the date for testing only). These environment variables apply to a hand-started `airport-server serve`; the macOS login agent (`airport server-agent on`) uses the defaults. A failed daily backup never stops the server and logs one line (`airport-server backup: <reason>`) to stderr (`<server home>/server.log` under the login agent).

To restore a backup, stop the server. Move `<server home>/airport.db` (or the `AIRPORT_SERVER_DB_PATH` file if set) and any `-wal` and `-shm` sidecars aside, copy the chosen backup into place with mode 0600, and start the server again. Restoring returns tickets, flights, and tokens to the backup's state: restart any sessions started after the backup, and revoke again (`DELETE /api/v1/tokens/{id}`) any token revoked or one-time link used since the backup.

An agent folder that cannot be used never stops an install: it is said in a note and the extras are not laid.

The state folder is private to you (mode 0700) and belongs to one Herdr home; it cannot be inside `<herdr home>/airport/`, where the install sweeps files it does not need. A second Herdr home needs a state folder of its own: run `make airport SERVER=1 HERDR_HOME=<folder> AIRPORT_HOME=<its state folder>` for its first install.
