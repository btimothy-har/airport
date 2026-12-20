# watchdog

Global omp advisor roster: three watchdogs, each checking for one kind of problem, instead of one generic advisor. This is an agent-dir file, not a plugin. The airport's install lays `WATCHDOG.yml` into the omp agent dir (`PI_CODING_AGENT_DIR`, else `~/.omp/agent`), where omp loads it for every session. A `WATCHDOG.yml` that is already there and was not laid by the install is yours: it is left as it is, and the install says so.

The advisor subsystem must be on (`advisor.enabled: true`, `/advisor on`, or `--advisor`). `/advisor status` lists each watchdog; `/advisor configure` edits the installed copy, which the install then leaves to you (it lays a new copy only over one it laid itself and you have not changed). To remove the roster, see [Uninstall](../../docs/install-and-upgrade.md#uninstall): a deleted `WATCHDOG.yml` is laid again by the next install.

## Watchdogs

| Watchdog | Reviews | Catch-up | Sessions | Watches for |
|---|---|---|---|---|
| Code | every turn | `1` | all | Functional defects in changed code, defensive handling of guaranteed states, failures that look like success, overbuilt code, leftover shims, a second owner or convention, codified-rule deviations, tests weakened to make a run pass |
| Guardrails | every turn | `1` | all | Explicit-rule breaches, irreversible actions, and secret or PII leaks; no nits |
| Direction | final yield | `off` | main | Work drifting from the goal or stalled on it: a neighbouring task, reversed "don't"s, dropped requirements, ignored corrections, approaches on contradicted premises or decisions, scope creep in a bounded request, and going in circles; points to a second opinion when the right direction is unclear |

A watchdog sees one transcript update at a time and sends at most two non-blocker notes, so each one keeps only its focus list and its ownership boundaries. A branch-wide review process, report template, praise, and readability or naming checks have no place in it.

## What earns a watchdog

A watchdog must flag something that changes the work, catch it while the run can still act on it, and cover what nothing else does. That keeps the roster at three:

- **Not watchdogs that review the message, not the work (evidence, clarity).** Acting on their notes means rewriting a reply already sent, so each valid note costs a full reply cycle and each wrong one a cycle for nothing.
- **Not watchdogs that on-demand review covers (tests, security, data).** The review lenses, the `data-model-specialist` agent, and omp's `reviewer` and `security-reviewer` check these at review time. The parts that can't wait are in the roster: a weakened test in Code, a live secret or PII leak in Guardrails.
- **Intent and design are one watchdog, Direction.** Both ask whether the work heads where the user wants; Direction adds going in circles. Overbuilt and naming checks are left to on-demand review.

## Design notes

- **Watchdogs don't know about each other.** Each watchdog gets only the shared rules and its own instructions, with an explicit out-of-scope list instead of references to other watchdogs. Advisors never see each other's notes: every advisor's delta drops all `customType: "advisor"` messages (`src/advisor/runtime.ts`, omp 18.10.4), so naming the roster buys no coordination, and a watchdog can be added or removed without editing the others.
- **Shared instructions add only what the base prompt lacks.** omp's advisor prompt (`src/prompts/advisor/system.md`) already covers citing evidence, preferring silence, not repeating advice, severity definitions, and never policing ambition or asking for clarification. The shared block keeps only staying within the watchdog's concerns, advising only with a finding, ending at once when the trigger is absent, dropping what the agent already fixed, and ignoring problems the agent's work didn't introduce; watchdogs use the base prompt's terse style.
- **Review process is out of scope.** Shared instructions exclude how a `/review` is run; its findings and claims stay with each watchdog.
- **Commits are out of scope.** Shared instructions exclude commit messages, trailers, and commit splitting. Agent commits rewritten with trailers in `eval` cells render to advisors as `eval(py)` (`primaryArgText`, `src/session/session-history-format.ts`, omp 18.10.4), so a watchdog could report an already-fixed missing trailer from the commit agent's warning alone. Pushes, force-pushes, and history rewrites stay with Guardrails.
- **Note cap.** `maxNotesPerUpdate: 2` caps non-blocker notes per watchdog per review; blockers are exempt, and there is no cap across the roster. The cap is a ceiling, so a second real defect found in the same edit isn't dropped.
- **Triggers are self-gating.** omp has no per-advisor trigger: every turn-mode watchdog still makes a model call on every turn. A "Trigger" line only tells the advisor to end its turn without using tools when its problem isn't in the update.
- **Silence is no call.** omp's noise filter drops a note only when the whole normalized note is a stock phrase like "nothing to report" (`src/advisor/emission-guard.ts`, omp 18.10.4; the guard separately drops empty, duplicate, and rate-limited notes), so sentences such as "Silent; the output supports the claim." or "No issue in my lane." reach the agent. Shared instructions allow `advise` only with a verified finding, stated as a positive rule, and checklists say "look for" or "flag" rather than "check each", on the hypothesis that "check each" invites a verdict on every update.
  The base prompt says "silent" without saying how, so the shared instructions name the two channels and give the verdict a place to go: reply `Pass` as plain text, never through `advise`. Plain text is harmless: only `advise` is routed to the agent (`#routeAdvice`, `src/session/session-advisors.ts`), and any assistant message without it is a completed silent review (`getAdvisorTurnError`, `src/advisor/runtime.ts`; omp 18.19.0). The prompt's Advisories section also lists a no-finding note among those the agent ignores.
- **Severity.** The base advisor prompt is fixed; these instructions are appended after it. Watchdogs may only narrow severity: Code and Direction never block, and Guardrails blocks only for a breach, irreversible effect, or leak executing now. Guardrails never sends `nit`, because no-finding nits are what a cheap model produces most and the shared silence rule doesn't stop them; omp has no per-watchdog severity floor, so this is instruction-only.
- **Catch-up (`syncBacklog`).** Every every-turn watchdog uses `1`: the agent waits up to 30 s whenever one of their reviews is still queued, so notes reach it in time to act on, at the cost of occasional stalls.
- **Subagents get every-turn edit review.** Advised subagents load this same roster, and a subagent's final-yield review is wasted: on `yield`, omp only waits for that review to land in the subagent transcript before disposing the session (`src/task/executor.ts`, `disposeSession`, omp 18.13.1), so the subagent never acts on it and the parent never sees it. So Code and Guardrails review every turn with `scope: all`, and Direction is `scope: main`. Subagents run unadvised unless opted in per agent (`task.agentAdvisor` or agent `advisor` frontmatter); `scope` only decides which watchdogs attach once one is. `scope` needs omp 18.16.0 or later: 18.13.1 drops the key without a warning and attaches every watchdog to subagents.
- **Direction sees the conversation, until a reset.** An advisor keeps its own context between reviews: each review appends its delta to the advisor agent's messages (`src/advisor/runtime.ts`, omp 18.18.8). That context resets on several triggers, among them a change to the already-delivered transcript prefix (the likely effect of compaction), an external reset, a session transition, and quarantine recovery. So a final-yield review can see that a reply returns to a point an earlier one reached, but a long run that compacts can lose the earlier exchanges.
- **Models are local, by role.** Each watchdog names a role, never a provider, and the install adds nothing to `config.yml`. `@slow` is omp's built-in "Thinking" role, which every omp has; unassigned, it resolves to omp's built-in model list, and so does `@advisor`, so all three watchdogs run on the same model until you assign one. Assign `slow` a stronger model in `/model` (or in `modelRoles`) to give Direction one:

  | Role | Watchdogs | Why |
  |---|---|---|
  | `@advisor` | Code, Guardrails | One pass per turn per watchdog, so cost per pass dominates |
  | `@slow` | Direction | Once per hand-off, so a stronger model is affordable |

  Noise varies widely by model, so read a new `@advisor` model's notes before trusting it as every-turn.

## Tests

The installer in [`cli/src/extras.rs`](../../cli/src/extras.rs) lays the roster. [`extras/tests/extras-omp.test.ts`](../tests/extras-omp.test.ts) checks that it names only roles the pinned omp resolves with no `config.yml`.
