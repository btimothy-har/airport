import { describe, expect, test } from "bun:test";
import { type Act, apply, newPlan, type NewStep, type Plan, type Who } from "../../../core/store/plans.ts";
import { PlanView, type PlanKeyId, type PlanKeys, type PlanViewOptions } from "../../flight/plan-view.ts";

const MIN = 60_000;
/** Noon UTC, so every event of a test falls on one local date whatever the zone. */
const T0 = Date.UTC(2026, 10, 20, 12, 0);
const NOW = T0 + 30 * MIN;
const WIDE = 140;
const NARROW = 90;

const step = (id: string, kind: NewStep["kind"], goal = `${id} goal`): NewStep => ({ id, kind, goal, criteria: [`${id} works`] });
const filed = (steps: NewStep[]): Plan => {
	const made = newPlan({ objectives: ["support minutes"], tickets: [7], base: "main", steps }, "s1", T0);
	if ("why" in made) throw new Error(made.why);
	return made.plan;
};
const play = (plan: Plan, ...acts: [minutes: number, act: Act, by?: Who][]): Plan =>
	acts.reduce((now, [minutes, act, by = "pilot"]) => {
		const next = apply(now, act, by, T0 + minutes * MIN);
		if ("why" in next) throw new Error(next.why);
		return next.plan;
	}, plan);
const failed = (title: string, evidence: string, explanation = ""): Act => ({
	do: "verdict",
	id: "parser",
	n: 1,
	verdict: "fail",
	explanation,
	findings: [{ priority: "P1", title, evidence }],
	corrections: ["no test names the unit"],
	checker: "c1",
});

