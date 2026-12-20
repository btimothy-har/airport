# Prepare a legacy backup for migration

Use `bin/airport-migration-copy` to prepare a private migration copy, and run the Rust server binary’s `migrate` command on that copy—never on the old state directory. First finish or let go of flights, read any pending pilot messages, and stop legacy writers. Because `airport.db` and `scratchpad.db` are backed up separately rather than in one cross-store transaction, keep all writers stopped while copying both databases and the tower snapshots so the final copy describes a single point in time; a copy taken while writers are active is for rehearsal only.

Migration and `bin/airport-migration-copy` are supported on Unix only, with `sqlite3` on `PATH`.

Set `LEGACY_HOME` to the absolute path of the quiescent legacy state, `COPY` to a caller-selected path that does not yet exist (not even as a dangling link) whose parent directory already exists, and `SERVER_BIN` to the absolute path of the built Rust server binary. Keep `COPY` outside the live legacy state directories (`AIRPORT_HOME`, `$XDG_STATE_HOME/airport`, `$HOME/.local/state/airport`), the server home directory (`AIRPORT_SERVER_HOME`, `$XDG_STATE_HOME/airport-server`, `$HOME/.local/state/airport-server`), and `AIRPORT_SERVER_DB_PATH`. `COPY` must not end in `/`, `/.`, or `/..`, and after resolving symlinks it must not be `LEGACY_HOME` or below it. Keep the server stopped on the target server home until migration exits.

```sh
bin/airport-migration-copy "$LEGACY_HOME" "$COPY"
```

Before backing up either database, `bin/airport-migration-copy` warns on stderr to finish or let go of flights and stop writers before copying. It reserves `$COPY` with exclusive `mkdir` (never replacing an existing path) and creates directories with mode `0700` and files with mode `0600`:

- **SQLite backup:** Uses the installed `sqlite3` CLI (without user startup SQL) and `.backup` with each original database opened read-only—never manually copying a main file or WAL, never using immutable mode, and never changing source permissions. SQLite may still create or update the source’s rebuildable `-shm` WAL index files (`airport.db-shm`, `scratchpad.db-shm`) because SQLite readers coordinate through them; this exception is limited to the WAL index, not any record bytes. If opening the original read-only fails—including an unwritable WAL directory with no `-shm` file—the command fails with no writable fallback.
- **Normalization and integrity:** Switches each copied database to `DELETE` journal mode, verifies `PRAGMA integrity_check` returns `ok`, refuses any residual output `-wal` or `-journal`, and removes only a stale output `-shm` after SQLite closes the backup so the finished copy has no `-wal`, `-journal`, or `-shm` siblings.
- **Allowlisted snapshots and markers:** Copies only regular, single-link `spaces/<id>/store.json` files from directories whose names match `[A-Za-z0-9_-]{1,80}`, plus regular, single-link `reports` and `no-reports` marker files at the root and inside those selected tower directories. It skips lock files, sessions, worktrees, and towers without a snapshot. It refuses a symlinked `spaces` or eligible tower directory, any source rollback journal, and linked or nonregular input databases, WAL/SHM sidecars, snapshots, and markers.
- **Admission marker last:** Writes `$COPY/.airport-import-copy` (`airport-import-copy-v1\n`) as the final filesystem change, only after both databases pass normalization and integrity checks and all selected files are copied.

On failure the script names the failed step and does not print a success command. If it already created `$COPY` but did not finish, the partial directory has no `.airport-import-copy`, so `migrate` refuses it. Retry with a fresh, unused `$COPY` path.

On success (exit 0), `bin/airport-migration-copy` prints the absolute physical copy path and a shell-quoted `"$SERVER_BIN" migrate --from <copy>` command. Do not use bare `airport` for migration; it may be the old installed program. The script runs neither migration nor a server. Run migration separately (the importer still validates supported versions—`airport.db` version 3, `scratchpad.db` version 1, and JSON snapshot version 2—and record contents):

```sh
"$SERVER_BIN" migrate --from "$COPY"
```

The destination filename must not exist, even as a dangling link, and no SQLite sidecars (`-wal`, `-shm`, `-journal`) may exist beside it; `migrate` never overwrites an existing database. Migration replays legacy notes and log entries into ticket updates, whose text may be empty. It publishes the database only after replay succeeds and counts, maximum IDs, and fingerprints of ordered pairs match the source, and the SQLite integrity and foreign-key checks pass. The fingerprints cover update counts by ticket, ticket–label pairs, ticket–wait pairs, and ticket–parent pairs. Migration does not bootstrap credentials or start the server. Keep the copy and the proof output for verification. The proof lists operational state intentionally left behind, including inbox threads, deliveries, and live flights and sessions.

Legacy place identifiers are rewritten to one canonical form—an absolute, normalised folder path with no trailing slash, no leading or trailing whitespace, no `folder:` prefix, and no `.git` segment—for towers and tickets alike: a repository key recorded in a legacy tower snapshot becomes that snapshot’s `repo.main`; when no snapshot names a ticket’s key, `<folder>/.git` becomes `<folder>` and `folder:<path>` becomes `<path>`; anything else (including snapshot-less `place:` custom-place keys, conflicting tower snapshots mapping one `repo.key` to different `repo.main` paths, two legacy ticket keys merging into one target folder, or invalid paths) is refused before anything is written, reporting only failure kinds and counts (`conflicting_tower_snapshot` counts distinct conflicting repo keys, `invalid_tower_place` counts towers, `merged_places` counts target folders that multiple legacy keys map to, and `invalid_folder_key`, `invalid_git_dir_key`, and `unmapped_key` count tickets) without echoing raw paths. The proof verifies the per-ticket `(id, place_key)` fingerprint under the mapping and reports `tickets per place: ok (<N> places)` from the imported database.

