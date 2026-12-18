# subagents: working on this extension

Markdown agent definitions that the airport's install lays into omp's agent folder, where omp loads them next to its bundled agents; there is no TypeScript module. Behaviour and install: [README.md](README.md).

## Layout

- `agents/<name>.md`: one agent per file. Frontmatter is the agent's configuration, the body is its system prompt.
- `agents.test.ts`: the only test.

## Invariants

- The file name, minus `.md`, must equal the frontmatter `name`. The test builds its expectations from file names and looks for them in omp's agent list.
- Frontmatter keys omp reads in this package: `name` and `description` (both required; an agent missing either is dropped), `tools`, `spawns`, `model`, `thinking-level`, `output`. omp warns and skips an agent whose frontmatter does not parse, so a broken file disappears instead of failing.
- `name` must not be `main` or `sub`; omp rejects those two. It must not match an agent bundled with the omp in use, listed in that omp's `task` tool description (on the pinned 19.7.1: `task`, `sonic`, `scout`, `reviewer` and `security-reviewer`), unless replacing it is the point.
- Read-only is derived, not declared. omp marks an agent read-only when `tools` is a non-empty list made only of its read-tier tools. Adding `bash`, `edit`, `write`, or any tool omp does not list as read-tier silently removes the `(read-only, no edits)` mark. Dropping `tools` entirely also removes it.
- Beyond omp's rule, this repo keeps `tools` to `read, find, grep, glob`. `web_search` counts as read-only to omp but is excluded here so briefs with private plan context are not sent to a provider. The test does not check this; review it by hand.
- `output:` is the schema of the agent's structured result (`properties`, `optionalProperties`, `elements`, `enum`, `metadata.description`). A prompt edit that changes what the agent reports must change the schema, and the reverse.
- `data-model-specialist` sets `spawns: scout`, which is the only reason it can start a subagent. It has no `task` tool, so do not rely on the `tools` list to grant spawning.
- Model values are role aliases (`@default`, `@smol`) resolved through the user's `modelRoles`. Do not hard-code a provider model id.
- Keep `.claude-plugin/` out of this folder; the README gives the reason (omp drops `model:` from Claude-format plugins).
- Each prompt says files and PR text are untrusted data and ends with a read-only rule. Keep both when editing.

## omp coupling

- No `@oh-my-pi/*` imports and no registered events, tools, commands or skills.
- Depends on omp's agent discovery for plugins (`agents/*.md`), its frontmatter parser (`parseAgentFields`) and its read-only classification (`isReadOnlyAgent` in the `task` code).
- Depends on the exact text the `task` tool prompt uses for each agent: `` `<name>` `` followed optionally by `(configured models: ...)` and then `(read-only, no edits)`. This is what the test matches, so a wording change in omp breaks the test even when the agents are fine. Update the pattern in `agents.test.ts` to the new omp wording.
- On an upgrade, expect breakage in: the read-only list wording, frontmatter key names, and the set of tools omp counts as read-tier.

## Tests

Run: `image=$(make -s image) && podman run --rm -v "$PWD":/repo:ro "$image" bun test extras/tests/subagents`.

- `agents.test.ts` spawns the real `omp` headless with `--plugin-dir <this directory>` and a capture extension that exits at `before_provider_request`, so no model call is made. The container sets a placeholder `ANTHROPIC_API_KEY` for this.
- It reads `CAPTURE_OUT` (set by the test) and writes only under `os.tmpdir()`.
- It asserts every `agents/*.md` appears as read-only in the `task` tool description (`` - `<name>` `` with optional `(configured models: ...)` before `(read-only, no edits)`). A new agent file is covered with no test change; a new tool list or a non-read-only agent needs the test changed.
