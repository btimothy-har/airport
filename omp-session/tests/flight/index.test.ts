/** The pilot's engine through its registrations on a fake `ExtensionAPI`: the tool, the checker hooks, the session hooks, the widget and `/flightplan`, over a real plan store and git repository. */
import { Database } from "bun:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { Act, NewStep, Plan, Who } from "../../../core/store/plans.ts";
import { openTickets } from "../../../core/store/tickets/open.ts";
import { TICKET_FILE } from "../../../core/store/tickets/schema.ts";
import type { Tickets } from "../../../core/store/tickets/types.ts";
import { CHECKER } from "../../flight/checker.ts";
import flightplanEntry, { type AsyncPlans, flightplanEngine } from "../../flight/index.ts";
import { KINDS_DIR, loadKinds } from "../../flight/kinds.ts";
import type { ToolOut } from "../../flight/util.ts";

type Hook = (event: unknown, ctx: ExtensionContext) => unknown;
type RegisteredTool = { name: string; execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: ExtensionContext) => Promise<ToolOut> };
type Command = { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void };
type Sent = { customType: string; content: string; display: boolean; attribution: string; options: unknown };
/** What the `tool_call` hook answers: a block, or the call as rewritten. */
type Call = { block?: true; reason?: string; input?: { tasks?: { task: string }[] } } | undefined;

/** The registration's schema builders are opaque: params go straight to `execute`. */
const OPAQUE_ZOD = new Proxy({}, { get: function chain(): unknown { return new Proxy(() => {}, { get: chain, apply: () => new Proxy({}, { get: chain }) }); } });

const SESSION = "omp-session";
const FILED = 1_000_000;
const NOW = FILED + 125_000;
const STATUS = "airport.flightplan.status";
const OBJECTIVE = "Parse minutes";
const RESEARCH: NewStep = { id: "research", kind: "research", goal: "Find the parser", criteria: [] };
const DESIGN: NewStep = { id: "design", kind: "design", goal: "Design the parser", criteria: ["the parser is described"] };
const BUILD: NewStep = { id: "build", kind: "build", goal: "Add parseMinutes", criteria: ['parseMinutes("5m") is 300'] };
const REVIEW: NewStep = { id: "review", kind: "review", goal: "Review the change", criteria: [] };
const FILE_TOOL = { op: "file", objectives: [OBJECTIVE], tickets: [1], steps: [{ step: "research", goal: RESEARCH.goal, criteria: [] }, { step: "build", goal: BUILD.goal, criteria: BUILD.criteria }, { step: "review", goal: REVIEW.goal, criteria: [] }] };
const USAGE = "usage: /flightplan | /flightplan resume [words] | /flightplan stop <reason> | /flightplan status";

const dirs: string[] = [];
const stores: Tickets[] = [];
const saved = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };

beforeAll(() => {
	process.env.GIT_CONFIG_GLOBAL = "/dev/null";
	process.env.GIT_CONFIG_NOSYSTEM = "1";
});

