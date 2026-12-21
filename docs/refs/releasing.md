# Releasing

Releases are currently paused while the Rust `airport` command and `airport-server` replace the earlier TypeScript distribution.

- Install and update from a checkout with `make airport SERVER=1` (first install or server rebuild) or `make airport` (reinstalls the Rust `airport` binary while keeping an existing `bin/airport-server`).
- No pull request creates an `airport-v*` tag or GitHub release.
