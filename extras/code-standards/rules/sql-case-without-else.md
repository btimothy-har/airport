---
description: "CASE over a growing domain needs an ELSE fallback"
question: "Does this code add a CASE expression with no ELSE branch over values that can grow (such as a status, type, or category column), so that an unmatched value would silently become NULL?"
condition: '(?i)\bCASE\b'
scope: "tool:edit(*.sql), tool:write(*.sql)"
interruptMode: never
---

An unmatched value silently becomes NULL, which blanks an enclosing CONCAT or arithmetic, or fails a `not_null` test far from the cause. Add an ELSE fallback; when NULL is intended, write `ELSE NULL` so the intent is visible.

## Prefer

```sql
-- Bad: a newly added status blanks the label
CASE status WHEN 'active' THEN 'Active' WHEN 'paused' THEN 'Paused' END

-- Good: explicit fallback
CASE status WHEN 'active' THEN 'Active' WHEN 'paused' THEN 'Paused' ELSE 'Other' END
```

## Exceptions

Fully enumerated closed domains, such as booleans. For a growing domain that must be exhaustive, prefer a dbt test over an in-model `ERROR()` — a failing materialization is worse than a failing test.