afterAll(() => {
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

afterEach(() => {
	for (const store of stores.splice(0)) store.dispose();
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const tempDir = (prefix: string): string => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	dirs.push(dir);
	return dir;
};

/** A fake `ExtensionAPI` recording what the engine registers and sends; `delivery.fails` makes every user message fail to deliver. */
function fakePi() {
	const hooks = new Map<string, Hook[]>();
	const tools: RegisteredTool[] = [];
	const commands = new Map<string, Command>();
	const messages: Sent[] = [];
	const userMessages: { text: string; options: unknown }[] = [];
	const delivery: { fails: boolean; last?: Promise<void> } = { fails: false };
	const api = {
		zod: OPAQUE_ZOD,
		on: (name: string, hook: Hook) => hooks.set(name, [...(hooks.get(name) ?? []), hook]),
		registerTool: (tool: RegisteredTool) => tools.push(tool),
		registerCommand: (name: string, command: Command) => commands.set(name, command),
		sendMessage: (message: Omit<Sent, "options">, options: unknown) => messages.push({ ...message, options }),
		sendUserMessage: (text: string, options: unknown) => {
			userMessages.push({ text, options });
			delivery.last = delivery.fails ? Promise.reject(new Error("the session is gone")) : Promise.resolve();
			return delivery.last;
		},
		getAllTools: () => [{ name: "task", description: `Agents:\n- \`${CHECKER}\`: an agent` }],
	} as unknown as ExtensionAPI;
	return { api, hooks, tools, commands, messages, userMessages, delivery };
}

/**
 * A flight's main session on a repository with branch `main`, over a real plan store holding `steps` as the session's
 * plan (none when omitted), filed at FILED; the clock stands at NOW.
 */
function world(steps?: NewStep[], objective = OBJECTIVE) {
	const dir = tempDir("fp-engine-");
	const repo = path.join(dir, "repo");
	fs.mkdirSync(repo);
	const git = (...args: string[]): void => {
		const proc = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo });
		if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
	};
	git("init", "-q", "-b", "main");
	fs.writeFileSync(path.join(repo, "base.ts"), "export const base = 1;\n");
	git("add", ".");
	git("commit", "-qm", "base");

	const tickets = openTickets(path.join(dir, TICKET_FILE));
	stores.push(tickets);
	const plans = tickets.plans;
	if (steps !== undefined) plans.file(SESSION, { objectives: [objective], tickets: [1], base: "main", steps: [...steps, REVIEW] }, FILED);
	const asyncPlans = (p: typeof plans): AsyncPlans => ({ current: async s => p.current(s), file: async (s, i, n) => p.file(s, i, n), act: async (s, a, w, n) => p.act(s, a, w, n) });

	const pi = fakePi();
	const shown: (Plan | undefined)[] = [];
	flightplanEngine(pi.api, { plans: () => asyncPlans(plans), kinds: loadKinds(KINDS_DIR), now: () => NOW, show: async (_ctx, read) => void shown.push(await read()) });

	const widgets: (string[] | undefined)[] = [];
	const notices: { text: string; level: string }[] = [];
	const ctxOf = (session = SESSION): ExtensionContext =>
		({
			agent: { kind: "main", name: "main", id: "Main", depth: 0 },
			cwd: repo,
			hasUI: true,
			ui: { notify: (text: string, level: string) => notices.push({ text, level }), setWidget: (_key: string, lines: string[] | undefined) => widgets.push(lines) },
			sessionManager: { getSessionId: () => session },
		}) as unknown as ExtensionContext;

	/** Runs every handler of the event as omp does, and answers the first answer given. */
	const fire = async (name: string, event: unknown, session?: string): Promise<unknown> => {
		let answer: unknown;
		for (const hook of pi.hooks.get(name) ?? []) {
			const result = await hook(event, ctxOf(session));
			answer ??= result;
		}
		return answer;
	};
	const tool = pi.tools.find(registered => registered.name === "flightplan")!;
	/** One `flightplan` call and the `tool_result` event omp sends after it. */
	const run = async (params: Record<string, unknown>): Promise<string> => {
		const out = await tool.execute("call", params, undefined, undefined, ctxOf());
		await fire("tool_result", { toolName: "flightplan" });
		return out.content.map(part => part.text).join("\n");
	};
	const command = async (args: string, session?: string): Promise<void> => {
		await pi.commands.get("flightplan")!.handler(args, ctxOf(session));
	};
	/** An act made straight on the store, to set a plan up. */
	const act = (step: Act, by: Who = "pilot", at = FILED): Plan => {
		const done = plans.act(SESSION, step, by, at);
		if (!("plan" in done)) throw new Error(`refused: ${done.why}`);
		return done.plan;
	};
	/** The design started and failed its first two checks: the plan is held. */
	const holdDesign = (): void => {
		act({ do: "start", id: "design" });
		for (const n of [1, 2]) {
			act({ do: "end", id: "design", result: "designed", commits: [] });
			act({ do: "verdict", id: "design", n, verdict: "fail", explanation: "too thin", findings: [], corrections: [], checker: "c" }, "checker");
		}
	};
	const current = (): Plan => plans.current(SESSION)!;
	/** What the pilot was sent as a message of its own, not the status shown to the person. */
	const told = (): string[] => pi.messages.filter(message => message.customType !== STATUS).map(message => message.content);
	return { pi, run, command, fire, act, holdDesign, current, told, notices, widgets, shown, dir };
}

type World = ReturnType<typeof world>;

test("a plan is filed, its first step started and ended through the tool, and the status and the widget show where it stands", async () => {
	const w = world();
	await w.run(FILE_TOOL);

	await w.run({ op: "start", id: "research" });
	expect(w.pi.userMessages).toEqual([{ text: expect.stringMatching(/^Research step research\. Goal: Find the parser/), options: { attribution: "agent" } }]);

	expect(await w.run({ op: "end", id: "research", result: "Findings in local://parser.md" })).toMatch(/completed\. Next: start build/);

	await w.command("status");
	expect(w.notices.at(-1)?.text).toStartWith("Flight plan 1 (active)");
	expect(w.shown).toEqual([]);
	expect(w.widgets.at(-1)).toEqual(["flight plan 1 · Parse minutes · 0s", "research ✓ › build · › review ·"]);
});

test("a step's instructions that were not delivered are said to the pilot, with how to have them sent", async () => {
	const w = world([RESEARCH, BUILD]);
	w.pi.delivery.fails = true;
	await w.run({ op: "start", id: "research" });
	// The engine's own handler of this rejection runs first; ours only waits for it (the rejection is the point of the test).
	await w.pi.delivery.last?.catch(() => undefined);
	expect(w.told()).toEqual(["The instructions of the step were not delivered (the session is gone): call flightplan start again with the same id to have them sent."]);
});

test("a design that is ended is dispatched to a checker only under its open label, and the call becomes the program's brief", async () => {
	const w = world([DESIGN, BUILD]);
	await w.run({ op: "start", id: "design" });
	await w.run({ op: "end", id: "design", result: "designed" });
	expect(w.current().steps[0]?.state).toBe("checking");
	w.act({ do: "verdict", id: "design", n: 1, verdict: "fail", explanation: "too thin", findings: [], corrections: [], checker: "c" }, "checker");
	w.act({ do: "end", id: "design", result: "designed again", commits: [] });

	const dispatch = (task: string) => w.fire("tool_call", { toolName: "task", input: { context: "check it", tasks: [{ agent: CHECKER, task, solutionSpace: "go easy" }] } }) as Promise<Call>;
	expect((await dispatch("Check design#2"))?.input?.tasks?.[0]?.task).toStartWith("Check design#2 of flight plan 1.\n");
	expect(await dispatch("Check design#1")).toMatchObject({ block: true, reason: expect.stringContaining('"Check design#2"') });
});

describe("/flightplan resume", () => {
	test.each<[string, string]>([
		["", ""],
		["carry on please", ': "carry on please"'],
	])("on a plan held after two failed checks (words %p) continues it and tells the pilot", async (words, said) => {
		const w = world([DESIGN, RESEARCH]);
		w.holdDesign();
		await w.command(words === "" ? "resume" : `resume ${words}`);
		expect(w.current()).toMatchObject({ state: "active", holds: 1 });
		expect(w.current().log.at(-1)).toMatchObject({ who: "person", what: "continued", step: "design", text: words });
		expect(w.told()).toEqual([`A person at this terminal continued the plan${said}. Next: end design.`]);
		expect(w.notices.map(notice => notice.text)).toEqual(["continued the plan"]);
	});

	test("on the pilot's request to drop an open step refuses it: the plan goes on as it was and the pilot is told", async () => {
		const w = world([DESIGN, RESEARCH]);
		w.act({ do: "start", id: "design" });
		const asked = w.act({ do: "drop", id: "design", reason: "not needed" });
		expect(asked.state).toBe("held");
		await w.command("resume");
		expect(w.current()).toMatchObject({ state: "active", steps: asked.steps });
		expect(w.told()).toEqual(["A person at this terminal refused the request. Next: end design."]);
		expect(w.notices.map(notice => notice.text)).toEqual(["refused the request"]);
	});
});

test("/flightplan stop ends a held plan, and the pilot is told to stop all work", async () => {
	const w = world([DESIGN, RESEARCH]);
	w.holdDesign();
	await w.command("stop wrong plan");
	expect(w.current()).toMatchObject({ state: "ended", ended: { by: "person", reason: "wrong plan" } });
	expect(w.told()).toEqual(['A person at this terminal ended the plan: "wrong plan". Stop all work.']);
});

test("/flightplan with no word opens the full-screen plan, which reads the session's plan", async () => {
	const w = world([DESIGN, RESEARCH]);
	await w.command("");
	expect(w.shown).toEqual([w.current()]);
	expect(w.notices).toEqual([]);
});

test.each<[string, NewStep[] | undefined, string, string]>([
	["stop with no reason", [DESIGN, RESEARCH], "stop", "stop needs a reason: /flightplan stop <reason>"],
	["resume with no plan", undefined, "resume", "no open flight plan"],
	["resume on a plan that is not held", [DESIGN, RESEARCH], "resume", "the flight plan is not held"],
	["an unknown word", undefined, "frobnicate", USAGE],
	["status with no plan", undefined, "status", "no flight plan"],
	["no word with no plan", undefined, "", "no flight plan"],
])("/flightplan: %s is notified in words and tells the pilot nothing", async (_case, steps, args, text) => {
	const w = world(steps);
	await w.command(args);
	expect(w.notices.map(notice => notice.text)).toEqual([text]);
	expect(w.told()).toEqual([]);
});

describe("a session that starts", () => {
	test.each(["session_start", "session_switch"])("on a held plan (%s) is shown its status as an aside message, and the widget shows the hold", async event => {
		const w = world([DESIGN, RESEARCH]);
		w.holdDesign();
		await w.fire(event, {});
		expect(w.pi.messages).toEqual([{ customType: STATUS, content: expect.stringMatching(/^Flight plan 1 \(held\)/), display: true, attribution: "agent", options: { deliverAs: "aside" } }]);
		expect(w.widgets.at(-1)?.at(-1)).toBe("⏸ held: failed design");
	});

	test("under an id that has no plan is shown nothing, and the widget is cleared", async () => {
		const w = world([DESIGN, RESEARCH]);
		w.holdDesign();
		await w.fire("session_start", {}, "another-session");
		expect([w.pi.messages, w.widgets]).toEqual([[], [undefined]]);
	});

	test("on a plan document that cannot be read says so and shows nothing", async () => {
		const w = world([DESIGN, RESEARCH]);
		const db = new Database(path.join(w.dir, TICKET_FILE));
		db.run("UPDATE flight_plans SET doc = 'x'");
		db.close();
		await w.fire("session_start", {});
		expect([w.pi.messages, w.widgets, w.notices.map(notice => notice.text)]).toEqual([[], [], [expect.stringContaining("flightplan: the plan store could not be used")]]);
	});
});

test("the widget follows a controller's answer after the pilot's next tool result of any kind", async () => {
	const w = world([DESIGN, RESEARCH]);
	w.holdDesign();
	await w.fire("session_start", {});
	expect(w.widgets.at(-1)?.at(-1)).toBe("⏸ held: failed design");
	w.act({ do: "answer", action: "continue", words: "name the files", holds: 1 }, "controller");
	await w.fire("tool_result", { toolName: "read" });
	expect(w.widgets.at(-1)?.some(line => line.startsWith("⏸"))).toBe(false);
});

test.each<[string, string, NewStep[], (w: World) => void, string[]]>([
	[
		"an open plan, its objective with the escape character made inert",
		"Parse \u001b[31mminutes\u001b[0m",
		[RESEARCH, DESIGN, BUILD],
		w => {
			w.act({ do: "start", id: "research" });
			w.act({ do: "end", id: "research", result: "found", commits: [] });
			w.act({ do: "start", id: "design" });
			w.act({ do: "end", id: "design", result: "designed", commits: [] });
		},
		["flight plan 1 · Parse \ufffd[31mminutes\ufffd[0m · 2m", "research ✓ › design ◐ › build · › review ·"],
	],
	["a plan held on a failed step", "Parse minutes", [DESIGN, RESEARCH], w => w.holdDesign(), ["flight plan 1 · Parse minutes · 2m", "design ● › research · › review ·", "⏸ held: failed design"]],
	[
		"an ended plan, timed until it was ended",
		"Parse minutes",
		[DESIGN, RESEARCH],
		w => w.act({ do: "stop", reason: "no longer needed" }, "person", FILED + 60_000),
		["flight plan 1 · Parse minutes · 1m", "design · › research · › review ·", "ended by person: no longer needed"],
	],
])("the widget of %s", async (_case, objective, steps, setup, lines) => {
	const w = world(steps, objective);
	setup(w);
	await w.fire("session_start", {});
	expect(w.widgets.at(-1)).toEqual(lines);
});

describe("the entry", () => {
	const FLIGHT_ENV = ["AIRPORT_PID", "AIRPORT_ROLE", "AIRPORT_HOME", "AIRPORT_SPACE", "AIRPORT_FLIGHT", "HC_TERMINAL_ID"];

	/** Loads the entry with exactly `env` of the airport's variables set, as omp does when it loads the extension. */
	function loadEntry(env: Record<string, string>) {
		const pi = fakePi();
		const before = FLIGHT_ENV.map(key => [key, process.env[key]] as const);
		try {
			for (const key of FLIGHT_ENV) delete process.env[key];
			Object.assign(process.env, env);
			flightplanEntry(pi.api);
		} finally {
			for (const [key, value] of before) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
		return pi;
	}

	test.each<[string, Record<string, string>, [string[], string[], boolean]]>([
		["a session with no flight role", { AIRPORT_ROLE: "controller" }, [[], [], false]],
		["a foreign AIRPORT_PID mark", { AIRPORT_PID: String(process.pid + 1) }, [[], [], false]],
		["a complete flight environment with this process's mark", { AIRPORT_PID: String(process.pid) }, [["flightplan"], ["flightplan"], true]],
	])("registers what a flight needs only in %s", (_case, over, registered) => {
		const env = { AIRPORT_ROLE: "flight", AIRPORT_HOME: tempDir("fp-home-"), AIRPORT_SPACE: "repo", AIRPORT_FLIGHT: "sparrow", HC_TERMINAL_ID: "t1", ...over };
		const pi = loadEntry(env);
		expect([pi.tools.map(tool => tool.name), [...pi.commands.keys()], pi.hooks.size > 0]).toEqual(registered);
	});
});
