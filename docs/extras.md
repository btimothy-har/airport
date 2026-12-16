# Extras

The skills, rules, agents and advisor roster the install lays into omp's agent folder.

The install lays the airport's extras into omp's agent folder (`PI_CODING_AGENT_DIR`, else `~/.omp/agent`), so that every omp session of yours has them, controllers and flights included:

| Extra | What it is | Laid at |
|---|---|---|
| Engineering | the `pull-request` and `browser-checks` skills and the `/pr` command | `skills/pull-request/`, `skills/browser-checks/`, `commands/pr.md` |
| Code standards | Python, Ruby, TypeScript and SQL rules for omp's TTSR rule engine | `rules/<name>.md` |
| Subagents | the `data-model-specialist` agent, a dbt and SQL data-model reviewer | `agents/data-model-specialist.md` |
| Watchdog | the advisor roster: three watchdogs (Code, Guardrails, Direction) in place of omp's single default advisor; it works while omp's advisor is on (`/advisor on`, or `advisor.enabled: true`) | `WATCHDOG.yml` |

The manifest `<agent folder>/airport-extras.json` records the hash of each file the install wrote, and each file is judged alone: a later install refreshes or removes only a recorded file whose bytes are unchanged, and never overwrites or deletes a file it did not write. It names a file of yours that has an extras file's name (`extras: <file> is yours: left as it is, the airport's copy is not laid`); a file the install wrote and you edited is yours from then on (`extras: <file> was changed by you: left as it is, and no longer the airport's`). A path is the airport's to touch only when each part of it below the agent folder is a real folder and the last a real file; a link anywhere in it makes it the person's.

Controllers and flights get their own prompts from the airport, made at launch from `prompts/templates/CONTROLLER_TEMPLATE.md` and `FLIGHT_TEMPLATE.md` (a flight's personality is in its own template). Every other omp session, a plain one and every subagent included, gets omp's stock prompt: the airport sets no system prompt and no personality for them. The extras above are the only thing the install adds to such a session.
