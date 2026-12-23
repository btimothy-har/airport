# code-standards

Python, Ruby, TypeScript and SQL code standards, delivered through omp's TTSR rule engine. The airport's install lays `rules/*.md` into omp's agent folder; there is no extension code.

| Kind | Trigger | Rules |
|---|---|---|
| Pattern | `condition` regex or `astCondition` on edit/write of `*.py` / `*.ts(x)` / `*.js(x)` / `*.sql` | `py-no-*`, `py-legacy-typing`, `ts-no-*`, `sql-*` (except the four below) |
| Judged | `question` answered by the `judge` model role after each edit/write completes, optionally gated by a `condition` prefilter | `code-redundant-comment`, `code-commented-out`, `code-history-comment`, `code-long-comment`, `code-generic-name`, `code-impossible-state-guard`, `code-repeated-block`, `code-failure-path-cleanup`, `py-bool-positional`, `py-bool-mode-param`, `py-untyped-boundary`, `py-magic-literal`, `py-how-naming`, `py-deep-nesting`, `py-test-wiring`, `ts-test-wiring`, `ts-catch-swallows-all`, `rb-rescue-and-continue`, `rb-report-and-reraise`, `rb-test-wiring`, `rb-query-in-loop`, `rb-controller-test-markup`, `rb-test-setup-by-update`, `test-cannot-fail`, `sql-join-fanout`, `sql-late-filter`, `sql-opaque-cte`, `sql-case-without-else` |

Every rule uses `interruptMode: never`: a match never blocks the write. The agent gets the rule body as a reminder after the tool result (pattern rules) or as an aside once the judge flags the output (judged rules). With omp's default `ttsr.repeatMode: once`, each rule fires at most once per session.

## Requirements

Judged rules only run when the `judge` role resolves to omp's own native judge model (jev) under `ttsr.judge: auto`, or to any model under `ttsr.judge: on`. If that model's credentials are missing, `auto` skips judged rules without logging anything; pattern rules still apply.

## Load from this checkout

For one omp session, from the repo root: `omp --plugin-dir extras/code-standards`. `omp ttsr list` should then show the rules.

## Writing rules

- One file per rule, flat in `rules/`; the filename is the rule name.
- Body: the fix, one bad → good example, and the legitimate exceptions. The body is what the agent reads after a match; the judge never sees it.
- Judged rules: `question` is one yes/no question where **yes means violation**, answerable from the edited lines alone. The judge sees only the lines the edit adds to one file, not the rest of the file or the conversation. Ask about one concern per rule. Add a `condition` when a cheap regex can rule out irrelevant edits.
- Pattern rules: add a violating and a clean case to `PATTERN_CASES` in `rules.test.ts`. The test fails if a pattern rule has no case.

## Tests

`rules.test.ts` runs `omp ttsr scan` and `omp ttsr test` against the installed omp. Pattern rules must fire on their violating snippet and stay quiet on the clean one, and rules must stay off files outside their scope. Judged rules must register their question and compile their prefilter. `ttsr test` never calls the judge, so judged verdicts are verified live, not in the test suite.
