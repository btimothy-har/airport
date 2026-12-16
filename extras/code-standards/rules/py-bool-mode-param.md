---
description: "Split functions whose boolean parameter switches between two behaviours"
question: "Does this code define a function with a boolean parameter that switches it between two different behaviours?"
condition: ':[ \t]*bool\b'
scope: "tool:edit(*.py), tool:write(*.py)"
interruptMode: never
---

A boolean that selects between two code paths means the function does two jobs. Callers have to know which path they want anyway, so give each path its own name.

## Prefer

```python
# Bad
def load_users(include_inactive: bool) -> list[User]:
    if include_inactive:
        return db.all_users()
    return db.active_users()

# Good
def load_active_users() -> list[User]: ...
def load_all_users() -> list[User]: ...
```

With more than two modes, or modes that combine, use a `StrEnum` parameter instead.

## Exceptions

Booleans that tune a single behaviour rather than choosing between two (`strict: bool` on a parser, `dry_run: bool` on a command).
