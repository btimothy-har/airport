import { describe, expect, test } from "bun:test";
import type { Check, Finding, Plan, Step } from "../../../core/store/plans.ts";
import { counters, headerText, holdLines, timeline, treeRows } from "../../flight/plan-view-model.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 20, 12, 0);
const FINDINGS: Finding[] = [
	{ priority: "P1", title: "Handle zero", evidence: "src/a.ts:3" },
	{ priority: "P1", title: "Name the unit", evidence: "src/b.ts:9" },
	{ priority: "P3", title: "Typo", evidence: "README" },
];

const at = (minutes: number): number => T0 + minutes * MIN;
const step = (id: string, kind: Step["kind"]): Step => ({ id, kind, goal: `${id} goal`, criteria: [`${id} works`], state: "planned", fails: 0, holdsAt: 2, checks: [] });
const PARSER: Step = { ...step("parser", "build"), state: "open", started: at(1) };
const REVIEW = step("review", "review");
const FILED: Plan = {
	id: 0, session: "s1", state: "active", base: "main", filed: T0, holds: 0,
	objectives: ["support minutes"], tickets: [7], steps: [step("parser", "build"), REVIEW],
	log: [{ seq: 1, at: T0, who: "pilot", what: "filed", text: "support minutes" }],
};
const OPEN: Plan = {
	...FILED,
	steps: [PARSER, REVIEW],
	log: [...FILED.log, { seq: 2, at: at(1), who: "pilot", what: "started", step: "parser", text: "" }],
};
const FIRST_CHECK: Check = { n: 1, started: at(2), commits: ["abc123"], findings: [], corrections: [] };
const CHECKING: Plan = {
	...OPEN,
	steps: [{ ...PARSER, state: "checking", result: "built it", checks: [FIRST_CHECK] }, REVIEW],
	log: [...OPEN.log, { seq: 3, at: at(2), who: "pilot", what: "checking", step: "parser", text: "built it" }],
};
const FIRST_FAILED: Check = {
	...FIRST_CHECK, verdict: "fail", at: at(3), explanation: "", checker: "c1",
	findings: FINDINGS.map(finding => ({ ...finding, answer: { disposition: "fixed" } })),
};
const SECOND_CHECK: Check = { ...FIRST_CHECK, n: 2, started: at(4), at: at(5), checker: "c1" };
const RETRY_LOG: Plan["log"] = [
	...CHECKING.log,
	{ seq: 4, at: at(3), who: "pilot", what: "failed", step: "parser", text: "" },
	{ seq: 5, at: at(4), who: "pilot", what: "checking", step: "parser", text: "built it" },
];
/** The parser failed one check and passed the second; the review is planned. */
const PASSED: Plan = {
	...FILED,
	steps: [{ ...PARSER, state: "completed", result: "built it", finished: at(5), fails: 1, checks: [FIRST_FAILED, { ...SECOND_CHECK, verdict: "pass", explanation: "all good" }] }, REVIEW],
	log: [...RETRY_LOG, { seq: 6, at: at(5), who: "pilot", what: "passed", step: "parser", text: "all good" }],
};
/** The parser's second failed check holds the plan. */
const HELD: Plan = {
	...FILED,
	state: "held", holds: 1,
	hold: { reason: "failed", step: "parser", since: at(5), text: "failed checks included a failing command, a P0/P1 finding, or no findings" },
	steps: [{ ...PARSER, result: "built it", fails: 2, checks: [FIRST_FAILED, { ...SECOND_CHECK, verdict: "fail", explanation: "", findings: FINDINGS }] }, REVIEW],
	log: [...RETRY_LOG, { seq: 6, at: at(5), who: "pilot", what: "held", step: "parser", text: "" }],
};
const DROPPED: Plan = {
	...FILED,
	steps: [{ ...step("notes", "research"), state: "dropped", dropped: "no need", finished: at(1) }, ...FILED.steps],
	log: [...FILED.log, { seq: 2, at: at(1), who: "pilot", what: "dropped", step: "notes", text: "no need" }],
};
const REQUESTED: Plan = {
	...PASSED,
	state: "held", holds: 1,
	hold: { reason: "objective", since: at(6), text: "scope grew", value: ["support hours"] },
	log: [...PASSED.log, { seq: 7, at: at(6), who: "pilot", what: "asked", text: "scope grew" }],
};
const ENDED: Plan = {
	...PASSED,
	state: "ended", closed: at(6), ended: { by: "person", reason: "enough" },
	log: [...PASSED.log, { seq: 7, at: at(6), who: "person", what: "stopped", text: "enough" }],
};

