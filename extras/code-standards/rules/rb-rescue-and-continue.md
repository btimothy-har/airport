---
description: "Let unexpected errors raise; rescue only a named, expected failure with a real recovery"
question: "Does this code rescue an error and then only log it, report it, return nil or a default, or skip to the next item, instead of re-raising it or recovering from a specific expected failure?"
condition: '\brescue\b'
scope: "tool:edit(*.rb), tool:write(*.rb)"
interruptMode: never
---

Swallowing unexpected errors hides failures from whoever owns them. An outer handler already reports them, and background jobs keep their default retries. Rescue only a named, expected error and actually recover from it.

## Prefer

```ruby
# Bad: the failure disappears into a log line
begin
  sync_user(user)
rescue StandardError
  Rails.logger.error("sync failed")
end

# Good: rescue the one expected failure and actually recover (a 404)
rescue_from ActiveRecord::RecordNotFound, with: :render_not_found
```

## Exceptions

A per-item batch loop may rescue each item's failure and record it where an operator sees it, then continue with the remaining items.
