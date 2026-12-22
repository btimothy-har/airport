import { describe, expect, test } from "bun:test";
import type { Item, Plan, Step } from "../../../core/store/plans.ts";
import { PlanView, type PlanKeyId, type PlanKeys, type PlanViewOptions } from "../../flight/plan-view.ts";

const MIN = 60_000;
const T0 = Date.UTC(2026, 10, 20, 12, 0);
const NOW = T0 + 6 * MIN;
const WIDE = 140;
const NARROW = 90;

const at = (minutes: number): number => T0 + minutes * MIN;

const B1: Item = {
	id: "B1",
	kind: "blocking",
	title: "Fix crash",
	evidence: "stack trace line 42",
	state: "open",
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

const PLAN: Plan = {
	id: 0,
	session: "s1",
	flightId: "sparrow-82",
	state: "active",
	base: "main",
	filed: T0,
	holds: 0,
	objectives: ["support minutes"],
	tickets: [4],
	steps: [step("build", "build", { state: "open", started: at(1), items: [B1, S1] })],
	log: [
		{ seq: 1, at: T0, who: "pilot", what: "filed", text: "support minutes" },
		{ seq: 2, at: at(1), who: "pilot", what: "started", step: "build", text: "" },
	],
};

const DIRTY: Plan = {
	...PLAN,
	objectives: ["give\x1b[1m up\u202e"],
	steps: [
		step("build", "build", {
			state: "open",
			started: at(1),
			items: [
				{
					id: "B1",
					kind: "blocking",
					title: "ti\x1b]0;x\x07tle\u202e",
					evidence: "ev\x1b[31midence\u202e",
					state: "open",
					history: [],
				},
			],
		}),
	],
};

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const PGDN = "\x1b[6~";
const ENTER = "\r";
const TAB = "\t";
const ESC = "\x1b";
const KEY_DATA: Record<PlanKeyId, string> = {
	"app.interrupt": "\x03",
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

function mount(plan: Plan, width = WIDE) {
	let current: Plan | undefined = plan;
	let closed = 0;
	const screen = { rows: 30 };
	const view = new PlanView({
		plan: () => current,
		now: () => NOW,
		rows: () => screen.rows,
		theme: PLAIN,
		keys: KEYS,
		done: () => closed++,
	});
	const show = (): string => view.render(width).map(unpaint).join("\n");
	const press = (...keys: string[]): string => {
		for (const key of keys) view.handleInput(key);
		return show();
	};
	return { show, press, done: () => closed, plan: (next: Plan | undefined) => (current = next), screen };
}

describe("PlanView", () => {
	test("wide screen shows tree item counts and step panel lists items with kind, state, and title (no P0-P3)", () => {
		const mounted = mount(PLAN);
		const initial = mounted.show();
		expect(initial).toContain("items 1 blocking, 1 suggestion (1 open)");
		expect(initial).toContain("5m · 1 blocking, 1 suggestion");

		const stepScreen = mounted.press(DOWN, TAB);
		expect(stepScreen).toContain("B1 [blocking, open] Fix crash");
		expect(stepScreen).toContain("S1 [suggestion, ignored] Rename foo");
		expect(stepScreen).not.toMatch(/P[0-3]/);
	});

	test("Enter on an item opens item detail with full evidence and history, and Esc returns to step panel", () => {
		const mounted = mount(PLAN);
		const detail = mounted.press(DOWN, TAB, ENTER);
		expect(detail).toContain("build · B1 · blocking · open");
		expect(detail).toContain("Fix crash");
		expect(detail).toContain("stack trace line 42");
		expect(detail).toContain("raised by checker (look 1)");

		const back = mounted.press(ESC);
		expect(back).toContain("Items");
		expect(back).toContain("B1 [blocking, open] Fix crash");
		expect(mounted.done()).toBe(0);
	});

	test("narrow screen switches between tree and panel on Tab and returns on Esc", () => {
		const mounted = mount(PLAN, NARROW);
		expect(mounted.show()).not.toContain("Objectives");
		expect(mounted.press(TAB)).toContain("Objectives");
		expect(mounted.press(ESC)).not.toContain("Objectives");
		expect(mounted.done()).toBe(0);
	});

	test("agent text has control characters scrubbed in Plan panel, step items, and item detail", () => {
		const mounted = mount(DIRTY);
		expect(mounted.show()).toContain("give\ufffd[1m up\ufffd");
		const detail = mounted.press(DOWN, TAB, ENTER);
		expect(detail).not.toMatch(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202e]/);
		expect(detail).toContain("ti\ufffd]0;x\ufffdtle\ufffd");
		expect(detail).toContain("ev\ufffd[31midence\ufffd");
	});

	test("different plan replacing the shown one resets to Plan row and no plan closes the view", () => {
		const mounted = mount(PLAN);
		mounted.press(DOWN, TAB, ENTER);
		mounted.plan({ ...PLAN, id: 9 });
		const screen = mounted.show();
		expect(screen).toContain("▸◆ Plan");
		expect(screen).not.toContain("stack trace line 42");

		mounted.plan(undefined);
		mounted.show();
		expect(mounted.done()).toBe(1);
	});
});
