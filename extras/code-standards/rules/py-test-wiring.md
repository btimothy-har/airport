---
description: "Tests assert observable behaviour, not mock calls or wiring"
question: "Does this test assert on how mocks were called or on internal wiring, rather than on results the caller can observe?"
condition: 'assert_called|assert_has_calls|assert_any_call|call_args|call_count|Mock\(|patch\('
scope: "tool:edit(test_*.py), tool:write(test_*.py), tool:edit(*_test.py), tool:write(*_test.py)"
interruptMode: never
---

A test that checks which collaborator was called with which arguments re-states the implementation. It breaks on every refactor and passes when the behaviour is wrong.

## Prefer

```python
# Bad: asserts the wiring
repo = Mock()
register(repo, "a@example.com")
repo.save.assert_called_once_with(User(email="a@example.com"))

# Good: asserts the outcome
repo = InMemoryUserRepo()
register(repo, "a@example.com")
assert repo.get_by_email("a@example.com") is not None
```

## Exceptions

The call is the behaviour: an external side effect with no observable state, such as sending an email or emitting a metric, at a boundary you cannot fake more faithfully.
