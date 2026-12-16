---
description: "Names say which domain thing they hold, not just the shape"
question: "Does this code introduce a variable, function, or method name so generic (such as data, result, results, items, info, response_for, latest, non_empty) that it doesn't say which domain thing it holds or returns?"
scope: "tool:edit(*.{py,rb,ts,tsx,js,jsx}), tool:write(*.{py,rb,ts,tsx,js,jsx})"
interruptMode: never
---

Name the entity, population, or role. Generic names collide as soon as a second lookup dimension arrives: adding `latest_order` next to `latest` forces a rename across the whole call chain.

## Prefer

```python
# Bad: which domain thing?
def latest(conn): ...

# Good
def latest_invoice_for_account(conn, account_id): ...
```

## Exceptions

Tiny scopes where the type is obvious at a glance (lambda, loop, and comprehension variables), conventional names (`self`, `e`, `i`), and framework-mandated names (`call`, `perform`, `render`).
