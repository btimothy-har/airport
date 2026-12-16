---
description: "Pass booleans by keyword, never as bare positional arguments"
question: "Does this code call a function with a bare True or False as a positional argument?"
condition: '[(,][ \t]*(?:True|False)[ \t]*[,)]'
scope: "tool:edit(*.py), tool:write(*.py)"
interruptMode: never
---

A positional `True` or `False` is unreadable at the call site: the reader has to open the definition to learn what it switches.

## Prefer

```python
# Bad
export(report, True, False)

# Good
export(report, include_header=True, overwrite=False)
```

When you own the callee, make the flag keyword-only (`def export(report, *, include_header: bool = True)`) so the call site cannot regress.

## Exceptions

Values in a tuple, list, or other literal, and APIs whose only parameter is the boolean (`set_enabled(True)`).