The proof ends with an `archive summary:` line containing compact JSON that counts imported towers, watches, scratchpad entries, and plans, identifies plans imported without a tower, records clamped watch durations and skipped watch settings, and accounts for other omissions by listing skipped plans, towers whose legacy flights were omitted, dropped cursors, and dropped unknown snapshot keys.

The summary’s `pending_handover_tickets` field lists the IDs of tickets whose pending legacy assignments were not carried over. Reassign those tickets on the new server.

The importer scans for claimed tickets only after the destination passes its safety checks. If the command lists claimed tickets, it wrote no database (if it created a missing `<server-home>`, that directory is left empty with its lock removed): resolve **all** listed claims in the old airport, quiesce its writers again, and take a fresh backup. There is no override. Although importer diagnostics and proof output otherwise avoid echoing legacy record content (such as ticket titles, bodies, or notes), this refusal is a deliberate exception: it prints each claimed ticket’s `#<id>`, `place` (the legacy `repo`, which may be a local folder path for folder places), and `holder` (or `null`, with terminal control and escape characters quoted and escaped) so you can identify and drain every active claim in the old airport.

### Final database location (server home and `AIRPORT_SERVER_DB_PATH`)

By default, `airport-server migrate --from "$COPY"` (with `--to` omitted) writes `<server-home>/airport.db` and `airport-server serve` opens `<server-home>/airport.db`, where `<server-home>` resolves from `AIRPORT_SERVER_HOME`, else `$XDG_STATE_HOME/airport-server`, else `$HOME/.local/state/airport-server`. `migrate` without `--to` ignores `AIRPORT_SERVER_DB_PATH` (unset it before `serve`, or pass `--to "$AIRPORT_SERVER_DB_PATH"` explicitly).

When the destination is inside `<server-home>`, `migrate` checks these conditions before writing the database:

- It creates `<server-home>` with mode `0700` when missing.
- It acquires the exclusive `<server-home>/server.lock` (the same lock `serve` takes) and holds it until `airport.db` is published; if a server is already running for that home, `migrate` refuses with `server already running for this home`. If `migrate` created `server.lock`, it removes that file when it exits; a lock file that already existed is left in place.
- `<server-home>` holds no `airport.db` and none of its SQLite sidecars (`-wal`, `-shm`, `-journal`).

After migration exits, start the server (either by hand or via `airport server-agent on`); when `<server-home>` is not `~/.local/state/airport-server`, set `AIRPORT_ADMIN_TOKEN_FILE` or `XDG_CONFIG_HOME` (if a `human-token` file already exists at that target for an earlier database, move it aside first so `serve` does not refuse to overwrite it). On start it prints `airport-server serve: opened existing database in <server-home>` (or `created new empty database in <server-home>` if it created a fresh database):

```sh
"$SERVER_BIN" serve
```

The older airport’s live directories (`AIRPORT_HOME`, `$XDG_STATE_HOME/airport`, `$HOME/.local/state/airport`) are forbidden for both `$COPY` and the destination, and `$COPY` cannot overlap `<server-home>` or contain `AIRPORT_SERVER_DB_PATH`.

**Exception (`--to` and `AIRPORT_SERVER_DB_PATH`):** Passing `--to "$DEST/airport.db"` writes the database to an explicit, permanent, private directory outside `<server-home>` (do not use a temporary directory such as `mktemp -d`). Setting a non-empty `AIRPORT_SERVER_DB_PATH` overrides only the SQLite database path that `serve` opens while `<server-home>` continues to hold runtime files (`tokens/<id>.tok`, `server.url`, `server.lock`, `backups/`)—`human-token` lives in `$XDG_CONFIG_HOME/airport/human-token` (`~/.config/airport/human-token`, or `$AIRPORT_ADMIN_TOKEN_FILE`)—and `serve` prints `airport-server serve: opened existing database at <db-path> (server home: <server-home>)` (or `created new empty database at …`). **Warning:** if you use `--to` outside `<server-home>`, every `airport-server serve`, including the one started by the login agent (`airport server-agent on`), must carry `AIRPORT_SERVER_DB_PATH`—the login agent and installed wrapper do not set it, and `airport-server status` checks only `<server-home>`, so starting the server without it opens a new empty database in `<server-home>` instead (and prints `created new empty database in <server-home>`). The single-instance lock `server.lock` also lives in `<server-home>`, so it stops a second `serve` of the same home but not a `serve` of another home pointed at the same `AIRPORT_SERVER_DB_PATH`.

### Staging cleanup

Migration stages the new database inside a private `.airport-import-*` directory beside the destination (`<server-home>` or `$DEST`) before hard-linking it into place and removing the staging directory. The importer warns about leftover staging directories on success or refusal when it can inspect the destination directory. It names the exact path if post-publication cleanup fails.

- Confirm no `airport-server migrate` process is still running against that destination directory before removing any leftover `.airport-import-*` directory (wait for any interrupted run to exit and verify with `pgrep -f 'airport-server.*migrate'` or your job controller).
- Never open `<staging-dir>/database` in SQLite: after publication it may be a second hard link to `airport.db`, and SQLite would use different journal/WAL filenames.
- Once you have confirmed no importer is running, remove only the named leftover staging directory (for example `rm -rf "<dest-dir>/.airport-import-<id>"`).
- A cleanup warning after publication means `airport.db` was already created; do not delete or overwrite it as part of a retry.
