import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PlanError, type Plans } from "../../store/plan-store.ts";
import type { Act, FileInput, Plan } from "../../store/plans.ts";
import { openTickets } from "../../store/tickets/open.ts";
import { TICKET_FILE } from "../../store/tickets/schema.ts";
import type { Tickets } from "../../store/tickets/types.ts";

const dirs: string[] = [];
const stores: Tickets[] = [];
afterEach(() => {
	for (const store of stores.splice(0)) store.dispose();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-plans-"));
	dirs.push(dir);
	return dir;
}
const open = (file = path.join(folder(), TICKET_FILE)): Plans => {
	const store = openTickets(file);
	stores.push(store);
	return store.plans;
};

const SESSION = "0190a1f2-aaaa";
const OTHER = "0190a1f2-bbbb";
const INPUT: FileInput = {
	objectives: ["Ship the engine"],
	tickets: [],
	base: "main",
	steps: [
		{ id: "design", kind: "design", goal: "Design it", criteria: ["it is designed"] },
		{ id: "build", kind: "build", goal: "Build it", criteria: ["it builds"] },
		{ id: "review", kind: "review", goal: "Review it", criteria: [] },
	],
};
const planOf = (result: { plan: Plan } | { why: string }): Plan => {
	if (!("plan" in result)) throw new Error(`refused: ${result.why}`);
	return result.plan;
};
const fail = (n: number): Act => ({ do: "verdict", id: "design", n, verdict: "fail", explanation: "no", findings: [], corrections: [], checker: "c" });
const END: Act = { do: "end", id: "design", result: "done", commits: [] };

/** A plan held after its design step failed two checks. */
function held(store: Plans, session = SESSION): void {
	store.file(session, INPUT, 1);
	for (const [act, by] of [[{ do: "start", id: "design" }, "pilot"], [END, "pilot"], [fail(1), "checker"], [END, "pilot"], [fail(2), "checker"]] as const) planOf(store.act(session, act, by, 2));
}

test("a filed plan is read back whole by its session and by no other", () => {
	const store = open();
	const filed = planOf(store.file(SESSION, INPUT, 100));
	expect(store.current(SESSION)).toEqual(filed);
	expect([filed.id, filed.session, filed.state, filed.steps.map(step => step.id), filed.objectives]).toEqual([1, SESSION, "active", ["design", "build", "review"], ["Ship the engine"]]);
	expect(store.current(OTHER)).toBeUndefined();
});

test("a session with an open plan cannot file another, and can after the plan is ended", () => {
	const store = open();
	store.file(SESSION, INPUT, 1);
	expect(store.file(SESSION, INPUT, 2)).toMatchObject({ why: expect.stringContaining("is open") });
	expect(planOf(store.file(OTHER, INPUT, 2)).session).toBe(OTHER);
	planOf(store.act(SESSION, { do: "stop", reason: "enough" }, "person", 3));
	const second = planOf(store.file(SESSION, INPUT, 4));
	expect([second.id, second.state]).toEqual([3, "active"]);
	expect(store.current(SESSION)?.id).toBe(3);
});

test("an act on a session with no plan is refused, and so is a refused act on one with a plan, which changes nothing", () => {
	const store = open();
	expect(store.act(SESSION, END, "pilot", 1)).toEqual({ why: "no open flight plan; file one" });
	store.file(SESSION, INPUT, 1);
	const before = store.current(SESSION);
	expect(store.act(SESSION, { do: "end", id: "design", result: "r", commits: [] }, "pilot", 2)).toEqual({ why: "step design is not started" });
	expect(store.current(SESSION)).toEqual(before);
});

test("a plan that names no ticket can be held and answered", () => {
	const store = open();
	held(store);
	expect(store.current(SESSION)?.state).toBe("held");
	const answered = planOf(store.act(SESSION, { do: "answer", action: "continue", words: "try once more", holds: 1 }, "controller", 3));
	expect(answered.state).toBe("active");
});

test("of two handles answering one hold, the first applies and the second is refused", () => {
	const file = path.join(folder(), TICKET_FILE);
	const first = open(file);
	const second = open(file);
	held(first);
	const answer: Act = { do: "answer", action: "continue", words: "go on", holds: 1 };
	expect([first.act(SESSION, answer, "controller", 3), second.act(SESSION, answer, "person", 3)].map(result => ("plan" in result ? "applied" : result.why))).toEqual(["applied", "the plan is not held"]);
});

test("a held plan can be stopped", () => {
	const store = open();
	held(store);
	expect(planOf(store.act(SESSION, { do: "stop", reason: "wrong plan" }, "person", 3)).state).toBe("ended");
});

test("a new plan's holds are numbered on from the session's last plan, so a late answer to the old plan's hold does not lift the new one's", () => {
	const store = open();
	held(store);
	planOf(store.act(SESSION, { do: "stop", reason: "start again" }, "person", 3));
	held(store);
	expect(store.act(SESSION, { do: "answer", action: "continue", words: "late", holds: 1 }, "controller", 5)).toMatchObject({ why: expect.stringContaining("the hold changed") });
	expect(planOf(store.act(SESSION, { do: "answer", action: "continue", words: "now", holds: 2 }, "controller", 5)).state).toBe("active");
});

test("the state and holds columns follow the plan", () => {
	const file = path.join(folder(), TICKET_FILE);
	held(open(file));
	const db = new Database(file, { readonly: true });
	expect(db.query("SELECT state, holds FROM flight_plans WHERE session = ?").get(SESSION)).toEqual({ state: "held", holds: 1 });
	db.close();
});

test("a document that does not parse is a plan error naming the plan, for its session only", () => {
	const file = path.join(folder(), TICKET_FILE);
	const store = open(file);
	store.file(SESSION, INPUT, 1);
	store.file(OTHER, INPUT, 1);
	const db = new Database(file);
	db.run("UPDATE flight_plans SET doc = 'not json' WHERE session = ?", [SESSION]);
	db.close();
	expect(() => store.current(SESSION)).toThrow(new PlanError(`flight plan 1 of ${SESSION} cannot be read: its document is not JSON`));
	expect(store.current(OTHER)?.id).toBe(2);
});
