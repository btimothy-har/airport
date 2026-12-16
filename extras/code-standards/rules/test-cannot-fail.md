---
description: "Every test must be able to fail when the application rule breaks"
question: "Could this test pass even when the application code is wrong, because it only checks framework or library behaviour, a constant or configuration value, or a value the test itself just set; compares a value with itself or with the same formula the implementation uses; asserts only that a value exists or is truthy when its expected value is knowable; or returns or skips before its assertions run?"
scope: "tool:edit(test_*.py), tool:write(test_*.py), tool:edit(*_test.py), tool:write(*_test.py), tool:edit(*_test.rb), tool:write(*_test.rb), tool:edit(*_spec.rb), tool:write(*_spec.rb), tool:edit(*.test.{ts,tsx,js,jsx}), tool:write(*.test.{ts,tsx,js,jsx}), tool:edit(*.spec.{ts,tsx,js,jsx}), tool:write(*.spec.{ts,tsx,js,jsx})"
interruptMode: never
---

A test that cannot fail proves nothing. Delete it, or replace it with a test that fails when the application rule breaks.

## Prefer

```python
# Bad: passes no matter what the app does
def test_retry_limit():
    assert MAX_RETRIES == 3

# Good: fails when the rule breaks
def test_retry_limit():
    job = RetryingJob(max_retries=MAX_RETRIES)
    with pytest.raises(ExhaustedError):
        job.run_until_exhausted()
```

## Exceptions

A deliberate parity or drift test that pins a value another system depends on.
