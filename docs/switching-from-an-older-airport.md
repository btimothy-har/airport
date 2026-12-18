# Switching from an older airport

How to move from a local-mode airport (SQLite files in `~/.local/state/airport`) to the Rust server (`airport-server`) with the installed program in server mode, how to verify the switch, and how to go back.

Every path below uses the defaults (`~/.config/herdr-app` for Herdr, `~/.local/state/airport` for the older airport's state, and `~/.local/state/airport-server` for the server's home). If you use custom paths (`HERDR_HOME`, `AIRPORT_HOME`, or `AIRPORT_SERVER_HOME`), substitute them consistently in every step.

## Before you start

### What is kept and what is left behind

| Kept by migration | Not imported |
|---|---|
| Tickets in `new`, `ready`, `done`, and `closed` states | Claimed tickets (must be drained before copying; migration refuses them) |
| Ticket history (notes and log entries replayed as updates), labels, waits, and parent links | Running or closed flights, sessions, and working-copy records |
| Controller scratchpad entries (standing and struck) | Active and held flight plans |
| Towers (from `spaces/<id>/store.json`) and watch settings | Pending delivery rows and unread cursors |
| Finished flight plans (`complete` and `ended`) | Pending legacy ticket hand-overs (listed in the proof so you can reassign them) |

- **Folder places:** Legacy repository keys (`<path>/.git`, `folder:<path>`, and tower snapshot keys) are rewritten to canonical absolute POSIX folder paths.
- **Older databases are never written:** The copy script, the importer, and the server never write to the older airport's databases (`airport.db`, `scratchpad.db`) or legacy tower snapshots (`spaces/<id>/store.json`) under `~/.local/state/airport` (in server mode the program still stores rendered role prompt files and session files under `AIRPORT_HOME`). Going back to local mode returns to the exact state at the copy, and any work done in server mode after the switch is lost.
- **Prerequisites:** Unix (`airport server-agent` is macOS only), `sqlite3` on `PATH`, a checkout of this repository with `make`, `cargo`, `bun`, and your container runtime (`podman` by default, for `make template`), and Herdr open.

## 1. Drain the older airport

Migration refuses any copy that still has a claimed ticket, with no override. Because `airport.db` and `scratchpad.db` are backed up separately, every legacy writer must be quiet while you take the final copy.

1. In every tower, wrap up or let go of every flight (`airport close <flight>` puts claimed tickets back into the queue) and read any unread pilot messages.
2. End every running controller and flight session, and close any open ticket board tabs so nothing writes to the older state folder.
3. Check that zero tickets are claimed across the entire older database (read-only):

```sh
sqlite3 -readonly "${AIRPORT_HOME:-$HOME/.local/state/airport}/airport.db" \
  "SELECT id, repo, holder FROM tickets WHERE state = 'claimed' ORDER BY id;"
```

**Expected:** No output (0 rows).

**If any rows appear:** Open the listed tower in the older airport, finish or release those tickets, stop writers again, and re-run the query until it returns nothing.

## 2. Copy the older state and migrate

Run these commands from the root of this repository checkout. Build `airport-server` first so you can copy and migrate before changing your installed Herdr airport.

### Take a private backup copy

Pick a new, unused path for `$COPY` outside both the older state folder and the server home (its parent directory must already exist):

```sh
LEGACY_HOME="${AIRPORT_HOME:-$HOME/.local/state/airport}"
COPY="$HOME/airport-migration-copy-$(date +%Y%m%d-%H%M%S)"
bin/airport-migration-copy "$LEGACY_HOME" "$COPY"
```

**Expected:**
- Stderr warns to finish or let go of flights and stop writers before copying, and not to use bare `airport` for migration.
- Stdout prints the resolved copy path and `"$SERVER_BIN" migrate --from <copy>`, and exits `0`.
- `$COPY` has mode `0700` and contains `airport.db`, `scratchpad.db`, `spaces/`, any `reports`/`no-reports` markers, and `.airport-import-copy`.

**If it fails:** The script names the failed step and exits non-zero without writing `.airport-import-copy`. Do not reuse the partial directory—fix the reported cause and re-run with a fresh, unused `$COPY` path.

