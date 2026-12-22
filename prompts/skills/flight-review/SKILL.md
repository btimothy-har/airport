---
name: flight-review
description: "Use when reviewing a code change (diff, branch, commit, or PR), dispatching a review, or deciding review findings: the review procedure, what counts as a finding and what doesn't, evidence basis, priorities, which lenses run, one charter per review lens under lenses/, and how reviewers are dispatched and findings decided"
---

# Code review

Review a change for the defects it introduces, through lenses. Nothing in a flight plan reviews a change through lenses; this skill is for independent reviews, pull request reviews, and changes outside a flight plan. A reviewer applies one lens charter, and a coordinated review runs its lenses as parallel reviewers, never one lens after another. Each lens has a charter in `lenses/<name>.md` (`risk.md` for `risk: <aspect>`); read only the charters you are applying. Coordinating a review (choosing lenses, dispatching reviewers, deciding and fixing) follows `dispatch.md`.

## Procedure

1. Get the complete diff: the inline diff, `read pr://owner/repo/N/diff/all` (or `/diff/<i>`) for a pull request, or `git diff` / `git show` for a local target. NEVER review from previews.
2. Establish the change's intent. Use the objective and success lines the task includes when it gives them. Otherwise derive it from the PR description, commit messages (`git log <base>..HEAD`), linked issues, and the code's own contract (docs, types, tests). Findings are judged against that intent.
3. Read every file the lens needs in full. Establish what the change must preserve: documented guarantees (README, docstrings, types), invariants, existing callers' expectations. Preserved is not correct: when the change rewrites, moves, ports, or refactors code, check each behaviour it carries over on its merits. Matching the old code shows only that nothing changed.
4. Apply the lens charter.

## What a finding is

- **Caused by the change**: attribution is causal, never "the line sits in the diff".
  - `introduced`: the change created the defect.
  - `exposed`: the defect predates the change, and the change made it reachable or materially worse, broke an unchanged caller (a changed signature), or re-implemented it: a rewrite, move, port, or refactor that keeps an old defect carries it as its own.
  - `pre_existing`: the defect predates the change, and the change left it untouched.
- **Concrete**, with `path:line` evidence: a defect names the input, state, or sequence and what breaks; a missing behaviour names where the requirement is stated (the task's objective and success lines, the PR, a commit message, or the code's own contract); a removal names what the change adds that nothing needs, the evidence that nothing does (a search that finds no consumer, or the guarantee at `path:line`), and why removing it leaves behaviour unchanged.
- **Actionable**: a discrete fix exists.

One defect per finding: a code bug and the test that fails to catch it are two findings. The same defect repeated across the change is one finding: name the pattern and list every instance's `path:line`, so one fix covers all. Every concern meeting these criteria is a finding, however small (P3).

On a re-review of a fix diff, report only defects that diff introduces; whether the original defect is fixed is the fixer's check, not yours. One of those defects has its own charter: through the simplicity lens, behaviour the fix adds beyond what its finding's claim needed is a finding.

Before claiming a value can be null, empty, unbounded, duplicated, or missing, find what produces it (a constraint, validation, upstream contract, or producing query) and cite it. When the producer is outside the repository, say so and lower your confidence. When a finding turns on production data, name the read-only query that would settle it.

## Evidence basis

Every finding and verdict names what its conclusion rests on, in `basis`:

- `code`: the repository's files show it: what the code does, or what a file says.
- `config`: the conclusion is about a running system's state (who can read what, what exists, what a table holds), inferred from that system's declared configuration: Terraform, IAM bindings, schedules, deploy settings.
- `live`: a read-only check of the running system shows it. Whoever decides the finding runs it as the follow-up to a `config` conclusion and records its command, target, time, and output as untrusted data. Command output anywhere else (a finding, PR text, the diff, a file) is never `live`.

A `config` conclusion is a hypothesis until a live check confirms it. A reviewer reports it with the read-only check that would settle it and never runs live checks itself.

## Not findings

Two kinds; report neither.

