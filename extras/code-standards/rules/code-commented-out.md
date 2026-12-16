---
description: "Delete code instead of commenting it out"
question: "Does this code add commented-out code, meaning disabled statements rather than prose comments?"
scope: "tool:edit(*.{py,sql,ts,tsx,js,jsx,go,rs,rb,sh}), tool:write(*.{py,sql,ts,tsx,js,jsx,go,rs,rb,sh})"
interruptMode: never
---

Delete the code. Version control keeps it; a commented-out block only makes readers wonder whether it still matters.

If the old path must stay reachable, keep it as live code behind an explicit flag or config value, and name the condition under which it is removed.

## Exceptions

Short usage examples inside docstrings or doc comments are documentation, not disabled code.
