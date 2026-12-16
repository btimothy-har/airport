# Running the tests

Where the tests live and how to run them.

Tests live in a `tests/` folder in each area (`core/tests/`, `program/tests/`, `omp-session/tests/`, `herdr-views/tests/`, `prompts/tests/`, `extras/tests/`), arranged like the area's own folders: the test of `program/flights/launch.ts` is `program/tests/flights/launch.test.ts`. Shared helpers are in `testing/`. They run in a container with the pinned omp, since a host omp carries machine state that changes the results: `make check` runs them all and `make typecheck` the typecheck. To run one area's, or one file:

```sh
image=$(make -s image) && podman run --rm -v "$PWD":/repo:ro "$image" bun test program/tests
```
