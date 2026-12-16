---
description: "Don't guard against states the code already rules out"
question: "Does this code add a guard, fallback default, nil/None/null check, safe navigation, or narrow except/catch/rescue for a state that the lines shown already rule out, such as a value assigned or checked a few lines earlier, a lookup that already raises when missing, a condition implied by an earlier check, or a branch that can never run?"
condition: '\?\?\s*(?:\[\]|\{\}|""|''''|0|false|null|undefined)|\bor\s+(?:\[\]|\{\}|""|(?:0|None)\b)|\bexcept\s+(?:Index|Key|Attribute)Error\b|if\s*\(\s*!\s*[\w.]+\s*\)\s*(?:return|throw)\b|if\s+[\w.]+\s+is\s+None\s*:\s*\n\s*(?:return|raise)\b|&\.|\.nil\?|\.blank\?|\.present\?|\bArray\(|\|\|\s*(?:\[\]|\{\})'
scope: "tool:edit(*.{py,ts,tsx,js,jsx,rb}), tool:write(*.{py,ts,tsx,js,jsx,rb})"
interruptMode: never
---

A guard for a state that cannot happen tells the reader it can, hides the real invariant, and adds a branch no test can reach. Trust values you just built or checked, and let a broken invariant raise.

## Prefer

```python
# Bad: sizes was built on the line above and is never None
sizes = [len(batch.items) for batch in batches]
if sizes is None:
    return []
return sizes or []

# Good
return [len(batch.items) for batch in batches]
```

## Exceptions

Data from outside the program (user input, files, APIs, nullable columns, legacy records) can be missing or malformed; guarding it at the boundary is correct.
