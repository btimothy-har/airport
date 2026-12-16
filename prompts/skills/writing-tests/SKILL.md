---
name: writing-tests
description: "Use when you write or change tests: finding the interface, the shape of a test, seeing it fail, set-up and repeatable runs, stand-ins, what to assert, tables and properties, changing a test with the behaviour, a test's name, and trimming the tests once they pass"
---

# Writing tests

Tests are code a reader has to hold and a reviewer has to read, and they count in the size of a pull request. A test fails for one reason a user of the code would care about, and its failure says where.

## Finding the interface

Test a behaviour once, at the interface that decides it. That interface is what a consumer calls or reads: a command, a tool, an exported function, a stored row, a written file. Name the consumer first, then write the test as that consumer would use the code.

When the logic sits in a private helper, do not call the helper. Reach it through the public thing that uses it, with an input that makes the helper matter.

```ts
// The slug rules live in a private `slugify`. Test them through `createPost`.
test("a post titled with spaces and capitals gets a lower-case, dashed slug", () => {
	const post = createPost({ title: "Hello  World" });
	expect(post.slug).toBe("hello-world");
});
```

A lower-level test you wrote to find your way through hard code is deleted once the behaviour's test covers it.

## The shape of a test

Three parts, in order: set-up, one act, assertions on the result. A test has no logic of its own: no branch, and no loop that works out the expected value, since the test then repeats the code it checks.

## Seeing it fail

A test is trusted once you have seen it fail for the reason its name gives. Break the behaviour once (revert the fix, flip the condition), watch the test fail on its assertion with a message that points at the cause, then restore the code. A failure from a missing name or import does not count. A test that has never failed may check nothing.

## Set-up

- Find the builders that exist before you write one (a `testing/` folder beside the tests, helpers at the top of the file). Add a builder when a third test needs the same world.
- A test states only what makes it differ from the builder's default.
- Build nothing the assertion does not need.
- A test gives the same result on every run and in any order. Work in a temporary folder the test makes and removes, set the clock to a fixed time, wait on a condition and never on a sleep, make no network call, and leave nothing behind for the next test to find.

## Stand-ins

Replace only what the code does not own: the network, the clock, a model provider, another program. The stand-in answers scripted data, and the test asserts what the code did at its own interface. What the code sent across the boundary is asserted only when sending it is the behaviour, by its content, never by the order or the number of the calls made on the way.

```ts
// The provider is a stand-in that fails the way the real one does.
test("a rate-limited provider leaves the draft unsent and says why", async () => {
	const draft = aDraft();
	const result = await sendDraft(draft, scripted({ status: 429 }));
	expect(result).toEqual({ sent: false, reason: "rate_limited" });
});
```

## What to assert

- The resulting state or structure, with exact values. Expected values come from the requirement, worked out by hand, never copied from what the code printed.
- A whole sentence only where the wording is the behaviour: a message a person or a model reads. Pin that sentence in one test; other tests check a kind, a code or the fragment that tells the case apart.
- Never assert the framework's or a library's behaviour, a constant, a value the test set itself, or the implementation's formula computed again.
- One reason to fail per test.

A weak assertion passes when the code is wrong. Put the strong one beside it in your mind and write that:

```ts
expect(result).toBeDefined();               // weak: passes for any answer
expect(result.total).toBe(1250);            // strong: the exact value, worked out by hand
expect(list.length).toBeGreaterThan(0);     // weak: passes for the wrong items
expect(list.map(item => item.id)).toEqual(["a", "c"]); // strong
```

## Many cases, one test

- Cases that share their set-up and their act and differ in data are one table, a row per case, each row labelled with its case. Each row still fails on its own.
- Two dimensions that are separate in the code are tested apart: N + M cases, not N × M.
- States, orders of events, or a rule that holds in every state are one property test or one table of orders that checks the invariant. Where the spec has a model, each invariant becomes one such test over the rules it cites, not one test per rule.

```ts
test.each([
	["a bare number", "12", 12],
	["a number with spaces", " 12 ", 12],
	["a negative number", "-3", -3],
])("parses %s", (_case, input, expected) => {
	expect(parseCount(input)).toBe(expected);
});
```

## When behaviour changes

The test that covers the behaviour changes in the same commit. Never add a new test beside a stale one that now checks the old behaviour: edit or delete the stale one. A bug the tests missed becomes a row or a change in the test that should have caught it; a new test only when none covers that behaviour. The test for a fix fails when the fix alone is reverted.

## A test's name

The name says the situation and what happens, so that a failure reads as a sentence. No identifier of a spec, a ticket or a plan goes into a name, a comment or the code.

```ts
test("an expired token is refused with 401 and no session is created", () => {}); // situation and result
test("test token 2", () => {});                                                    // says nothing
```

## Once the tests pass: trim

Before the step ends, read the tests you wrote as a whole.

- A later test that repeats an earlier one and adds to it is cut down to its own part. Both stay, so a failure still says where.
- Tests that differ only in data become a table.
- A test whose removal leaves every behaviour still failing some test is deleted.
- Set-up written out three times becomes a builder.

Duplication is a hint, not a command: never fold tests that fail for different reasons into one that hides which.
