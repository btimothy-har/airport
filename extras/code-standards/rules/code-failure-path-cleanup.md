---
description: "Undo what you acquired when a later step fails"
question: "Does this code acquire a resource or set a marker (file handle, lock, lease, watcher, subscription, listener, temp or renamed file, in-flight flag) and then run a further step that can throw, with no try/finally, context manager, or rollback that releases or restores it if that step fails?"
condition: '\b(?:openSync|createWriteStream|\.watch\(|setInterval\(|flock|acquire\w*|lease\w*|\.listen\(|linkSync|renameSync|inFlight|latch)\b|\b(?:open|acquire|Popen|mkstemp|rename|link|connect)\(|\bin_flight\b|_latch'
scope: "tool:edit(*.{py,ts,tsx,js,jsx}), tool:write(*.{py,ts,tsx,js,jsx})"
interruptMode: never
---

Anything taken before a fallible step must be given back on the failure path. Otherwise one error leaves a leaked handle, a lock nobody holds, or a flag that blocks every later attempt.

## Prefer

```python
# Bad: a failed write leaves the lock held
lock.acquire()
write_batch(rows)
lock.release()

# Good
with lock:
    write_batch(rows)
```

## Exceptions

Ownership passes to the caller or a registry on the next line, and that owner releases it.