const START: Act = { do: "start", id: "parser" };
const END: Act = { do: "end", id: "parser", result: "built it", commits: ["abc123"] };
const PLAN = filed([step("parser", "build", "parse the minutes"), step("review", "review")]);
/** The parser failed its first check. */
const FAILED = play(PLAN, [1, START], [2, END], [3, failed("Handle zero", "src/a.ts:3\nsecond evidence line", "zero minutes crash")]);
const DIRTY = play(PLAN, [1, START], [2, END], [3, failed("ti\x1b]0;x\x07tle\u202e", "evi\x1bdence\x07 line", "why \x1b[31mred\x07 end")], [4, { do: "drop", id: "parser", reason: "give\x1b[1m up\x07" }]);
const MANY = filed([...Array.from({ length: 14 }, (_, i) => step(`s${i}`, "research")), step("review", "review")]);

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const PGDN = "\x1b[6~";
const ENTER = "\r";
const TAB = "\t";
const ESC = "\x1b";
const KEY_DATA: Record<PlanKeyId, string> = {
	"app.interrupt": ESC,
	"tui.select.cancel": ESC,
	"tui.select.up": UP,
	"tui.select.down": DOWN,
	"tui.select.pageUp": "\x1b[5~",
	"tui.select.pageDown": PGDN,
	"tui.select.confirm": ENTER,
	"tui.input.tab": TAB,
};
const KEYS: PlanKeys = { is: (data, id) => KEY_DATA[id] === data };
const PLAIN: PlanViewOptions["theme"] = { fg: (_color, text) => text, bold: text => text };
const unpaint = (row: string): string => row.replace(/\x1b\[[0-9;]*m/g, "");

interface Mounted {
	view: PlanView;
	done: () => number;
	/** What the host's plan is from now on; undefined: no plan any more. */
	plan: (next: Plan | undefined) => void;
	screen: { rows: number };
	/** The screen after the keys: its rows, painted codes removed, joined. */
	press(...keys: string[]): string;
	show(): string;
}

/** A view of `plan` on a screen `width` wide. */
function mount(plan: Plan, width = WIDE): Mounted {
	let current: Plan | undefined = plan;
	let done = 0;
	const screen = { rows: 40 };
	const view = new PlanView({ plan: () => current, rows: () => screen.rows, now: () => NOW, theme: PLAIN, keys: KEYS, done: () => done++ });
	const show = (): string => view.render(width).join("\n");
	return {
		view,
		done: () => done,
		plan: next => {
			current = next;
		},
		screen,
		press: (...keys) => {
			view.render(width);
			for (const key of keys) view.handleInput(key);
			return unpaint(show());
		},
		show: () => unpaint(show()),
	};
}

describe("PlanView", () => {
	test("a wide screen shows the header, the tree and the Plan row's panel side by side", () => {
		const screen = mount(FAILED).show();
		expect(screen).toContain("flight plan 0 · active · 30m · current build:parser");
		expect(screen).toMatch(/▸◆ Plan\s+│ .*Objectives/);
		expect(screen).toMatch(/▶ build:parser ← now\s+│ .*▸ support minutes/);
		expect(screen).toContain("29m · 1 check");
	});

	test("selecting a step shows its goal, criteria, timeline and result", () => {
		const screen = mount(FAILED).press(DOWN);
		for (const text of ["build:parser · open · 29m · 1 failed", "parse the minutes", "parser works", "check 1 failed", "built it"]) expect(screen).toContain(text);
	});

	test("a step's heading prints its kind once, as the name of a step whose id is its kind", () => {
		const screen = mount(PLAN).press(DOWN, DOWN);
		expect(screen).toContain("review · planned");
		expect(screen).not.toContain("review · review");
	});

	test("Enter on a check's row opens its findings in full, and Esc comes back", () => {
		const mounted = mount(FAILED);
		const findings = mounted.press(DOWN, TAB, DOWN, DOWN, ENTER);
		for (const text of ["check 1 · FAIL", "zero minutes crash", "Commits", "abc123", "P1  Handle zero", "second evidence line", "no test names the unit"]) expect(findings).toContain(text);
		expect(mounted.press(ESC)).toContain("Timeline");
		expect(mounted.done()).toBe(0);
	});

	test("answered findings show their fixed and declined answers in the findings panel", () => {
		const answered = play(
			PLAN,
			[1, START],
			[2, END],
			[
				3,
				{
					do: "verdict",
					id: "parser",
					n: 1,
					verdict: "fail",
					explanation: "two issues",
					findings: [
						{ priority: "P1", title: "bug", evidence: "a:1" },
						{ priority: "P2", title: "style", evidence: "a:2" },
					],
					corrections: [],
					checker: "c1",
				},
			],
			[4, { do: "end", id: "parser", result: "fixed", commits: ["abc123"], answers: [{ disposition: "fixed" }, { disposition: "declined", reason: "out of scope" }] }],
		);
		const findings = mount(answered).press(DOWN, TAB, DOWN, DOWN, ENTER);
		expect(findings).toContain("answer: fixed");
		expect(findings).toContain("answer: declined — out of scope");
	});

	test("a narrow screen shows one pane at a time: the tree, and the panel after Tab", () => {
		const mounted = mount(FAILED, NARROW);
		expect(mounted.show()).not.toContain("Objectives");
		expect(mounted.press(TAB)).toContain("Objectives");
	});

	test.each([
		["the Plan row's panel", [], "give\ufffd[1m up\ufffd"],
		["a step's panel", [DOWN, TAB], "why \ufffd[31mred\ufffd end"],
		["a check's findings", [DOWN, TAB, DOWN, DOWN, ENTER], "ti\ufffd]0;x\ufffdtle\ufffd"],
	])("what agents wrote has its control characters scrubbed in %s", (_name, keys, shown) => {
		const screen = mount(DIRTY).press(...keys);
		expect(screen).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
		expect(screen).toContain(shown);
	});

	test("a different plan replacing the shown one starts on the Plan row, not on the old findings", () => {
		const mounted = mount(FAILED);
		mounted.press(DOWN, TAB, DOWN, DOWN, ENTER);
		mounted.plan({ ...PLAN, id: 1 });
		const screen = mounted.show();
		expect(screen).toContain("▸◆ Plan");
		expect(screen).not.toContain("check 1 · FAIL");
	});

	test("a plan the host changed shows at the next render, and no plan closes the view", () => {
		const mounted = mount(PLAN);
		mounted.show();
		mounted.plan(FAILED);
		expect(mounted.show()).toContain("checks 1 (1 failed)");
		mounted.plan(undefined);
		mounted.show();
		expect(mounted.done()).toBe(1);
	});

	test.each([
		["q", ["q"]],
		["Esc on a wide screen", [ESC]],
	])("%s closes the view once", (_name, keys) => {
		const mounted = mount(PLAN);
		mounted.press(...keys, "q");
		expect(mounted.done()).toBe(1);
	});

	test("a tree taller than the screen scrolls to keep the selection and marks what is hidden", () => {
		const mounted = mount(MANY);
		mounted.screen.rows = 12;
		expect(mounted.show()).toContain("▼ more");
		const screen = mounted.press("G");
		expect(screen).toContain("▸○ review");
		expect(screen).toContain("▲ more");
	});
});
