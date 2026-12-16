---
description: "Tests assert observable behaviour, not that a mock or spy was called"
question: "Does this test assert that a mock, spy, or callback was called, or with which arguments, where it could instead assert a return value, output, or stored state the caller can observe? A call that is itself an outbound side effect with no other observable result, such as sending a message, does not count."
condition: '\btoHaveBeenCalled(?:Times|With)?\b|\btoHaveBeenNthCalledWith\b|\btoHaveBeenLastCalledWith\b|\.mock\.(?:calls|results)\b'
scope: "tool:edit(*.test.{ts,tsx,js,jsx}), tool:write(*.test.{ts,tsx,js,jsx}), tool:edit(*.spec.{ts,tsx,js,jsx}), tool:write(*.spec.{ts,tsx,js,jsx})"
interruptMode: never
---

A test that checks which collaborator was called with which arguments re-states the implementation. It breaks on every refactor and passes when the behaviour is wrong.

## Prefer

```ts
// Bad: asserts the wiring
const save = vi.fn();
await register({ save }, "a@example.com");
expect(save).toHaveBeenCalledWith({ email: "a@example.com" });

// Good: asserts the outcome
const repo = new InMemoryUserRepo();
await register(repo, "a@example.com");
expect(repo.findByEmail("a@example.com")?.email).toBe("a@example.com");
```

## Exceptions

The call is the behaviour: an external side effect with no observable state, such as sending a message or emitting a metric, at a boundary you cannot fake more faithfully.
