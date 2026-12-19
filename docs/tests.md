# Running the tests

Where the tests live and how to run them.

Tests live in a `tests/` folder in each area (`core/tests/`, `program/tests/`, `omp-session/tests/`, `herdr-views/tests/`, `prompts/tests/`, `extras/tests/`), arranged like the area's own folders: the test of `program/flights/launch.ts` is `program/tests/flights/launch.test.ts`. Shared helpers are in `testing/`. Local-mode tests run in a container with the pinned omp, since a host omp carries machine state that changes the results: `make check` runs them all and `make typecheck` the typecheck. Server-mode tests (`server/tests/`, `client/tests/`, `*/server.test.ts`, and `omp-session/tests/shared/server-omp.test.ts`) and the Rust CLI parity tests (`cli/tests/`) run natively under `make server-check`, which builds the workspace and installs the pinned omp into `server/target/omp` with an isolated scratch environment. To run one area's container tests, or one file:

```sh
image=$(make -s image) && podman run --rm -v "$PWD":/repo:ro "$image" bun test program/tests
```
