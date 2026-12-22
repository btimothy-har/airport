import { describe, expect, test } from "bun:test";
import type { Item, Plan, Step } from "../../../core/store/plans.ts";
import { counters, headerText, holdLines, timeline, treeRows } from "../../flight/plan-view-model.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 20, 12, 0);
const at = (minutes: number): number => T0 + minutes * MIN;

const B1: Item = {
	id: "B1",
	kind: "blocking",
	title: "Fix crash",
	evidence: "stack trace line 42",
	state: "open",
	history: [{ at: at(2), by: "checker", event: "raised", look: 1 }],
};
const B2: Item = {
	id: "B2",
	kind: "blocking",
	title: "Handle empty input",
	evidence: "src/b.ts:9",
	state: "still_standing",
	history: [{ at: at(2), by: "checker", event: "raised", look: 1 }],
};
const S1: Item = {
	id: "S1",
	kind: "suggestion",
	title: "Rename foo",
	evidence: "foo is vague",
	state: "ignored",
	history: [],
};

const step = (id: string, kind: Step["kind"], over: Partial<Step> = {}): Step => ({
	id,
	kind,
	goal: `${id} goal`,
	criteria: [`${id} works`],
	state: "planned",
	fails: 0,
	holdsAt: 2,
	checks: [],
	items: [],
	...over,
});

const FILED: Plan = {
	id: 0,
	session: "s1",
	flightId: "sparrow-82",
	state: "active",
	base: "main",
	filed: T0,
	holds: 0,
	objectives: ["support minutes"],
	tickets: [],
	steps: [step("build", "build")],
	log: [{ seq: 1, at: T0, who: "pilot", what: "filed", text: "support minutes" }],
};

const WITH_ITEMS: Plan = {
	...FILED,
	steps: [step("build", "build", { state: "open", started: at(1), items: [B1, S1] })],
	log: [
		...FILED.log,
		{ seq: 2, at: at(1), who: "pilot", what: "started", step: "build", text: "" },
	],
};

const HELD: Plan = {
	...FILED,
	state: "held",
	holds: 1,
	hold: { reason: "blocking_standing", step: "build", text: "still open", since: at(5) },
	steps: [step("build", "build", { state: "held", started: at(1), items: [B1, B2, S1] })],
	log: [
		...FILED.log,
		{ seq: 2, at: at(1), who: "pilot", what: "started", step: "build", text: "" },
		{ seq: 3, at: at(5), who: "checker", what: "held", step: "build", text: "still open" },
	],
};

const DROPPED: Plan = {
	...FILED,
	steps: [step("design", "design", { state: "dropped", dropped: "not needed\nsecond line" }), step("build", "build", { state: "open", started: at(2) })],
};

describe("treeRows", () => {
	test("formats duration and exact item counts with no P0-P3 ranks", () => {
		const rows = treeRows(WITH_ITEMS, at(6));
		expect(rows).toEqual([
			{ key: "plan", mark: "◆", label: "Plan", current: false, meta: "", extra: [] },
			{ key: "build", mark: "▶", label: "build", current: true, meta: "5m · 1 blocking, 1 suggestion", extra: [] },
		]);
		expect(JSON.stringify(rows)).not.toMatch(/P[0-3]/);
	});

	test("handles 0 items, blocking-only, suggestions-only, dropped, and held blocking extras", () => {
		const zero = treeRows(
			{ ...FILED, steps: [step("build", "build", { state: "open", started: at(1), items: [] })] },
			at(4),
		);
		expect(zero[1]!.meta).toBe("3m · 0 items");

		const blockingOnly = treeRows(
			{ ...FILED, steps: [step("build", "build", { state: "open", started: at(1), items: [B1, B2] })] },
			at(4),
		);
		expect(blockingOnly[1]!.meta).toBe("3m · 2 blocking");

		const suggestionsOnly = treeRows(
			{ ...FILED, steps: [step("build", "build", { state: "open", started: at(1), items: [S1, { ...S1, id: "S2" }] })] },
			at(4),
		);
		expect(suggestionsOnly[1]!.meta).toBe("3m · 2 suggestions");

		const droppedRows = treeRows(DROPPED, at(6));
		expect(droppedRows[1]!.meta).toBe("dropped: not needed");

		const heldRows = treeRows(HELD, at(8));
		expect(heldRows[1]!.mark).toBe("⊘");
		expect(heldRows[1]!.extra).toEqual(["B1 Fix crash", "B2 Handle empty input"]);
	});
});

describe("counters and headerText", () => {
	test("counters report steps, blocking/suggestion totals with open count, and holds", () => {
		expect(counters(WITH_ITEMS)).toEqual(["steps 0/1", "items 1 blocking, 1 suggestion (1 open)", "holds 0"]);
		expect(counters(FILED)).toEqual(["steps 0/1", "items 0 blocking, 0 suggestions (0 open)", "holds 0"]);
		expect(headerText(WITH_ITEMS, at(6))).toBe("flight plan 0 · active · 6m · current build · steps 0/1 · items 1 blocking, 1 suggestion (1 open) · holds 0");
	});
});

describe("timeline and holdLines", () => {
	test("timeline returns step log entries without Check or priority coupling", () => {
		const events = timeline(HELD, "build");
		expect(events.map(e => [e.key, e.title, e.mark, e.tone])).toEqual([
			["log:2", "started", "▶", "plain"],
			["log:3", "held by checker", "⊘", "warn"],
		]);
	});

	test("holdLines describes new hold reasons and wait time", () => {
		expect(holdLines(HELD, at(8))).toEqual(["blocking items remain after 3 or more looks: build · waiting 3m", "still open"]);
	});
});
