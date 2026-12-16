---
description: "State a repeated block once instead of copying it"
question: "Does this edit write the same multi-line block, call sequence, or message text three or more times, or two near-identical branches that differ only in a value, where a loop, a lookup table, or one shared function would state it once?"
condition: '(?m)^[ \t]*(\S[^\n]{24,})\n(?:[^\n]*\n){0,30}?[ \t]*\1\n'
scope: "tool:edit(*.{py,ts,tsx,js,jsx,rb,sh}), tool:write(*.{py,ts,tsx,js,jsx,rb,sh})"
interruptMode: never
---

Copies drift apart, and every later fix has to find all of them. When the same steps appear three times, or two branches differ only in a value, name the variation and write the steps once.

## Prefer

```ts
// Bad: the same sequence per format
if (format === "csv") {
	const body = render(rows, csvWriter);
	await upload(`${name}.csv`, body);
	log.info("exported", { name, format });
} else if (format === "json") {
	const body = render(rows, jsonWriter);
	await upload(`${name}.json`, body);
	log.info("exported", { name, format });
}

// Good: the variation is data
const writer = WRITERS[format];
await upload(`${name}.${format}`, render(rows, writer));
log.info("exported", { name, format });
```

## Exceptions

Table-driven test cases, and blocks that look alike but would change for different reasons. Two similar lines are fine; don't extract a helper for them.