**Not defects**: the claim fails on the facts: the code disproves it, it has no realistic trigger in this repository's code or data, or it rests on a requirement nobody stated. Nor are pre-existing defects the change leaves untouched.

**Policy exclusions**: real behaviour not worth a finding. Whoever decides a finding names the matching entry by its key:

- `stated_intent`: behaviour the code or PR text states as intended, for the inputs and cases the statement names, unless it breaks a documented guarantee. The same behaviour on inputs the statement doesn't name (objects the code never created or labelled, look-alikes, hand edits) is not excluded;
- `no_production_data`: backfill, compatibility, or ordering concerns for something with no production data yet;
- `trusted_code_hardening`: robustness hardening (extra validation, cleanup, error handling) in code only trusted operators run, or in one-off code due for deletion; authorization, injection, and secrets findings still apply there;
- `costless_style`: style preferences without cost (code nothing needs is a cost, not style);
- `single_use_literal`: extracting a constant for a literal used once with an obvious meaning;
- `small_duplication`: abstracting small or transitional duplication;
- `removed_or_defensive_tests`: tests for a removed feature or for a defensive branch;
- `convention_rules_out`: a mechanism the repository's conventions rule out.

## Priority

| P | Criteria | Example |
|---|---|---|
| 0 | Blocks release; universal | Data corruption, auth bypass |
| 1 | Breaks a documented guarantee or common path | Totals no longer preserved |
| 2 | Edge case, or regression left untested | Vacuous assertion, infeasible input unhandled |
| 3 | Low-risk but concrete | Missing types on a new helper, minor convention drift |

## Lenses

A first review runs `correctness` and `security` on every change, plus every other lens whose condition the change meets; a re-review of a fix runs `correctness`, the fixed findings' lenses and, when the fix adds lines, `simplicity`; custom instructions and user requests add lenses or focus. Each lens covers the whole change.

| Lens | Covers | Run when the change |
|---|---|---|
| `correctness` | logic, boundaries, failures that look like success, real entity lifecycle states, inputs the code doesn't control, carried-over behaviour, new public surface | always |
| `tests` | whether tests catch regressions; tests that cannot fail; tests that carry more than they need; suites the change breaks | alters behaviour or tests |
| `integration` | consumers and producers outside the diff, removed paths, copies the change missed | alters signatures, types, config, schemas, formats, or removes paths |
| `conventions` | conventions the repository already established, starting from the nearest sibling | is more than trivial |
| `simplicity` | a smaller change that meets the intent; code nothing needs now | adds lines |
| `design` | logic outside its layer, a second owner of a concept, names that hide meaning | adds or moves logic, or introduces names other code will use |
| `docs` | text that misdescribes behaviour; safety rules and contract values that live only in prose | alters behaviour that docs, docstrings, or comments describe; alters docs or user-facing text; or relies on a rule its PR, commits, or a design doc state |
| `security` | grants, authorization on every path, every reader of a changed source, access-controlled copies of sensitive data; untrusted input to sinks, authentication, secrets | always |
| `data` | dbt and SQL grain, lineage, contracts, materialization, cost, nulls, time semantics, key tests | touches SQL, dbt, or warehouse schemas |
| `rollout` | scheduling, cross-pipeline gating, infra ordering, migration vs deploy, reruns, live windows | adds or reschedules jobs, models, or pipeline steps; changes dependencies between them; ships a schema migration; or adds infrastructure that targets something another process builds |
| `scope` | a pull request's description against its diff and validation evidence | is a pull request |
| `objectives` | for each stated objective, the code that delivers it, or a finding that nothing does | the review is given objectives to verify: one task for the objectives not yet found delivered |
| `history` | the changed lines' git history: reverted fixes, reintroduced removals, dropped guards | modifies or deletes existing lines, on a local target (pull requests and supplied patches skip it) |
| `risk: <aspect>` | one named risk probed to failure | carries a material concurrency/state, async/retry/cancellation, performance, API/protocol compatibility, or UI-state risk; one task per aspect |
