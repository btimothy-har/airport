import { describe, expect, test } from "bun:test";
import { type Act, apply, type Finding, newPlan, type NewStep, type Plan, type Who } from "../../../core/store/plans.ts";
import { counters, headerText, holdLines, timeline, treeRows } from "../../flight/plan-view-model.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 20, 12, 0);
const FINDINGS: Finding[] = [
	{ priority: "P1", title: "Handle zero", evidence: "src/a.ts:3" },
	{ priority: "P1", title: "Name the unit", evidence: "src/b.ts:9" },
	{ priority: "P3", title: "Typo", evidence: "README" },
];

const step = (id: string, kind: NewStep["kind"], goal = `${id} goal`): NewStep => ({ id, kind, goal, criteria: [`${id} works`] });
const filed = (steps: NewStep[]): Plan => {
	const made = newPlan({ objectives: ["support minutes"], tickets: [7], base: "main", steps }, "s1", T0);
	if ("why" in made) throw new Error(made.why);
	return made.plan;
};
/** `plan` after each act, made `minutes` after it was filed. */
const play = (plan: Plan, ...acts: [minutes: number, act: Act, by?: Who][]): Plan =>
	acts.reduce((now, [minutes, act, by = "pilot"]) => {
		const next = apply(now, act, by, T0 + minutes * MIN);
		if ("why" in next) throw new Error(next.why);
		return next.plan;
	}, plan);
const verdict = (id: string, n: number, result: "pass" | "fail", extra: Partial<Extract<Act, { do: "verdict" }>> = {}): Act => ({
	do: "verdict",
	id,
	n,
	verdict: result,
	explanation: "",
	findings: result === "fail" ? FINDINGS : [],
	corrections: [],
	checker: "c1",
	...extra,
});
const start = (id: string): Act => ({ do: "start", id });
const end = (id: string, answers?: Extract<Act, { do: "end" }>["answers"]): Act => ({ do: "end", id, result: "built it", commits: ["abc123"], ...(answers === undefined ? {} : { answers }) });
const FIXED_ALL = FINDINGS.map(() => ({ disposition: "fixed" as const }));

const BUILD = [step("parser", "build"), step("review", "review")];
/** The parser failed one check and passed the second; the review is planned. */
const PASSED = play(filed(BUILD), [1, start("parser")], [2, end("parser")], [3, verdict("parser", 1, "fail")], [4, end("parser", FIXED_ALL)], [5, verdict("parser", 2, "pass", { explanation: "all good" })]);
/** The parser's second failed check holds the plan. */
const HELD = play(filed(BUILD), [1, start("parser")], [2, end("parser")], [3, verdict("parser", 1, "fail")], [4, end("parser", FIXED_ALL)], [5, verdict("parser", 2, "fail")]);

describe("treeRows", () => {
	test("a plan row, then each step with its mark, name, meter and what is now", () => {
		const rows = treeRows(PASSED, T0 + 10 * MIN).map(row => [row.key, row.mark, row.label, row.current, row.meta]);
		expect(rows).toEqual([
			["plan", "◆", "Plan", false, ""],
			["parser", "✓", "build:parser", false, "4m · 2 checks"],
			["review", "○", "review", true, "not started"],
		]);
	});

	const open = play(filed(BUILD), [1, start("parser")]);
	const checking = play(open, [2, end("parser")]);
	const dropped = play(filed([step("notes", "research"), ...BUILD]), [1, { do: "drop", id: "notes", reason: "no need" }]);
	test.each([
		["open", open, "▶", "9m · 0 checks"],
		["checking", checking, "◐", "9m · 1 check"],
		["held", HELD, "⊘", "9m · 2 checks"],
		["dropped", dropped, "–", "dropped: no need"],
	])("a %s step", (_name, plan, mark, meta) => {
		const row = treeRows(plan, T0 + 10 * MIN).find(candidate => candidate.key === (plan === dropped ? "notes" : "parser"))!;
		expect([row.mark, row.meta]).toEqual([mark, meta]);
	});

	test("a step held on failed checks shows the first two findings of its last check", () => {
		expect(treeRows(HELD, T0 + 10 * MIN)[1].extra).toEqual(["Handle zero", "Name the unit"]);
	});

	test("nothing is now once the plan is closed, and a started step stops counting", () => {
		const ended = play(open, [4, { do: "stop", reason: "enough" }, "person"]);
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
		const running = play(filed(BUILD), [1, start("parser")], [2, end("parser")]);
		expect(timeline(running, "parser").at(-1)).toMatchObject({ title: "ended: check 1", mark: "◐" });
	});

	test("the check that holds the plan is said so, and the controller's answer names who gave it", () => {
		const answered = play(HELD, [6, { do: "answer", action: "continue", words: "try the other parser", holds: 1 }, "controller"]);
		const events = timeline(answered, "parser").slice(-2).map(event => [event.title, event.body]);
		expect(events).toEqual([
			["check 2 failed: the plan is held", ["- Handle zero", "- Name the unit", "- Typo", "P1 ×2, P3 ×1"]],
			["continued by controller", ["try the other parser"]],
		]);
	});

	test("the plan's own events leave out every step's", () => {
		const asked = play(PASSED, [6, { do: "objective", objectives: ["support hours"], reason: "scope grew" }], [7, { do: "answer", action: "refuse", words: "no", holds: 1 }, "controller"], [8, { do: "stop", reason: "enough" }, "person"]);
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
		["failed checks", HELD, ["the step failed its checks: parser · waiting 5m", "failed checks included a failing command or P0/P1 finding"]],
		["a request", play(PASSED, [6, { do: "objective", objectives: ["support hours"], reason: "scope grew" }]), ["the pilot asks to change the objective · waiting 4m", "scope grew", "proposed:", "- support hours"]],
		["no hold", PASSED, []],
	])("%s", (_name, plan, lines) => {
		expect(holdLines(plan, T0 + 10 * MIN)).toEqual(lines);
	});
});

describe("headerText", () => {
	test.each([
		["active", PASSED, "flight plan 0 · active · 10m · current review · steps 1/2 · checks 2 (1 failed) · holds 0"],
		["held", HELD, "flight plan 0 · HELD · 10m · current build:parser · steps 0/2 · checks 2 (2 failed) · holds 1"],
		["ended", play(PASSED, [6, { do: "stop", reason: "enough" }, "person"]), "flight plan 0 · ended by person · 6m · steps 1/2 · checks 2 (1 failed) · holds 0"],
	])("a plan that is %s", (_name, plan, line) => {
		expect(headerText({ ...plan, id: 0 }, T0 + 10 * MIN)).toBe(line);
	});

	test("counters count the dropped steps as done", () => {
		expect(counters(play(filed([step("notes", "research"), ...BUILD]), [1, { do: "drop", id: "notes", reason: "no need" }]))[0]).toBe("steps 1/3");
	});
});
