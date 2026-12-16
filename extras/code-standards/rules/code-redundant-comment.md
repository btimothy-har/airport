---
description: "Comments explain why, never what the adjacent code already says"
question: "Does this code add a comment that only restates what the adjacent code does, without giving a reason, constraint, or reference?"
scope: "tool:edit(*.{py,sql,ts,tsx,js,jsx,go,rs,rb,sh}), tool:write(*.{py,sql,ts,tsx,js,jsx,go,rs,rb,sh})"
interruptMode: never
---

Delete comments that narrate the code. If the code needs narrating, rename or restructure it instead.

Keep a comment only when it carries something the code cannot: why an approach was chosen, an ordering constraint, a workaround (with a link to the bug or limitation), or a business rule.

```python
# Bad: restates the line
# Increment the retry counter
retries += 1

# Good: explains the non-obvious constraint
# The vendor API counts the first call as a retry; start at 1 to match its limit.
retries = 1
```
