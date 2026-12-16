---
description: "Filter in the source CTE, before joins and aggregations"
question: "Does this query filter rows in WHERE or HAVING after a join or aggregation, when the same filter could be applied earlier to the source table or CTE?"
condition: '(?i)\b(?:join|group\s+by)\b'
scope: "tool:edit(*.sql), tool:write(*.sql)"
interruptMode: never
---

Filtering late makes the engine join and aggregate rows it then throws away, and hides which population the query is really about.

## Prefer

```sql
-- Bad: joins every event, then keeps one year
SELECT
  c.customer_id,
  COUNT(*) AS events,
FROM customers AS c
INNER JOIN events AS e
  ON c.customer_id = e.customer_id
WHERE e.event_date >= '2026-01-01'
GROUP BY c.customer_id

-- Good: the source CTE states the population
WITH events_2026 AS (
  SELECT
    customer_id,
  FROM events
  WHERE event_date >= '2026-01-01'
)
SELECT
  c.customer_id,
  COUNT(*) AS events,
FROM customers AS c
INNER JOIN events_2026 AS e
  ON c.customer_id = e.customer_id
GROUP BY c.customer_id
```

## Exceptions

Filters that depend on the join or aggregate itself: anti-joins (`WHERE right.key IS NULL`), `HAVING COUNT(*) > n`, and predicates across columns from both sides.
