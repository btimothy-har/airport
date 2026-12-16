---
description: "Name CTEs for the rows they hold"
question: "Does this query give a CTE a generic name such as a, t1, cte, tmp, temp, or data instead of a name describing the rows it holds?"
condition: '(?i)\b\w+\s+AS\s*\(\s*SELECT\b'
scope: "tool:edit(*.sql), tool:write(*.sql)"
interruptMode: never
---

A CTE name is the only label a reader gets for that step. Name it for its contents and grain so the final SELECT reads as a sentence.

## Prefer

```sql
-- Bad
WITH t1 AS (...), tmp AS (...)

-- Good
WITH active_subscriptions AS (...), subscription_monthly_revenue AS (...)
```

## Exceptions

A closing `final` CTE, by dbt convention.