describe("treeRows", () => {
	test("a plan row, then each step with its mark, name, meter and what is now", () => {
		const rows = treeRows(PASSED, T0 + 10 * MIN).map(row => [row.key, row.mark, row.label, row.current, row.meta]);
		expect(rows).toEqual([
			["plan", "◆", "Plan", false, ""],
			["parser", "✓", "build:parser", false, "4m · 2 checks"],
			["review", "○", "review", true, "not started"],
		]);
	});

	test.each([
		["open", OPEN, "▶", "9m · 0 checks"],
		["checking", CHECKING, "◐", "9m · 1 check"],
		["held", HELD, "⊘", "9m · 2 checks"],
		["dropped", DROPPED, "–", "dropped: no need"],
	])("a %s step", (_name, plan, mark, meta) => {
		const row = treeRows(plan, T0 + 10 * MIN).find(candidate => candidate.key === (plan === DROPPED ? "notes" : "parser"))!;
		expect([row.mark, row.meta]).toEqual([mark, meta]);
	});

	test("a step held on failed checks shows the first two findings of its last check", () => {
		expect(treeRows(HELD, T0 + 10 * MIN)[1].extra).toEqual(["Handle zero", "Name the unit"]);
	});

	test("nothing is now once the plan is closed, and a started step stops counting", () => {
		const ended: Plan = {
			...OPEN,
			state: "ended", closed: at(4), ended: { by: "person", reason: "enough" },
			log: [...OPEN.log, { seq: 3, at: at(4), who: "person", what: "stopped", text: "enough" }],
		};
		const rows = treeRows(ended, T0 + 60 * MIN);
		expect([rows[1].current, rows[1].meta]).toEqual([false, "3m · 0 checks"]);
	});
});

describe("timeline", () => {
	test("a step's events in the log's order, a check's verdict beside the entry that reports it", () => {
		const events = timeline(PASSED, "parser").map(event => [event.title, event.mark, event.tone, event.body, event.check?.n]);
		expect(events).toEqual([
			["started", "▶", "plain", [], undefined],
			["ended: check 1", "·", "plain", ["built it", "commits: abc123"], undefined],
			["check 1 failed", "✗", "bad", ["- Handle zero", "- Name the unit", "- Typo", "P1 ×2, P3 ×1"], 1],
			["ended: check 2", "·", "plain", ["built it", "commits: abc123"], undefined],
			["check 2 passed", "✓", "ok", ["all good"], 2],
		]);
	});

	test("a check still running shows as running", () => {
		const running = CHECKING;
		expect(timeline(running, "parser").at(-1)).toMatchObject({ title: "ended: check 1", mark: "◐" });
	});

	test("the check that holds the plan is said so, and the controller's answer names who gave it", () => {
		const answered: Plan = {
			...HELD,
			state: "active", hold: undefined,
			steps: [{ ...HELD.steps[0]!, holdsAt: 3 }, REVIEW],
			log: [...HELD.log, { seq: 7, at: at(6), who: "controller", what: "continued", step: "parser", text: "try the other parser" }],
		};
		const events = timeline(answered, "parser").slice(-2).map(event => [event.title, event.body]);
		expect(events).toEqual([
			["check 2 failed: the plan is held", ["- Handle zero", "- Name the unit", "- Typo", "P1 ×2, P3 ×1"]],
			["continued by controller", ["try the other parser"]],
		]);
	});

	test("the plan's own events leave out every step's", () => {
		const asked: Plan = {
			...REQUESTED,
			state: "ended", hold: undefined, closed: at(8), ended: { by: "person", reason: "enough" },
			log: [
				...REQUESTED.log,
				{ seq: 8, at: at(7), who: "controller", what: "refused", text: "no" },
				{ seq: 9, at: at(8), who: "person", what: "stopped", text: "enough" },
			],
		};
		expect(timeline(asked).map(event => [event.title, event.body])).toEqual([
			["filed", ["support minutes"]],
			["asked", ["scope grew"]],
			["refused by controller", ["no"]],
			["stopped by person", ["enough"]],
		]);
	});
});

describe("holdLines", () => {
	test.each([
		["failed checks", HELD, ["the step failed its checks: parser · waiting 5m", "failed checks included a failing command, a P0/P1 finding, or no findings"]],
		["a request", REQUESTED, ["the pilot asks to change the objective · waiting 4m", "scope grew", "proposed:", "- support hours"]],
		["no hold", PASSED, []],
	])("%s", (_name, plan, lines) => {
		expect(holdLines(plan, T0 + 10 * MIN)).toEqual(lines);
	});
});

describe("headerText", () => {
	test.each([
		["active", PASSED, "flight plan 0 · active · 10m · current review · steps 1/2 · checks 2 (1 failed) · holds 0"],
		["held", HELD, "flight plan 0 · HELD · 10m · current build:parser · steps 0/2 · checks 2 (2 failed) · holds 1"],
		["ended", ENDED, "flight plan 0 · ended by person · 6m · steps 1/2 · checks 2 (1 failed) · holds 0"],
	])("a plan that is %s", (_name, plan, line) => {
		expect(headerText({ ...plan, id: 0 }, T0 + 10 * MIN)).toBe(line);
	});

	test("counters count the dropped steps as done", () => {
		expect(counters(DROPPED)[0]).toBe("steps 1/3");
	});
});
