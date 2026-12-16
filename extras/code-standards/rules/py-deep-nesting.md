---
description: "Flatten deep nesting with guard clauses and early returns"
question: "Does this code nest if, for, while, with, or try blocks three or more levels deep where guard clauses or early returns would flatten it?"
condition: '(?m)^(?: {12,}|\t{3,})(?:if|elif|for|while|with|try)\b'
scope: "tool:edit(*.py), tool:write(*.py)"
interruptMode: never
---

Each level of nesting is one more condition the reader holds in mind. Exit early instead.

## Prefer

```python
# Bad
def process(order: Order | None) -> Result:
    if order is not None:
        if order.is_valid():
            if order.items:
                return fulfil(order)
    return Result.skipped()

# Good
def process(order: Order | None) -> Result:
    if order is None or not order.is_valid():
        return Result.skipped()
    if not order.items:
        return Result.skipped()
    return fulfil(order)
```

If guard clauses don't flatten it, extract the inner loop body into a named function.
