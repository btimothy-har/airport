# Releasing

Releases are currently paused while the Rust `airport` command and `airport-server` replace the earlier TypeScript distribution.

- Install and update from a checkout with `make airport SERVER=1` (first install or server rebuild) or `make airport` (reinstalls the Rust `airport` binary while keeping an existing `bin/airport-server`).
- `airport upgrade` keeps its `AIRPORT_ROLE` agent-shell guard and otherwise prints `releases are paused: update by pulling the repository and running make airport`, exits 1, and changes nothing.
- No pull request creates an `airport-v*` tag or GitHub release.
