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
- No omp imports. The coupling is the rule frontmatter schema (`description`, `condition`, `astCondition`, `question`, `scope`, `interruptMode`), the `scope` selector syntax, the `omp ttsr test` command and its JSON report, and the settings `ttsr.judge`, `ttsr.repeatMode` and the `judge` model role named in the README.
- `rules.test.ts` reads these fields from the report: `triggered` and `notTriggered` lists whose entries carry `name`, `question` and `defined.regex`.
- On an omp upgrade, expect breakage in the `ttsr test` flags (`--rule`, `--source`, `--tool`, `--path`, `--file`, `--json`), in the report shape, or in how `condition` and `astCondition` are parsed.

## Tests
Run `image=$(make -s image) && podman run --rm -v "$PWD":/repo:ro "$image" bun test extras/tests/code-standards`.
- Every test except `every pattern rule has a case` spawns the real `omp ttsr test` with the rule file, `--source tool --tool edit`, and the snippet on stdin.
- Judged rules are exercised with the path `a.py` and the snippet `x = 1`, so that test shows only that the question and prefilter load. Neither scope nor the judge's verdict is tested for them; check those live.
- `ttsr test` never calls the judge. Scope is asserted only in `scope keeps rules off other languages`: two assertions on pattern rules, plus one on a judged rule that can never report as triggered, which proves nothing.
- The test needs no fixtures or env vars and writes nothing; `omp` must be on `PATH`, which the container image provides.
