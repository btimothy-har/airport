# Airport Server

The local Rust HTTP/SSE server binds strictly to loopback (`127.0.0.1` or `::1`).

## `airport-server` CLI

Server home (`<home>`) resolves from `AIRPORT_SERVER_HOME`, else `$XDG_STATE_HOME/airport-server`, else `$HOME/.local/state/airport-server`.

- `serve` starts the local server. It holds an exclusive OS lock on `<home>/server.lock` (the file stays on disk after a stop; it does not mean a server is running) so only one `serve` runs per server home, writes `<home>/server.url` after binding, prints one line on stdout (`airport-server serve: opened existing database in <home>` or `airport-server serve: created new empty database in <home>`, or `… at <db path> (server home: <home>)` when `AIRPORT_SERVER_DB_PATH` points elsewhere; under the macOS login agent this goes to `<home>/server.log`), writes daily UTC-dated copies into `<home>/backups/YYYY-MM-DD.db` (mode `0600` in a `0700` folder, checked hourly while awake, keeping the newest 7 by default; `AIRPORT_BACKUP_KEEP=0` disables), and on `SIGINT`/`SIGTERM` removes `server.url` only if it still holds the address this process wrote. When `AIRPORT_SERVER_MANAGED=1` is set, `serve` also shuts down gracefully every `AIRPORT_RESTART_INTERVAL_SECS` seconds (default `14400`, 4 hours; `0` disables; invalid values fall back to `14400`) once no non-SSE HTTP request is in progress (waiting up to 75 s, otherwise logging `airport-server serve: scheduled restart deferred (requests in progress for 75s)` and trying again one interval later), logs `airport-server serve: restarting on schedule`, runs the same `server.url` cleanup as `SIGINT`/`SIGTERM`, and exits `0`.
- `status` prints the server's address (for example `http://127.0.0.1:7420`) on stdout and exits `0` when a `serve` holds `<home>/server.lock` and its loopback `/api/v1/health` answers ok within 2 s; otherwise it prints `airport-server status: not running` on stderr and exits `1`.
- `openapi` prints the OpenAPI specification.
- `migrate` imports a prepared legacy copy into a new database.
- `backup <destination>` writes a consistent mode-`0600` copy of the database `serve` opens (`AIRPORT_SERVER_DB_PATH`, else `<home>/airport.db`) to a new path on a filesystem supporting hard links, whether or not a server is running; it refuses an existing destination, stale SQLite sidecars, or a missing parent directory, and merges any uncheckpointed WAL left after a crash into the source database (no data lost).


## Request log

`serve` appends one single-line UTC record per answered HTTP request (`request method= path= status= ms= role= [tower=] [flight=] [reason="..."]`), SSE stream (`sse_open` and `sse_close`, where `sse_close`'s `ms=` is total connection duration), server start/stop (`start`, `stop`), and background job errors (`job_error`) to `<home>/requests.log` (mode `0600`). Query strings, tokens, cookies, headers, request/response bodies, and user/agent free text are never logged; on `5xx` responses, `reason` records a safe error category only (never raw error text or stored data). `<home>/server.log` remains separate for launchd's stdout/stderr (including `serve`'s one-line startup notice) so launchd's open file descriptor is never disrupted by rotation.

`requests.log` rotates and prunes itself automatically (on startup, after each rotation, and hourly while idle, ordered and aged by the UTC timestamp in each rotated filename; these settings govern `requests.log` only, not `server.log`, and apply to `airport-server serve`—`airport server-agent on` does not forward them, matching `AIRPORT_EVENT_*`):

- `AIRPORT_LOG_MAX_BYTES`: rotate `requests.log` to `requests.log.<YYYYMMDDTHHMMSSmmmZ>-<seq>` when appending a line would exceed this size in bytes (default `10485760`, 10 MiB; `0` or invalid uses default).
- `AIRPORT_LOG_MAX_FILES`: maximum number of rotated `requests.log.*` files kept (default `5`; `0` keeps none; invalid uses default).
- `AIRPORT_LOG_MAX_AGE_SECS`: remove rotated `requests.log.*` files older than this many seconds (default `1209600`, 14 days; `0` or invalid uses default).

Log writes run asynchronously on a bounded 1024-line queue and drop lines on I/O errors or queue saturation so logging never fails or slows requests.

## Authentication and threat model

- The server mints 32-byte random tokens per client (`human`, `controller`, `pilot`), stores only SHA-256 digests in SQLite (`airport.db`), and writes raw tokens only to mode `0600` files under `$AIRPORT_SERVER_HOME` (`human-token` and `tokens/<id>.tok`), never on a command line or in JSON responses.
- A browser signs in through a one-time link (`GET /auth?t=<token>`) that sets an `HttpOnly; SameSite=Strict; Path=/` cookie (`airport_session`) and redirects to `/`. Minted human tokens are revoked when exchanged at `/auth`; the bootstrap `human-token` link is single-use at `/auth` but remains a valid Bearer credential so CLI access is not locked out (prefer minting a dedicated human token for browser sign-in so the URL secret is spent on use). Cookie-authenticated mutations are refused when `Sec-Fetch-Site` is present and not `same-origin`, or `Origin` is present and does not match `http://<Host>` (requests omitting both headers are allowed).
- **Threat model:** Tokens and same-origin checks guard against accidental wrong-role calls and cross-origin (including cross-port) browser requests to this server on loopback. Two limits apply honestly: (1) because the server, agents, and human all run as the same Unix user, `0600` files under `$AIRPORT_SERVER_HOME` are readable by any process of that same Unix user (tokens are not OS-level sandboxing against a same-user process); and (2) browsers do not isolate cookies by port, so `airport_session` is sent to any HTTP service on the same loopback host until you log out.
