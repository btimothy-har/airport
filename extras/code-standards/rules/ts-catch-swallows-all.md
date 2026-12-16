---
description: "Narrow a catch to the expected failure before returning a default"
question: "Does this catch block swallow every error, by returning or assigning a default (null, undefined, false, an empty array or object) or continuing a loop, without checking that the error is the one expected failure (for example an error code or instanceof) and without rethrowing or reporting it? A comment does not narrow the catch. It is fine only when the guarded call can fail in just one way and the comment names it (such as parsing a string that may be malformed), or the code is best-effort cleanup whose failure is harmless; file, network, and auth calls can always fail in more than one way."
condition: '\bcatch\s*(?:\([^)]*\))?\s*\{\s*(?:(?://[^\n]*|/\*[\s\S]*?\*/)\s*)*(?:return\b[^;\n]*;?|continue;?|[\w.]+\s*=\s*(?:null|undefined|false|\[\]|\{\})\s*;?)\s*\}'
scope: "tool:edit(*.{ts,tsx,js,jsx}), tool:write(*.{ts,tsx,js,jsx})"
interruptMode: never
---

A catch-all turns permission errors, corrupt data, and bugs into "nothing there". Narrow to the one failure you expect and let the rest propagate.

## Prefer

```ts
// Bad: any failure reads as a missing file
try {
	return JSON.parse(await fs.readFile(file, "utf8"));
} catch {
	return undefined;
}

// Good: only absence is expected
try {
	return JSON.parse(await fs.readFile(file, "utf8"));
} catch (error) {
	if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
	throw error;
}
```

## Exceptions

Best-effort cleanup where any failure is harmless (removing a temp file), or a call that can fail in only one way (parsing a string), with a comment saying so. A comment alone does not make a file, network, or auth call safe to swallow: check the error code there.
