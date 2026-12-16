---
description: "UNNEST joins must not drop parent rows whose array is empty"
condition: '(?i)(?<!(?:LEFT|RIGHT|FULL|OUTER)\s+)\bJOIN\s+UNNEST\b|,\s*UNNEST\s*\('
scope: "tool:edit(*.sql), tool:write(*.sql)"
interruptMode: never
---

`CROSS JOIN UNNEST`, `INNER JOIN UNNEST` (or a bare `JOIN UNNEST`), and comma-`UNNEST` joins drop parent rows whose array is empty or NULL — a silent row loss in counts and totals. Use `LEFT JOIN UNNEST(...) AS x` when the parent must survive.

## Prefer

```sql
-- Bad: customers with no orders disappear
FROM customers, UNNEST(order_ids) AS order_id

-- Good: every customer survives
FROM customers
LEFT JOIN UNNEST(order_ids) AS order_id
```

## Exceptions

When dropping empty-array parents is intended, say so in a comment. Arrays that are never empty, such as a `GENERATE_DATE_ARRAY` spine, may use a plain join.
