---
description: "Name values for what they are, not how they were produced"
question: "Does this code introduce a variable or function name that describes how the value was produced (for example merged_, filtered_, _from_db, temp_, new_) rather than what it is?"
scope: "tool:edit(*.py), tool:write(*.py)"
interruptMode: never
---

Names should survive a change of implementation. `merged_addresses` stops being true the day the merge moves upstream; `addresses` does not.

## Prefer

```python
# Bad
merged_addresses = merge(billing, shipping)
active_users_from_db = fetch_active_from_db()

# Good
addresses = merge(billing, shipping)
users = fetch_active_from_db()
```

## Exceptions

When two values of the same kind coexist and the derivation is what distinguishes them (`raw_rows` versus `rows`, `previous_total` versus `total`).
