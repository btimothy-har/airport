/** The pilot's flightplan engine: session restart recovery by flight_id, widget updates, /flightplan commands, no freeze guard, and removed legacy files. */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Plan } from "../../../core/store/plans.ts";
import { type AsyncPlans, type Flight, flightplanEngine } from "../../flight/index.ts";
import type { ToolOut } from "../../flight/util.ts";

type Hook = (event: unknown, ctx: ExtensionContext) => unknown;
type Command = { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void };

const OPAQUE_ZOD = new Proxy(
	{},
	{
		get: function chain(): unknown {
			return new Proxy(() => {}, { get: chain, apply: () => new Proxy({}, { get: chain }) });
		},
	},
);

const PLAN: Plan = {
	id: 3,
	session: "sess-1",
	flightId: "sparrow-82",
	state: "active",
	base: "main",
	filed: 1_000,
	holds: 0,
	objectives: ["Ship checks"],
	tickets: [12],
	steps: [
		{
			id: "design",
			kind: "design",
			state: "completed",
			goal: "Write design",
			criteria: ["design ready"],
			fails: 0,
			holdsAt: 2,
			checks: [],
			items: [{ id: "S1", kind: "suggestion", title: "Trim prose", evidence: "d.md:1", state: "actioned", history: [] }],
		},
		{
			id: "build",
			kind: "build",
			state: "checking",
			goal: "Build tool",
			criteria: ["tests pass"],
			fails: 0,
			holdsAt: 2,
			checks: [],
			items: [{ id: "B1", kind: "blocking", title: "Fix crash", evidence: "a.ts:1", state: "open", history: [] }],
		},
	],
	log: [],
};

afterEach(() => {});

function mountEngine(initialPlan: Plan | undefined, personAct?: Flight["personAct"]) {
	let currentPlan = initialPlan;
	const hooks = new Map<string, Hook[]>();
	const commands = new Map<string, Command>();
	const messages: { customType: string; content: string }[] = [];
	const widgets: Array<string[] | undefined> = [];
	const notices: { text: string; level: string }[] = [];
	const seenFlightIds: string[] = [];

	const plans: AsyncPlans = {
		current: async flightId => {
			seenFlightIds.push(flightId);
			return currentPlan;
		},
		file: async () => ({ why: "unused" }),
		start: async () => ({ why: "unused" }),
		end: async () => ({ why: "unused" }),
		item: async () => ({ why: "unused" }),
		act: async () => ({ why: "unused" }),
	};

	const pi = {
		zod: OPAQUE_ZOD,
		on: (name: string, hook: Hook) => hooks.set(name, [...(hooks.get(name) ?? []), hook]),
		registerTool: (_tool: { name: string; execute: (...args: unknown[]) => Promise<ToolOut> }) => {},
		registerCommand: (name: string, cmd: Command) => commands.set(name, cmd),
		sendMessage: (msg: { customType: string; content: string }) => messages.push(msg),
		sendUserMessage: async () => {},
	} as unknown as ExtensionAPI;

	flightplanEngine(pi, {
		flightId: "sparrow-82",
		plans: () => plans,
		now: () => 61_000,
		show: async () => {},
		personAct: personAct ?? (async () => ({ next: "end build" })),
	});

	const ctx = (sessionId: string) =>
		({
			hasUI: true,
			agent: { kind: "main" },
			sessionManager: { getSessionId: () => sessionId },
			ui: {
				setWidget: (_id: string, lines: string[] | undefined) => widgets.push(lines),
				notify: (text: string, level: string) => notices.push({ text, level }),
			},
		}) as unknown as ExtensionContext;

	return {
		hooks,
		commands,
		messages,
		widgets,
		notices,
		seenFlightIds,
		ctx,
		setPlan: (p: Plan | undefined) => (currentPlan = p),
	};
}

describe("flightplanEngine", () => {
	test("restores the plan by flightId on session_start across restarts and registers no tool_call freeze guard", async () => {
		const m = mountEngine(PLAN);
		expect(m.hooks.has("tool_call")).toBe(false);

		const onStart = m.hooks.get("session_start") ?? [];
		for (const hook of onStart) await hook({}, m.ctx("sess-restarted-2"));

		expect(m.seenFlightIds).toEqual(["sparrow-82"]);
		expect(m.messages).toHaveLength(1);
		expect(m.messages[0]!.customType).toBe("airport.flightplan.status");
		expect(m.messages[0]!.content).toContain("- S1 [suggestion, actioned] Trim prose");
		expect(m.messages[0]!.content).toContain("- B1 [blocking, open] Fix crash");
		expect(m.widgets.at(-1)?.[1]).toBe("design ✓ › build ◐");
	});

	test("/flightplan resume and stop dispatch by flightId and map blocking_standing holds to continue", async () => {
		const calls: Parameters<Flight["personAct"]>[0][] = [];
		const held: Plan = {
			...PLAN,
			state: "held",
			holds: 1,
			hold: { reason: "blocking_standing", step: "build", text: "still open", since: 10_000 },
		};
		const m = mountEngine(held, async ask => {
			calls.push(ask);
			return { next: "answer open items and end build" };
		});

		const cmd = m.commands.get("flightplan")!;
		await cmd.handler("resume try fixing the null check", m.ctx("sess-2"));
		expect(calls).toEqual([{ op: "resume", flightId: "sparrow-82", holds: 1, words: "try fixing the null check" }]);
		expect(m.notices.at(-1)).toEqual({ text: "continued the plan", level: "info" });

		await cmd.handler("stop done for today", m.ctx("sess-2"));
		expect(calls.at(-1)).toEqual({ op: "stop", flightId: "sparrow-82", reason: "done for today" });
	});

	test("flight.yml drops task.workerThreads and legacy pilot checker/commits/kinds files are removed", () => {
		const flightDir = path.resolve(import.meta.dir, "../../flight");
		const yml = fs.readFileSync(path.join(flightDir, "flight.yml"), "utf8");
		expect(yml).toContain('onStart: "off"');
		expect(yml).toContain("programStatus: true");
		expect(yml).not.toContain("workerThreads");
		expect(yml).not.toContain("task:");

		for (const removed of ["checker.ts", "commits.ts", "kinds.ts", "kinds"]) {
			expect(fs.existsSync(path.join(flightDir, removed))).toBe(false);
		}
	});
});
