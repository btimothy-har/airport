# engineering: working on this extension

Two skills (`pull-request`, `browser-checks`) and the `/pr` command, laid into omp's agent folder by the airport's install. Behaviour and install: [README.md](README.md).

## Layout

- `commands/pr.md`: the `/pr` command, an omp markdown command; omp puts the words typed after `/pr` where `$ARGUMENTS` stands.

## Invariants

- `commands/pr.md` ends with `$ARGUMENTS` after `Additional instructions:`, which `pull-request.test.ts` matches. Blank arguments leave the line empty. The file is a command of the agent folder, so it is `/pr`; as a plugin command it would be `/engineering:pr`.
- The skill tests pin exact sentences. Do not reword them without updating the test:
  - `pull-request`: the `## Confirmation` rules (intent `ask` for unrequested comments, the three footers, the review-first criteria and draft-then-stop, unapproved changes revert the footer, `ask` before readiness, no-answer stops), `always create it as a draft`, `Never merge or close the PR.`, the review-comment preamble and `### C3 · ...` item header. The skill must not mention `/annotate`.
  - `browser-checks`: the `## Boundaries` lines (`app: "chromium"`, staging needs explicit go-ahead, no real payments or messages), one action and one expectation per step, `Never use a fixed sleep.`, `flaky` on rerun, the `local://browser-checks/<run>/plan.md` path, and the axe-core caveat.

## omp coupling

- No TypeScript: the folder holds skills and a command file. Install and what the laid files do in a real omp: `program/tests/install/extras-omp.test.ts`.
- Commands: omp reads `commands/*.md` of its agent folder and replaces `$ARGUMENTS`.
- Skills: omp must list the `pull-request` and `browser-checks` skills by name.
- Upgrade breakage to expect: skill-description handling (omp rewrites descriptions over 100 characters into a cached summary, so tests match skills by name).

## Tests

`image=$(make -s image) && podman run --rm -v "$PWD":/repo:ro "$image" bun test extras/tests/engineering`

- Spawn the real `omp` (`omp -p --no-session --no-title --plugin-dir <dir> -e <capture>`): the last test in each of `pull-request.test.ts` and `browser-checks.test.ts`. The capture extension writes the provider payload to `CAPTURE_OUT` and exits before any model call. Each test makes its own temp dir under `os.tmpdir()`.
- Pure unit tests: the other tests in the two skill test files.
- `/pr` itself, run by omp from a laid agent folder, is tested in `program/tests/install/extras-omp.test.ts`.
- A new skill needs its own `<name>.test.ts`, per the README.
