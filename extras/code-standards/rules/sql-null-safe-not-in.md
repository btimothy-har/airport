---
description: "Avoid NOT IN with a subquery that can produce NULLs; prefer NOT EXISTS, EXCEPT, or an anti-join"
condition:
  - "(?i)\\bNOT\\s+IN\\s*\\(\\s*(?:SELECT|WITH)\\b"
scope: "tool:edit(*.sql), tool:write(*.sql)"
interruptMode: never
---

Under three-valued logic, `x NOT IN (subquery)` evaluates to NULL — not TRUE — for every row whenever the subquery produces even one NULL, so the predicate filters out everything. This is a common source of silently empty result sets.

NULL-safe alternatives by dialect:

```sql
-- Portable: NOT EXISTS is NULL-safe in every dialect
SELECT c.customer_id
FROM customers AS c
WHERE NOT EXISTS (
  SELECT 1
  FROM orders AS o
  WHERE o.customer_id = c.customer_id
);

-- BigQuery / Snowflake / Postgres: EXCEPT (DISTINCT) is NULL-safe and reads flat
SELECT customer_id FROM customers
EXCEPT DISTINCT
SELECT customer_id FROM orders;

-- Portable: anti-join
SELECT c.customer_id
FROM customers AS c
LEFT JOIN orders AS o
  ON c.customer_id = o.customer_id
WHERE o.customer_id IS NULL;
```

If you keep `NOT IN`, exclude NULLs inside the subquery explicitly: `WHERE customer_id NOT IN (SELECT customer_id FROM orders WHERE customer_id IS NOT NULL)`.

## Exceptions

- `NOT IN` with a literal list (`NOT IN (1, 2, 3)`) contains no NULLs and is fine.
- A subquery over a column constrained `NOT NULL` cannot produce NULLs; the rewrite is then a readability preference, not a correctness fix.
