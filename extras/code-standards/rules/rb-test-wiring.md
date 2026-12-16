---
description: "Tests assert observable end state, not that a method was called or stubbed"
question: "Does this test assert that a method was called or stubbed instead of asserting the resulting state the caller can observe?"
condition: '\.expects|\.stubs|assert_called|Minitest::Mock|mock\('
scope: "tool:edit(*_test.rb), tool:write(*_test.rb), tool:edit(*_spec.rb), tool:write(*_spec.rb)"
interruptMode: never
---

Create real records, run the code, and assert the end state the caller can observe. A test that asserts the wiring re-states the implementation and breaks on every refactor.

## Prefer

```ruby
# Bad: asserts the wiring
user.expects(:save)
CreateUser.new.call(email: "a@example.com")

# Good: asserts the outcome
CreateUser.new.call(email: "a@example.com")
assert User.exists?(email: "a@example.com")
```

## Exceptions

Stubbing external systems (HTTP, third-party APIs) is required, and asserting the boundary call is fine when sending it is the behaviour.
