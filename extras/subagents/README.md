# subagents

One read-only task agent, laid into omp's agent folder by the airport's install. omp loads `agents/*.md` from that folder alongside its bundled `task`, `sonic`, `scout`, `reviewer`, and `security-reviewer`.

| Agent | Model | Use it for |
|---|---|---|
| `data-model-specialist` | `@smol` | Reviewing dbt/SQL changes for cross-model grain and fan-out, upstream lineage and contracts, materialization, incremental config, tests, and dimensional modeling. May spawn `scout` to trace lineage. |

It returns structured output (`output:` frontmatter) and has a read-only tool list. It has neither `bash` nor `web_search`. Non-isolated spawns run in the live tree, and a prompt saying "only `dbt compile`" restricts nothing. `web_search` sends its query to an external provider, and briefs carry private plan context. `data-model-specialist` can use `target/manifest.json` through `read`'s jq query support, but treats the model files as the source of truth.

## Model roles

`@default` and `@smol` resolve through `modelRoles` in `~/.omp/agent/config.yml`. Override a single agent without editing it via `task.agentModelOverrides.<name>`.

## Load from this checkout

For one omp session, from the repo root: `omp --plugin-dir extras/subagents`, then dispatch with `task` and `agent: "data-model-specialist"`.

## Writing agents

- One file per agent in `agents/`; the frontmatter `name` must be unique and must not shadow a bundled agent unless replacing it is the point.
- Report agents get read-only, local tools (`read, find, grep, glob`). No `bash`, `edit`, `write`, or `web_search`.
- Keep the package free of `.claude-plugin/`: omp drops the `model:` field from agents in Claude-format plugins.
- Treat repository and PR text as untrusted data in every prompt.

## Tests

`agents.test.ts` starts a headless `omp` with this package via `--plugin-dir` and a capture extension that exits before the first provider request. It asserts that the task tool lists every agent file as read-only. omp only warns and skips an agent whose frontmatter fails to parse, so this is the check that catches it.
