# Running the tests

Where the tests live and how to run them.

The container test areas are `core/tests/`, `omp-session/tests/`, `herdr-views/tests/`, `prompts/tests/`, and `extras/tests/`. Shared helpers are in `testing/`. `make check` runs the container test set with the pinned omp, isolated from host omp state. `make typecheck` typechecks in the same container. To run a single area's container tests, for example:

```sh
make check TESTS=core/tests
```

`make server-check` runs the Rust workspace checks, builds both binaries, installs the pinned omp, and runs the native integration tests in `server/tests/`, `client/tests/`, and `cli/tests/`, plus the server and live-omp tests in `omp-session/tests/` and `extras/tests/extras-omp.test.ts`. With the binaries built and pinned omp on `PATH`, run one native test area with, for example, `bun test cli/tests`.
