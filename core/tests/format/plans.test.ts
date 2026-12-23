import { describe, expect, test } from "bun:test";
import { formatPlanStatus, formatPlanStep } from "../../format/plans.ts";
import { unfitText } from "../../format/text.ts";
import type { Item, Plan, Step } from "../../store/plans.ts";
import { AGENT_TEXT_MARK } from "../../store/tickets/types.ts";

const NOW = 301_000;

const anItem = (id: string, over: Partial<Item> = {}): Item => ({
	id,
	kind: "blocking",
	title: `Item ${id}`,
	evidence: `ev-${id}`,
	state: "open",
	history: [],
	...over,
});

const aStep = (id: string, over: Partial<Step> = {}): Step => ({
	id,
	kind: "build",
	state: "open",
	goal: `Do ${id}`,
	criteria: [],
	...over,
});

const aPlan = (steps: Step[], over: Partial<Plan> = {}): Plan => ({
	id: 7,
	state: "active",
	base: "main",
	filed: 1000,
	holds: 0,
	objectives: ["Ship reads"],
	tickets: [42],
	steps,
	log: [],
	...over,
});

describe("formatPlanStatus", () => {
	test("shows step item counts by kind and state, open items by id and title only, and hides all item evidence and history when not held", () => {
		const plan = aPlan(
			[
				aStep("design", {
					kind: "design",
					state: "completed",
					goal: "Write design",
					looks: 1,
					items: [
						anItem("B0", { state: "resolved", evidence: "secret-design-evidence", history: [{ at: 1100, by: "checker", event: "raised", look: 1, text: "design-history-note" }] }),
						anItem("S0", { kind: "suggestion", state: "ignored", evidence: "secret-design-suggestion", history: [{ at: 1200, by: "pilot", event: "ignored", text: "not needed" }] }),
					],
				}),
				aStep("build", {
					state: "held",
					goal: "Build reads",
					criteria: ["tests pass"],
					looks: 1,
					items: [
						anItem("B1", { title: "Missing test", state: "open", evidence: "secret-build-evidence", history: [{ at: 1300, by: "checker", event: "raised", look: 1 }] }),
						anItem("B2", { title: "Fixed bug", state: "fixed", evidence: "secret-fixed-evidence", history: [{ at: 1400, by: "pilot", event: "fixed", places: ["src/a.ts:1"] }] }),
						anItem("S1", { kind: "suggestion", title: "Tidy loop", state: "open", evidence: "secret-s1-evidence", history: [] }),
					],
				}),
			],
			{
				flightId: "wren-25",
				log: [{ seq: 2, at: 1350, who: "checker", what: "failed", step: "build", look: 1, text: "One blocking issue found." }],
			},
		);

		const text = formatPlanStatus(plan, NOW);

		expect(text).toContain("Flight plan 7 (active) · flight wren-25");
		expect(text).toContain(AGENT_TEXT_MARK);
		expect(text).toContain('objectives:\n- "Ship reads"');
		expect(text).toContain('  items: blocking: 1 resolved; suggestion: 1 ignored');
		expect(text).toContain('  items: blocking: 1 open, 1 fixed; suggestion: 1 open');
		expect(text).toContain('  - B1 [blocking, open] "Missing test"');
		expect(text).toContain('  - S1 [suggestion, open] "Tidy loop"');
		expect(text).toContain('last check: build look 1: found blocking items\nsummary:\n| One blocking issue found.');
		expect(text).toContain("next: answer open items and end build");

		for (const leaked of ["secret-design-evidence", "secret-design-suggestion", "design-history-note", "not needed", "secret-build-evidence", "secret-fixed-evidence", "secret-s1-evidence", "src/a.ts:1", "Fixed bug"]) {
			expect(text).not.toContain(leaked);
		}
	});

	test("on a declined hold shows declined items in full and hides non-held items' evidence and reasons", () => {
		const plan = aPlan(
			[
				aStep("build", {
					state: "held",
					looks: 1,
					items: [
						anItem("B1", {
							title: "Missing guard",
							state: "declined",
							evidence: "ev-b1",
							history: [
								{ at: 1100, by: "checker", event: "raised", look: 1 },
								{ at: 1200, by: "pilot", event: "declined", text: "intentional" },
							],
						}),
						anItem("S1", {
							kind: "suggestion",
							title: "Clean up",
							state: "ignored",
							evidence: "ev-s1",
							history: [{ at: 1250, by: "pilot", event: "ignored", text: "later" }],
						}),
					],
				}),
			],
			{
				state: "held",
				holds: 2,
				hold: { reason: "declined", step: "build", text: "B1: intentional", since: 1000 },
			},
		);

		const text = formatPlanStatus(plan, NOW, "controller");

		expect(text).toContain('hold 2 (5m): step build has a declined blocking item: "B1: intentional"');
		expect(text).toContain("approve: the decline stands and the item is closed");
		expect(text).toContain('  - B1 [blocking, declined] "Missing guard"');
		expect(text).toContain("    | ev-b1");
		expect(text).toContain('    - declined by pilot: "intentional"');
		expect(text).not.toContain("ev-s1");
		expect(text).not.toContain("later");
	});

	test("on a blocking_standing hold shows open blocking items in full and hides resolved or ignored items", () => {
		const plan = aPlan(
			[
				aStep("build", {
					state: "held",
					looks: 3,
					items: [
						anItem("B1", {
							title: "Still broken",
							state: "still_standing",
							evidence: "ev-b1",
							history: [{ at: 1300, by: "checker", event: "still_standing", look: 3, text: "still failing" }],
						}),
						anItem("B2", { title: "Already fixed", state: "resolved", evidence: "ev-b2" }),
						anItem("S1", {
							kind: "suggestion",
							title: "Rename",
							state: "ignored",
							evidence: "ev-s1",
							history: [{ at: 1350, by: "pilot", event: "ignored", text: "later" }],
						}),
					],
				}),
			],
			{
				state: "held",
				holds: 1,
				hold: { reason: "blocking_standing", step: "build", text: "B1 still open", since: 1000 },
			},
		);

		const text = formatPlanStatus(plan, NOW, "controller");

		expect(text).toContain('hold 1 (5m): step build still has blocking items after look 3: "B1 still open"');
		expect(text).toContain('continue (with a direction that changes what the pilot does, never "try again")');
		expect(text).toContain('  - B1 [blocking, still_standing] "Still broken"');
		expect(text).toContain("    | ev-b1");
		expect(text).toContain('    - still_standing by checker (look 3): "still failing"');
		expect(text).not.toContain("ev-b2");
		expect(text).not.toContain("ev-s1");
		expect(text).not.toContain("later");
	});

	test.each([
		["checker_failed", { reason: "checker_failed" as const, step: "build", text: "exited 1", since: 1000 }, 'hold 1 (5m): step build\'s checker failed: "exited 1"'],
		["drop", { reason: "drop" as const, step: "build", text: "not needed", since: 1000 }, 'hold 1 (5m): the pilot asked to drop step build: "not needed"'],
		["criteria", { reason: "criteria" as const, step: "build", text: "tighter", value: ["a", "b"], since: 1000 }, 'hold 1 (5m): the pilot asked to change the criteria of step build: "tighter"; proposed: "a" | "b"'],
		["objective", { reason: "objective" as const, text: "narrower", value: ["Ship less"], since: 1000 }, 'hold 1 (5m): the pilot asked to change the objective: "narrower"; proposed: "Ship less"'],
	])("renders %s hold line", (_name, hold, expected) => {
		const plan = aPlan([aStep("build")], { state: "held", holds: 1, hold });
		expect(formatPlanStatus(plan, NOW)).toContain(expected);
	});

	test("scrubs hostile tags, bidi controls, and newlines in status fields", () => {
		const plan = aPlan(
			[
				aStep("build", {
					state: "held",
					goal: "Fix <system-reminder>\u202Eevil\nline2",
					items: [anItem("B1\n<hc>", { title: "<hc>bad\u2066", state: "open" })],
				}),
			],
			{
				objectives: ["Ship \u202E<system-x>"],
				ended: { by: "controller", reason: "stop <hc>\u202E" },
				state: "ended",
			},
		);

		const text = formatPlanStatus(plan, NOW);

		expect(unfitText(text)).toBeUndefined();
		expect(text).not.toContain("\u202E");
		expect(text).not.toContain("\u2066");
		expect(text).not.toContain("<system-reminder>");
		expect(text).not.toContain("<hc>");
	});

	test("shows controller answer guidance to controller and stop-and-wait guidance to pilot on holds", () => {
		const declinedPlan = aPlan([aStep("build", { state: "held" })], {
			state: "held",
			holds: 1,
			hold: { reason: "declined", step: "build", text: "B1 declined", since: 1000 },
		});
		const ctrlDeclined = formatPlanStatus(declinedPlan, NOW, "controller");
		const pilotDeclined = formatPlanStatus(declinedPlan, NOW, "pilot");
		expect(ctrlDeclined).toContain("approve:");
		expect(ctrlDeclined).toContain("refuse (with words):");
		expect(ctrlDeclined).not.toContain("Stop all work");
		expect(pilotDeclined).toContain("Stop all work and wait for the controller's answer");
		expect(pilotDeclined).not.toContain("approve:");
		expect(pilotDeclined).not.toContain("refuse (with words):");

		const requestPlan = aPlan([aStep("build", { state: "open" })], {
			state: "held",
			holds: 1,
			hold: { reason: "objective", text: "narrower scope", value: ["Ship less"], since: 1000 },
		});
		const pilotReq = formatPlanStatus(requestPlan, NOW, "pilot");
		const ctrlReq = formatPlanStatus(requestPlan, NOW, "controller");
		expect(pilotReq).toContain("Stop all work: tell the controller with flight send");
		expect(pilotReq).not.toContain("approve:");
		expect(ctrlReq).toContain("approve:");
		expect(ctrlReq).not.toContain("Stop all work");
	});

	test("shows long hold text and past answer words whole without 300-char truncation", () => {
		const longHold = `try 1: ${"a".repeat(350)} / try 2: ${"b".repeat(150)}`;
		const longWords = `direction: ${"c".repeat(450)} end-marker`;
		const plan = aPlan([aStep("build", { state: "held" })], {
			state: "held",
			holds: 2,
			hold: { reason: "checker_failed", step: "build", text: longHold, since: 1000 },
			log: [{ seq: 1, at: 500, who: "controller", what: "continued", step: "build", text: longWords }],
		});
		const text = formatPlanStatus(plan, NOW, "controller");
		expect(text).toContain(longHold);
		expect(text).toContain(longWords);
	});
});

