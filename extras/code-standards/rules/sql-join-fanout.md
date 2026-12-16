---
description: "Pre-aggregate or deduplicate before joins that can multiply rows"
question: "Based only on the SQL shown, can a join multiply rows before an aggregation, without deduplicating or pre-aggregating either side first?"
condition: '(?i)\bjoin\b'
scope: "tool:edit(*.sql), tool:write(*.sql)"
interruptMode: never
---

Joining a one-to-many (or many-to-many) relationship and then aggregating counts or sums the duplicated rows. The query runs and returns plausible, wrong numbers.

## Prefer

```sql
-- Bad: each order is repeated once per line item, inflating revenue
SELECT
  o.customer_id,
  SUM(o.order_total) AS revenue,
FROM orders AS o
INNER JOIN order_items AS i
  ON o.order_id = i.order_id
GROUP BY o.customer_id

-- Good: bring the many side to the join grain first
WITH item_counts AS (
  SELECT
    order_id,
    COUNT(*) AS item_count,
  FROM order_items
  GROUP BY order_id
)
SELECT
  o.customer_id,
  SUM(o.order_total) AS revenue,
  SUM(c.item_count) AS items,
FROM orders AS o
INNER JOIN item_counts AS c
  ON o.order_id = c.order_id
GROUP BY o.customer_id
```

State the grain of each CTE, and confirm it with a uniqueness check when you are unsure.
