---
description: "Keep comments to the non-obvious reason; long prose belongs in docs or the commit"
question: "Does this code add a comment block of five or more lines that reads as documentation (design background, alternatives considered, a catalogue of edge cases, or how other code uses this code) rather than explaining one non-obvious reason or invariant the adjacent code depends on?"
condition: '(?m)(?:^[ \t]*(?://|--|#|\*)[^\n]*\n){5,}'
scope: "tool:edit(*.{py,sql,ts,tsx,js,jsx,rb,sh}), tool:write(*.{py,sql,ts,tsx,js,jsx,rb,sh})"
interruptMode: never
---

A comment earns its lines by saying what the code cannot. One or two lines usually carry the reason. Longer explanations go stale; put design notes in the docs or model description and the history in the commit.

## Prefer

```python
# Bad
# We read the snapshot table here rather than the live table. The live
# table is updated throughout the day, so reading it mid-run gave
# inconsistent totals. Downstream reports also read the snapshot, so
# this keeps them aligned. We considered locking, but it was too slow.
rows = read_snapshot(day)

# Good
# The live table changes mid-run; the snapshot keeps totals consistent.
rows = read_snapshot(day)
```

## Exceptions

A file or module header that documents a public interface, a license header, or one non-obvious invariant (a lock order, a workaround with its reference) that needs the space.
