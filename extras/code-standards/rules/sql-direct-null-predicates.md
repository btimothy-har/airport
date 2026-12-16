---
description: "Drop redundant COALESCE/IF/CASE wrappers around IS NULL / IS NOT NULL — the predicate is already boolean"
condition:
  - "(?i)\\bCOALESCE\\s*\\([^)]*\\bIS\\s+(NOT\\s+)?NULL\\s*,\\s*(TRUE|FALSE)\\s*\\)"
  - "(?i)\\bIF\\s*\\([^)]*\\bIS\\s+(?:NOT\\s+)?NULL\\s*,\\s*TRUE\\s*,\\s*FALSE\\s*\\)"
  - "(?i)\\bIF\\s*\\([^)]*\\bIS\\s+(?:NOT\\s+)?NULL\\s*,\\s*FALSE\\s*,\\s*TRUE\\s*\\)"
  - "(?i)\\bCASE\\s+WHEN\\b[\\s\\S]{0,120}?\\bIS\\s+(?:NOT\\s+)?NULL\\b\\s+THEN\\s+TRUE\\s+ELSE\\s+FALSE\\s+END\\b"
  - "(?i)\\bCASE\\s+WHEN\\b[\\s\\S]{0,120}?\\bIS\\s+(?:NOT\\s+)?NULL\\b\\s+THEN\\s+FALSE\\s+ELSE\\s+TRUE\\s+END\\b"
scope: "tool:edit(*.sql), tool:write(*.sql)"
interruptMode: never
---

`IS NULL` and `IS NOT NULL` are the one family of SQL predicates that never produce NULL — they always return TRUE or FALSE. Wrapping them in `COALESCE(..., FALSE)`, `IF(..., TRUE, FALSE)`, or `CASE WHEN ... THEN TRUE ELSE FALSE END` adds a layer that computes the same predicate or its direct inverse:

```sql
-- Bad: wrappers around an already-boolean predicate
SELECT
  COALESCE(canceled_at IS NULL, FALSE) AS is_active_subscription,
  IF(discount_code IS NOT NULL, TRUE, FALSE) AS has_discount,
  CASE WHEN payment_method_id IS NULL THEN TRUE ELSE FALSE END AS is_missing_payment_method
FROM subscriptions

-- Good: direct boolean expressions
SELECT
  canceled_at IS NULL AS is_active_subscription,
  discount_code IS NOT NULL AS has_discount,
  payment_method_id IS NULL AS is_missing_payment_method
FROM subscriptions
```

This holds in BigQuery (`IF`, `IFNULL`, `COALESCE`), Postgres, Snowflake, MySQL, and standard SQL — a direct predicate works everywhere `IS NULL` does.

## Exceptions

- `COALESCE(bool_col, FALSE)` on a nullable boolean *column* is a different pattern and is fine — there the column itself can be NULL, which is exactly what the `COALESCE` is for.
- Wrappers whose branches produce non-boolean values (`IF(x IS NULL, 'missing', 'present')`) are not redundant.
- If a dialect without a native boolean type needs integers, convert deliberately (e.g. `CAST(x IS NULL AS INT64)` in BigQuery, `CASE WHEN x IS NULL THEN 1 ELSE 0 END` elsewhere) rather than reaching for a wrapper by habit.
