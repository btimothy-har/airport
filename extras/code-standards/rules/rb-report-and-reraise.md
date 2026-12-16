---
description: "Report an error or re-raise it; doing both double-reports"
question: "Does this code report or log an error (for example Rails.error.report, an error tracker, or logger.error) and then re-raise the same error?"
condition: '(?s)\brescue\b.*\braise\b'
scope: "tool:edit(*.rb), tool:write(*.rb)"
interruptMode: never
---

Whoever handles the re-raised error reports it too, so every failure gets reported twice and counts inflate. Re-raise — optionally wrapped with added context — or handle it fully and report it, not both.

## Prefer

```ruby
# Bad: reported here and again by the handler upstream
rescue RateLimitError => e
  Rails.error.report(e)
  raise
end

# Good: add context, let the outer handler report
rescue RateLimitError => e
  raise SyncFailed.new("sync failed for #{user.id}"), cause: e
end
```