### Build the server and run `migrate`

Import **before** starting `airport-server` (keep both the server and `airport server-agent` off until `migrate` exits): with no `--to`, `airport-server migrate --from "$COPY"` writes directly to `<server home>/airport.db`, where `<server home>` is resolved the same way `serve` resolves it (`AIRPORT_SERVER_HOME`, else `$XDG_STATE_HOME/airport-server`, else `~/.local/state/airport-server`).

Make sure `AIRPORT_SERVER_DB_PATH` is unset before importing and starting the server (`unset AIRPORT_SERVER_DB_PATH`): `migrate` without `--to` ignores it, and leaving it set would point a later `serve` at a different file. If you use a non-default server home, export `AIRPORT_SERVER_HOME` now (and keep it set for `make airport SERVER=1`, `serve`, `status`, and `airport server-agent`). Then build the release server binary and run `migrate`:

```sh
unset AIRPORT_SERVER_DB_PATH
cargo build --release --manifest-path server/Cargo.toml
server/target/release/airport-server migrate --from "$COPY"
```

**Expected:**
- Exit `0`.
- Stdout prints a tab-separated `kind	old	new` proof table (towers, watch settings, tickets by state, ticket updates, labels, ticket labels, ticket waits, ticket parents, scratchpad, finished flight plans, highest ticket and scratchpad IDs) where every `old` and `new` value matches.
- The last line is `archive summary: {...}` containing compact JSON. Record any ticket IDs in `pending_handover_tickets` so you can assign them again after the switch.
- Save `$COPY` and the proof output until the switch is verified.

### What to do when `migrate` refuses

`migrate` writes nothing to `<server home>/airport.db` on refusal. If `<server home>` did not exist before a refused import, `migrate` may leave an empty `<server home>` directory behind (with its lock removed); that empty directory is safe to re-run `migrate` against once you fix the refusal.

| Refusal message | Cause | What to do |
|---|---|---|
| `claimed tickets must be drained before migration:` followed by `#<id> place="..." holder="..."` | One or more tickets are still in `claimed` state. | Finish or release every listed ticket in the older airport, stop writers, take a fresh copy with `bin/airport-migration-copy`, and re-run `migrate`. There is no override. |
| `invalid ticket #<id>: history ends <state> but ticket is <state>` (or closed reason mismatch) | A ticket's replayed log entries do not end in its recorded state or close reason. | Inspect the ticket's `tickets` and `log` rows in `$COPY` (never edit the original older state folder). Repair the missing or mismatched entry in a working copy or fix the older data, take a fresh copy, and re-run `migrate`. |
| `cannot rewrite legacy place identifiers: <kind>=<count>, …` | One or more legacy place keys cannot map cleanly to a canonical POSIX folder path (see the six kinds below). | Fix the conflicting or unmapped records in a copy (or in the older airport), take a fresh copy, and re-run `migrate`. Never edit the original state folder in place. |
| `unsafe destination: server home already has airport.db` (or `destination already exists`) | `<server home>/airport.db` (or a `-wal`/`-shm`/`-journal` sidecar) already exists in the server home. | `migrate` never overwrites an existing database. Verify no server is running, inspect whether that database holds data you need, and move the old server home aside before retrying. |
| `server already running for this home` | A running `airport-server` already holds `<server home>/server.lock`. | Stop the running server (`airport server-agent off` if managed by launchd, or `Ctrl-C`/`SIGTERM` if started by hand), verify `airport-server status` exits `1`, and re-run `migrate`. |
| `unprepared copy: …` or `unsafe copy: …` | `$COPY` is missing `.airport-import-copy`, has SQLite sidecars, or overlaps a live folder. | Take a fresh copy with `bin/airport-migration-copy` into a new directory outside both `~/.local/state/airport` and `~/.local/state/airport-server`. |

The six place refusal kinds reported by `cannot rewrite legacy place identifiers:`:

- `conflicting_tower_snapshot` — two tower snapshots map the same repository key (`repo.key`) to different top folders (`repo.main`).
- `invalid_tower_place` — a tower snapshot's `repo.main` or `folder` is not a valid absolute POSIX folder path.
- `invalid_folder_key` — a ticket's `folder:<path>` key is not a valid absolute POSIX folder path.
- `invalid_git_dir_key` — a ticket's `<path>/.git` key is not a valid absolute POSIX folder path.
- `merged_places` — two different legacy ticket place keys rewrite to the same target folder path.
- `unmapped_key` — a ticket's place key matches none of the rewrite rules (for example a custom `place:` key) and no tower snapshot maps it.

**Leftover staging directory warning:** `migrate` stages the new database in `<server home>/.airport-import-*` before publishing it. If `migrate` warns about a leftover `.airport-import-*` directory:
1. Confirm no `airport-server migrate` process is still running (`pgrep -f 'airport-server.*migrate'`).
2. Never open the staged database file inside `.airport-import-*` in SQLite.
3. Remove only the named `.airport-import-*` directory (`rm -rf "<path>"`). If the warning appeared after publication succeeded, `airport.db` is already in place—do not delete it.

## 3. Install with the server and start it

With Herdr open, run from the checkout root:

```sh
make airport SERVER=1
```

**Expected:**
- Prints `Installed the airport dev (<commit>) into <herdr home>/airport (<n> files).`
- Prints `Mode: server (<server home>/server.url).`
- Prints `Mode changed: running sessions' \`airport\` commands follow the new mode at once while their own extension keeps the old mode — end and start each session afresh before using it again …`
- Lays the server binary at `<herdr home>/airport/bin/airport-server`.

(Later, a plain `make airport` keeps server mode without rebuilding the Rust binary and prints `Mode: server (kept; the server binary was not rebuilt).`. Re-running `make airport SERVER=1` replaces `bin/airport-server` and prints `Replaced bin/airport-server: a running server keeps the old build until restarted …`.)

### Start the server by hand first

Confirm the server boots cleanly on the migrated database before enabling start at login:

```sh
~/.config/herdr-app/airport/bin/airport-server serve
```

In a second terminal, check its health:

```sh
~/.config/herdr-app/airport/bin/airport-server status
```

**Expected:** Prints `http://127.0.0.1:7420` (or the loopback address you bound with `AIRPORT_BIND`) and exits `0`.

**If `status` prints `airport-server status: not running` (exit `1`):** Check the terminal running `serve` for `airport-server serve: <reason>`. If `serve` printed `airport-server serve: server already running for this home`, another `airport-server` already holds `<server home>/server.lock`.

### Enable start at login (macOS)

1. Stop the hand-started `airport-server serve` (`Ctrl-C` or `SIGTERM`).
2. Verify it stopped:

```sh
~/.config/herdr-app/airport/bin/airport-server status
```

**Expected:** Prints `airport-server status: not running` and exits `1`.

3. Register and start the launchd login agent:

```sh
airport server-agent on
airport server-agent status
```

**Expected:**
- `airport server-agent on` prints `Server agent on: com.btimothy-har.airport.server (<home>/Library/LaunchAgents/com.btimothy-har.airport.server.plist).`
- `airport server-agent status` prints:
  - `label: com.btimothy-har.airport.server`
  - `plist: installed (<home>/Library/LaunchAgents/com.btimothy-har.airport.server.plist)`
  - `agent: loaded`
  - `server: up (http://127.0.0.1:7420)`

**If `airport server-agent on` refuses with `a server is already running for <home> (<url>) outside launchd: stop it first`:** Stop the hand-started `serve` process and run `airport server-agent on` again.

(On non-macOS Unix hosts, `airport server-agent` prints `airport server-agent: only supported on macOS`. Run `<herdr home>/airport/bin/airport-server serve` under your own service manager.)

## 4. Restart towers, verify, and smoke-check

### Restart every running session afresh

**Do not use `/restart` across a mode change.** `/restart` keeps the session's old environment and extension mode while its `airport` CLI calls already talk to the new server.

1. End every running controller's `omp` (the keeper mod starts a fresh controller in server mode).
2. End any running flight's `omp` and start the flight again with `airport start <id>`.
3. Close and reopen any open ticket board tab.

