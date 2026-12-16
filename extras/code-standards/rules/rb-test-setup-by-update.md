---
description: "Create test records in the state the test needs"
question: "Does this test create a record, immediately update that same record to set up its state, and then exercise a different method or request against it, where those attributes could have been passed to the factory or fixture call or a trait instead? A test whose subject is the update itself (its callbacks, validations, or derived fields) does not count."
condition: '(?s)\b(?:create|build|create_list)\([^\n]*\n(?:[^\n]*\n){0,5}?[^\n]*\.update!?\('
scope: "tool:edit(*_test.rb), tool:write(*_test.rb), tool:edit(*_spec.rb), tool:write(*_spec.rb)"
interruptMode: never
---

Create-then-update hides the real starting state: the reader has to replay the setup to know what the record looks like. Build it in the state the test needs.

## Prefer

```ruby
# Bad
order = create(:order)
order.update!(status: :shipped, shipped_at: 1.day.ago)

# Good
order = create(:order, :shipped)
```

## Exceptions

The update is the behaviour under test (a callback or a transition), or it changes an associated record the factory call cannot reach.