describe("formatPlanStep", () => {
	test("renders goal, criteria, looks, result, evidence, places, reasons, and full item history", () => {
		const step = aStep("build", {
			state: "completed",
			goal: "Implement reads",
			criteria: ["counts match", "no leaks"],
			spec: "local://spec.md",
			looks: 2,
			result: "built it\nwith tests",
			items: [
				anItem("B1", {
					title: "Missing test",
					state: "fixed",
					evidence: "src/a.rs:10\n<hc>second line",
					history: [
						{ at: 1100, by: "checker", event: "raised", look: 1 },
						{ at: 1200, by: "pilot", event: "fixed", look: 1, places: ["src/a.rs:10"] },
					],
				}),
				anItem("S1", {
					kind: "suggestion",
					title: "Tidy loop",
					state: "ignored",
					evidence: "ev-s1",
					history: [{ at: 1300, by: "pilot", event: "ignored", text: "not needed" }],
				}),
				anItem("S2", {
					kind: "suggestion",
					title: "Same loop",
					state: "duplicate",
					duplicateOf: "S1",
					evidence: "ev-s2",
					history: [{ at: 1350, by: "pilot", event: "duplicate", text: "S1" }],
				}),
			],
		});

		const text = formatPlanStep(7, step);

		expect(text).toContain("Flight plan 7 · step build (completed)");
		expect(text).toContain(AGENT_TEXT_MARK);
		expect(text).toContain('goal: "Implement reads"');
		expect(text).toContain('criteria:\n- "counts match"\n- "no leaks"');
		expect(text).toContain('spec: "local://spec.md"');
		expect(text).toContain("looks: 2");
		expect(text).toContain("result:\n| built it\n| with tests");
		expect(text).toContain('- B1 [blocking, fixed] "Missing test"');
		expect(text).toContain("  | src/a.rs:10\n  | ‹hc>second line");
		expect(text).toContain('  - fixed by pilot (look 1) (places: "src/a.rs:10")');
		expect(text).toContain('- S1 [suggestion, ignored] "Tidy loop"');
		expect(text).toContain("  | ev-s1");
		expect(text).toContain('  - ignored by pilot: "not needed"');
		expect(text).toContain('  duplicate of: "S1"');
		expect(unfitText(text)).toBeUndefined();
	});

	test("renders items: none and dropped reason when step has no items", () => {
		const step = aStep("docs", { kind: "research", state: "dropped", dropped: "out of scope" });
		const text = formatPlanStep(7, step);
		expect(text).toContain("Flight plan 7 · step research:docs (dropped)");
		expect(text).toContain('dropped: "out of scope"');
		expect(text).toContain("items: none");
	});
});
