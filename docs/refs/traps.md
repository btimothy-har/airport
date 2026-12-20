# Traps

- **Compare paths as real paths.** With `/tmp` a link to `/private/tmp`, omp's `ctx.cwd`, `process.cwd()`, `hc get`'s `foreground.cwd` and `git worktree list` spelled one folder two ways, and the session row can hold `/tmp/…` while `AIRPORT_MAIN` is `/private/tmp/…`. (A repository under `/Users` was not tried.)
- **`hc read <terminal> --lines N` with N above 0 scrolls the program's history by sending mouse-wheel input to its terminal** (hc 0.1.21, omp 19.1.0): in `/settings` the highlighted row moved by six after such a read, with every API tried; `--lines 0` (the visible screen) sends no input. Read the screen of a mouse-tracking omp with `--lines 0`.
- **Register once.** `POST /sessions` keeps `worktree` and `omp_session_id` only when the same run registers again; a new run id (or a session whose run ended) clears both, so `registerFlight` registers once per run (`registered`) and `session_switch` only records what changed.
- **Record the worktree at a turn,** or at `session_start` only outside a repository flight's main checkout: the move into a new worktree races that event.
