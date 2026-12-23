import { describe, expect, test } from "bun:test";
import { formatPlanStep } from "../../format/plans.ts";
import { unfitText } from "../../format/text.ts";
import type { Item, Step } from "../../store/plans.ts";
import { AGENT_TEXT_MARK } from "../../store/tickets/types.ts";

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
