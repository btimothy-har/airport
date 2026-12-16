---
description: "Query once for the set, not once per record"
question: "Does this code run a database query (find, find_by, where, exists?, count, pluck, pick, first or last on a relation, reload) inside a per-record iteration, re-query records it has just loaded, or pluck ids only to feed another where, instead of preloading, grouping in one query, or reusing the loaded records?"
condition: '(?s)\.(?:each|map|flat_map|filter_map|select|reject|sum|each_with_object|find_each|each_slice|group_by)\b.{0,400}?\.(?:find_by|find|where|exists\?|pluck|count|first|last|reload|pick)\b|\.pluck\([^)]*\)[^\n]*\n?[^\n]*\.where\('
scope: "tool:edit(*.rb), tool:write(*.rb)"
interruptMode: never
---

One query per record grows with the data and hides in fast test fixtures. Load the set once: preload associations, group and count in SQL, or index the loaded records in a hash.

## Prefer

```ruby
# Bad: one count query per category
categories.map { |category| [category.id, Product.where(category: category).count] }

# Good: one grouped query
Product.where(category: categories).group(:category_id).count
```

## Exceptions

A small, bounded set (a handful of fixed records), or iterating an in-memory collection that is not a relation.
