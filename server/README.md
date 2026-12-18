# Airport Server

The local Rust HTTP/SSE server binds strictly to loopback (`127.0.0.1` or `::1`).

## `airport-server` CLI

- `serve` starts the local server. It holds `<home>/server.lock` to allow only one instance per server home and removes `<home>/server.url` on graceful shutdown.
- `status` reports whether the local server is running.
- `openapi` prints the OpenAPI specification.
- `migrate` imports a prepared legacy copy into a new database.

## Authentication and threat model

- The server mints 32-byte random tokens per client (`human`, `controller`, `pilot`), stores only SHA-256 digests in SQLite (`airport.db`), and writes raw tokens only to mode `0600` files under `$AIRPORT_SERVER_HOME` (`human-token` and `tokens/<id>.tok`), never on a command line or in JSON responses.
- A browser signs in through a one-time link (`GET /auth?t=<token>`) that sets an `HttpOnly; SameSite=Strict; Path=/` cookie (`airport_session`) and redirects to `/`. Minted human tokens are revoked when exchanged at `/auth`; the bootstrap `human-token` link is single-use at `/auth` but remains a valid Bearer credential so CLI access is not locked out (prefer minting a dedicated human token for browser sign-in so the URL secret is spent on use). Cookie-authenticated mutations are refused when `Sec-Fetch-Site` is present and not `same-origin`, or `Origin` is present and does not match `http://<Host>` (requests omitting both headers are allowed).
- **Threat model:** Tokens and same-origin checks guard against accidental wrong-role calls and cross-origin (including cross-port) browser requests to this server on loopback. Two limits apply honestly: (1) because the server, agents, and human all run as the same Unix user, `0600` files under `$AIRPORT_SERVER_HOME` are readable by any process of that same Unix user (tokens are not OS-level sandboxing against a same-user process); and (2) browsers do not isolate cookies by port, so `airport_session` is sent to any HTTP service on the same loopback host until you log out.