### Verify migrated tickets and run the smoke check

1. Open a tower at a repository or folder in Herdr (`herdr-app do airport.tower` or its tower tab).
2. Confirm its migrated tickets appear under the folder's canonical path (`airport tickets` in a terminal in that workspace, or via the controller's `ticket list`).
3. Walk the smoke check in that tower:
   - **Ticket:** File a test ticket (then close it as `dropped` once confirmed).
   - **Message board:** Post a message with the `board` tool and confirm it reads back.
   - **Scratchpad:** Write a scratchpad entry (and strike it if it was only for the smoke check).
   - **Flight lifecycle:** Start one flight (`flight new`), confirm Herdr opens its terminal and it connects in server mode, then close it (`flight close`) and confirm its terminal closes cleanly.
4. **Reassign pending hand-overs:** For every ticket ID listed in `pending_handover_tickets` in the migration proof's `archive summary`, assign it again in the new server.

## 5. The way back (returning to local mode)

The older databases (`airport.db`, `scratchpad.db`) and tower snapshots (`spaces/<id>/store.json`) in `~/.local/state/airport` were never modified by the switch. Returning to local mode restores the airport to the state it had at the copy—**any tickets, updates, board posts, or scratchpad entries created in server mode after the switch are not in the local databases and will not appear in local mode.**

1. Unload and remove the macOS login agent (skip on non-macOS):

```sh
airport server-agent off
```

**Expected:** Prints `Server agent off: com.btimothy-har.airport.server.`

2. If you started `airport-server serve` by hand rather than through the login agent, stop it (`Ctrl-C` or `SIGTERM`), then confirm no server is running:

```sh
~/.config/herdr-app/airport/bin/airport-server status
```

**Expected:** Prints `airport-server status: not running` and exits `1`.

3. Reinstall in local mode from the checkout (with Herdr open):

```sh
make airport SERVER=0
```

**Expected:** Prints `Mode: local.` and `Mode changed: …`, and removes `<herdr home>/airport/bin/airport-server`.

**If `make airport SERVER=0` refuses with `the server login agent is still installed: run \`airport server-agent off\` first`:** Run `airport server-agent off` and re-run `make airport SERVER=0`.

4. End and restart every running controller and flight session afresh (never `/restart` across a mode change), and close and reopen any open ticket board tab.

## Known limits and do-not list

### Do not

- **Do not use `/restart` across a mode change** (`local → server` or `server → local`). End each controller's `omp` so the airport starts it again, and end each flight's `omp` then run `airport start <id>`.
- **Do not run `airport server-agent on` while a hand-started `airport-server serve` is running** for the same server home. Stop the hand-started server first.
- **Do not run `airport upgrade` to an older release (from before server mode)** after switching. An older release installs in local mode and deletes `bin/airport-server`. If you intentionally want to go back to an older release, run `airport server-agent off` first.
- **Do not delete `server.lock` while a server is running.** `server.lock` stays in `<server home>` after a clean or unclean stop; the OS file lock on it—not the file's presence—guards the home, and the OS releases the lock when the process dies. Deleting `server.lock` while a server runs lets a second server start beside it.
- **Do not point two server homes at the same database file with `AIRPORT_SERVER_DB_PATH`.** `server.lock` guards `<server home>`, not the database file itself, so two homes pointed at one database file will not serialize against each other.
- **Do not edit the original older state folder** (`~/.local/state/airport`) to work around a migration refusal. Fix data in a copy or through the older airport, then take a fresh copy.

### Known limits

- **Folder renames and moves:** A tower keeps the canonical folder path it was created with. Renaming or moving that folder, or retargeting a symlink to it, gives a new tower opened there a new, empty queue while the old tickets remain under the old path.
- **Nested-folder towers:** A tower opened at a subfolder inside a repository has its own queue (separate from the repository root) and refuses a new flight naming another folder, but its flights still start at the top of their working copy.
- **POSIX paths only:** Canonical place paths are POSIX paths only.
- **Login agent is macOS only:** `airport server-agent on|off|status` uses macOS `launchd` (`~/Library/LaunchAgents/com.btimothy-har.airport.server.plist`).
