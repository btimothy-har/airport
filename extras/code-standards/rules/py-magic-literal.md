---
description: "Name unexplained literals as constants or StrEnum members"
question: "Does this code compare against or compute with an unexplained literal that encodes a business rule, threshold, or status/category code, whose meaning should be given a name as a constant or StrEnum member?"
condition: '(?:==|!=|<=|>=|<|>|\bin\b)[ \t]*(?:-?\d|["''])|sleep\([ \t]*\d'
scope: "tool:edit(*.py), tool:write(*.py)"
interruptMode: never
---

A bare `3` or `"A"` hides its meaning and gets duplicated when the value changes.

## Prefer

```python
# Bad
if retries > 3:
    time.sleep(60)
if status == "A":
    ...

# Good
MAX_RETRIES = 3
RETRY_DELAY_SECONDS = 60

class Status(StrEnum):
    ACTIVE = "A"

if retries > MAX_RETRIES:
    time.sleep(RETRY_DELAY_SECONDS)
if status == Status.ACTIVE:
    ...
```

## Exceptions

Self-evident values: `0`, `1`, `-1`, empty strings, and literals in tests that describe the case under test.
One-off tuning values used in a single place with obvious meaning, such as a retry delay or a page size at its only use site, do not need a name.
