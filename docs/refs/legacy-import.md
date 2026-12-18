# Prepare a legacy backup for migration

Use the Rust server binary’s `migrate` command on a copy, never on the old state directory. First finish or let go of flights, read any pending pilot messages, and stop legacy writers. Keep them stopped while copying both databases and the tower snapshots so those files describe the same point in time.

Migration is supported on Unix only.

Set `LEGACY_HOME` to the absolute path of the quiescent legacy state, `SERVER_BIN` to the absolute path of the built Rust server binary, and `DEST` to an explicit, permanent, private directory you choose for the final durable database—separate from `$COPY` and outside both the legacy state directories (`AIRPORT_HOME`, `$XDG_STATE_HOME/airport`, `$HOME/.local/state/airport`) and the server home directory (`AIRPORT_SERVER_HOME`, `$XDG_STATE_HOME/airport-server`, `$HOME/.local/state/airport-server`). Do not use a temporary directory such as `mktemp -d` for `DEST`. Keep the server stopped against `$DEST/airport.db` until migration exits.

```sh
umask 077
COPY=$(mktemp -d) || exit 1
mkdir -p "$DEST" || exit 1
(
    set -e
    cd "$COPY"
    mkdir spaces
    for db in airport.db scratchpad.db; do
        sqlite3 -readonly "$LEGACY_HOME/$db" ".backup $db"
        test "$(sqlite3 "$db" 'PRAGMA journal_mode=DELETE;')" = delete
        test ! -e "$db-wal" && test ! -e "$db-journal" || exit 1
        # Apple's sqlite3 can leave shared memory after closing a DELETE-mode backup.
        rm -f "$db-shm"
    done
)
```

If backup preparation fails, stop and prepare a fresh copy. Do not copy a SQLite main file with `cp`: committed rows may still be in its WAL. Remove a leftover `-shm` only from the new private backup, after SQLite has closed it, confirmed DELETE mode, and left neither a WAL nor a rollback journal. The importer accepts `airport.db` version 3 and `scratchpad.db` version 1.

Copy each regular legacy `spaces/<id>/store.json` into the matching directory under `$COPY/spaces`. Also copy any regular `reports` or `no-reports` marker files at the legacy root (`$LEGACY_HOME/reports`, `$LEGACY_HOME/no-reports`) into `$COPY/` and inside each copied tower directory (`$LEGACY_HOME/spaces/<id>/reports`, `$LEGACY_HOME/spaces/<id>/no-reports`) into `$COPY/spaces/<id>/`. Reject nonregular files (such as symlinks, hard links, directories, or FIFOs) for `store.json` and for `reports`/`no-reports` markers; the importer refuses symlinks and any nonregular or hard-linked snapshot or marker file. Copy only those regular files, not lock files, sessions, or worktrees. Each JSON snapshot must be version 2. Leave the `spaces` directory empty if there are no tower snapshots. After both database backups and all tower and marker copies are complete, mark the copy and run the import:

```sh
printf 'airport-import-copy-v1\n' > "$COPY/.airport-import-copy"
"$SERVER_BIN" migrate --from "$COPY" --to "$DEST/airport.db"
```

The destination filename must not exist, even as a dangling link, and no SQLite sidecars (`-wal`, `-shm`, `-journal`) may exist beside it; `migrate` never overwrites an existing database. Migration replays legacy notes and log entries into ticket updates, whose text may be empty. It publishes the database only after replay succeeds and counts, maximum IDs, and fingerprints of ordered pairs match the source, and the SQLite integrity and foreign-key checks pass. The fingerprints cover update counts by ticket, ticket–label pairs, ticket–wait pairs, and ticket–parent pairs. Migration does not bootstrap credentials or start the server. Keep the copy and the proof output for verification. The proof lists operational state intentionally left behind, including inbox threads, deliveries, and live flights and sessions.

The proof ends with an `archive summary:` line containing compact JSON that counts imported towers, watches, scratchpad entries, and plans, identifies plans imported without a tower, records clamped watch durations and skipped watch settings, and accounts for other omissions by listing skipped plans, towers whose legacy flights were omitted, dropped cursors, and dropped unknown snapshot keys.

The summary’s `pending_handover_tickets` field lists the IDs of tickets whose pending legacy assignments were not carried over. Reassign those tickets on the new server.

The importer scans for claimed tickets only after the destination passes its safety checks. If the command lists claimed tickets, it wrote nothing: resolve **all** listed claims in the old airport, quiesce its writers again, and take a fresh backup. There is no override. Although importer diagnostics and proof output otherwise avoid echoing legacy record content (such as ticket titles, bodies, or notes), this refusal is a deliberate exception: it prints each claimed ticket’s `#<id>`, `place` (the legacy `repo`, which may be a local folder path for folder places), and `holder` (or `null`, with terminal control and escape characters quoted and escaped) so you can identify and drain every active claim in the old airport.

### Final database location (`AIRPORT_SERVER_DB_PATH`)

By default, `airport serve` opens `<server-home>/airport.db`, where `<server-home>` resolves from `AIRPORT_SERVER_HOME`, else `$XDG_STATE_HOME/airport-server`, else `$HOME/.local/state/airport-server`. Setting a non-empty `AIRPORT_SERVER_DB_PATH` overrides only the SQLite database path while `<server-home>` continues to hold runtime files (`human-token`, `tokens/<id>.tok`, `server.url`).

After migration exits, start the server pointing at the imported database:

```sh
AIRPORT_SERVER_DB_PATH="$DEST/airport.db" "$SERVER_BIN" serve
```

Why this placement: `migrate` refuses destinations inside live legacy or server-home directories so an import cannot collide with a live state folder, and refuses to overwrite an existing file or SQLite sidecars. Importing directly into an explicit, permanent user-selected directory outside `<server-home>` and pointing `AIRPORT_SERVER_DB_PATH` at it keeps the database durable without using an ephemeral temp directory or manually copying/moving files into `<server-home>` (where an existing database could be overwritten or sidecars left behind). Keep `AIRPORT_SERVER_DB_PATH` outside `$COPY` as well—`migrate` refuses a copy that contains the configured server database path.

### Staging cleanup

Migration stages the new database inside a private `$DEST/.airport-import-*` directory beside the destination before hard-linking it into place and removing the staging directory. The importer warns about leftover staging directories on success or refusal when it can inspect the destination directory. It names the exact path if post-publication cleanup fails.

- Confirm no `airport migrate` process is still running against `$DEST` before removing any leftover `.airport-import-*` directory (wait for any interrupted run to exit and verify with `pgrep -f 'airport.*migrate'` or your job controller).
- Never open `<staging-dir>/database` in SQLite: after publication it may be a second hard link to `$DEST/airport.db`, and SQLite would use different journal/WAL filenames.
- Once you have confirmed no importer is running, remove only the named leftover staging directory (for example `rm -rf "$DEST/.airport-import-<id>"`).
- A cleanup warning after publication means `$DEST/airport.db` was already created; do not delete or overwrite it as part of a retry.
