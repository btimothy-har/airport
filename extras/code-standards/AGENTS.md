# code-standards: working on this extension

Markdown rule files for omp's TTSR engine, laid into omp's agent folder by the airport's install; no extension code. Behaviour and install: [README.md](README.md).

## Layout
- `rules/`: one flat file per rule; the filename without `.md` is the rule name. No subdirectories.
- `rules.test.ts`: the only test. Holds `PATTERN_CASES`, one violating and one clean snippet per pattern rule.

## Invariants
- Frontmatter keys in use: `description`, `scope`, `interruptMode: never`, plus one of the following.
  - Pattern rule: `condition` (a regex string or a list of them) or `astCondition` (a list of ast-grep patterns).
  - Judged rule: `question`, optionally with a `condition` prefilter.
- `scope` is `tool:edit(<glob>), tool:write(<glob>)`, always listing edit and write together. Brace globs such as `*.{ts,tsx,js,jsx}` are used for several extensions.
- The test sorts rules by text, not by parsing: a file containing a line that starts with `question:` is judged, every other file is a pattern rule. Do not start a body line with `question:`.
- The judged-rule test requires `condition:` in the file if and only if omp reports a compiled prefilter. A `condition` that omp rejects, or that never compiles, fails it.
- A pattern rule with no entry in `PATTERN_CASES` fails the suite. The violating snippet must fire and the clean one must not. A rule may have several entries (`ts-no-empty-catch`, `sql-cross-join-unnest` do).
- The body is the reminder the agent reads after a match; the judge never sees it. A `question` must stand alone, because the judge sees only the lines the edit adds. Yes means violation.
- The regexes in `condition` are matched on the edited text, with inline flags such as `(?i)`, `(?m)` and `(?s)`. Mind YAML quoting: single quotes keep backslashes literal; double quotes need `\\`.
- The README lists every judged rule by name in its table. Adding or renaming a judged rule means updating that row.

## omp coupling
- No omp imports. The coupling is the rule frontmatter schema (`description`, `condition`, `astCondition`, `question`, `scope`, `interruptMode`), the `scope` selector syntax, `.omp/rules` project rule discovery (including a symlinked folder), the `omp ttsr scan` and `omp ttsr test` commands and their JSON reports, and the settings `ttsr.judge`, `ttsr.repeatMode` and the `judge` model role named in the README.
- `rules.test.ts` reads `files[].filePath` and `matches[].name` from `ttsr scan --no-gitignore --json`, and `triggered` / `notTriggered` entries (`name`, `question`, `defined.regex`) from `ttsr test --json`.
- On an omp upgrade, expect breakage in the `ttsr scan` (`--no-gitignore`, `--json`) or `ttsr test` (`--source`, `--tool`, `--path`, `--file`, `--json`) flags, in the report shapes, or in how `condition` and `astCondition` are parsed.

## Tests
Run `image=$(make -s image) && podman run --rm -v "$PWD":/repo:ro "$image" bun test extras/tests/code-standards`.
- `beforeAll` writes all pattern and scope snippets into a temporary project whose `.omp/rules` symlinks `rules/`, runs one `omp ttsr scan` for all pattern/scope snippets, one `omp ttsr test` (`a.py`, `x = 1`) for judged-rule registration, and one `omp ttsr test --source tool --tool edit --path a.ts` for tool-edit scope filtering.
- Judged rules are checked via `notTriggered` on `a.py` (`x = 1`), so that test shows only that the question and prefilter load without firing. Neither scope nor the judge's verdict is tested for them; check those live.
- `ttsr test` never calls the judge. Scope is asserted in `scope keeps rules off other languages` (both via `ttsr scan` and via `ttsr test --source tool --tool edit --path a.ts`).
- The test creates and removes its own temp directory; `omp` must be on `PATH`, which the container image provides.
