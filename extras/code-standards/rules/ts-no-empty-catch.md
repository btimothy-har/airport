---
description: "Empty catch blocks and no-op .catch handlers make failures look like empty data"
condition: '\.catch\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)?\s*=>\s*(?:\{\s*\}|(?:null|undefined|\[\s*\])\s*\))|\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}'
scope: "tool:edit(*.{ts,tsx,js,jsx}), tool:write(*.{ts,tsx,js,jsx})"
interruptMode: never
---

An empty catch makes a failed load look like empty data: the caller cannot tell "nothing there" from "the request blew up". Handle the error, surface an error state, or let it propagate.

## Prefer

```ts
// Bad: a failed fetch is indistinguishable from an empty list
const rows = await fetchRows().catch(() => []);

// Good: let the caller's error boundary handle it
const rows = await fetchRows();
```

## Exceptions

Genuinely best-effort side effects may ignore the failure — write a comment saying why it is safe to ignore.
