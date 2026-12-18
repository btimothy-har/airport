# Airport Server

The local Rust HTTP/SSE server binds strictly to loopback (`127.0.0.1` or `::1`).

## Authentication and threat model

- The server mints 32-byte random tokens per client (`human`, `controller`, `pilot`), stores only SHA-256 digests in SQLite (`airport.db`), and writes raw tokens only to mode `0600` files under `$AIRPORT_SERVER_HOME` (`human-token` and `tokens/<id>.tok`), never on a command line or in JSON responses.
- A browser signs in through a one-time link (`GET /auth?t=<token>`) that sets an `HttpOnly; SameSite=Strict; Path=/` cookie (`airport_session`) and redirects to `/`. Cookie-authenticated mutations also enforce exact same-origin (`Origin` host+port and `Sec-Fetch-Site: same-origin`).
- **Threat model:** Tokens and same-origin checks guard against accidental wrong-role calls and cross-origin (including cross-port) browser requests on loopback. Because the server, agents, and human all run as the same Unix user, `0600` files under `$AIRPORT_SERVER_HOME` are readable by any process of that same Unix user; tokens are not OS-level sandboxing against a same-user process.
