---
description: "Comments explain the current code; history belongs in the commit and PR"
question: "Does this code add a comment that narrates change history, compares with a previous version or approach, or cites a PR, ticket, or plan, instead of explaining the current code?"
scope: "tool:edit(*.{py,sql,ts,tsx,js,jsx,go,rs,rb,sh}), tool:write(*.{py,sql,ts,tsx,js,jsx,go,rs,rb,sh})"
interruptMode: never
---

Comments that narrate what changed ("previously we…", "moved from X to Y", "see PR #1") go stale the day after the merge. `git blame` and the commit or PR already keep the history.

## Prefer

```python
# Bad: narrates history
# We used to use sidekiq-cron; switched to the scheduler in PR #1.

# Good: explains the current constraint
# Must run after the nightly import finishes.
```

## Exceptions

A workaround comment may link the external bug or limitation that forces the workaround.
