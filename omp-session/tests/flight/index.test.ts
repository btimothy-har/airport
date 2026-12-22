/** The pilot's engine through its registrations on a fake `ExtensionAPI`: the tool, the checker hooks, the session hooks, the widget and `/flightplan`, over a real plan store and git repository. */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createClient } from "../../../client/index.ts";
import { ADMIN_TOKEN_FILE_ENV, SERVER_URL_ENV, SERVER_URL_FILE_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { type Act, type NewStep, nextText, type Plan, type Who } from "../../../core/store/plans.ts";
import { AirportError } from "../../../core/store/store.ts";
import { cleanHostEnv, cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../../testing/server.ts";
import { CHECKER } from "../../flight/checker.ts";
import type { Flight } from "../../flight/index.ts";
import { openSessionStore } from "../../shared/store.ts";
import { KINDS_DIR, loadKinds } from "../../flight/kinds.ts";
import type { ToolOut } from "../../flight/util.ts";

mock.module("@oh-my-pi/pi-coding-agent/config/keybindings/keybindings", () => ({
	KeybindingsManager: { inMemory: () => ({ matches: () => false }) },
}));
mock.module("@oh-my-pi/pi-tui/driver/input/decoder", () => ({
	decodeInput: () => [],
}));
// Dynamic import so mock.module stand-ins register before flight/index.ts loads TUI view modules.
const { default: flightplanEntry, createPersonPlanAct, flightplanEngine, sessionPlans } = await import("../../flight/index.ts");

type Hook = (event: unknown, ctx: ExtensionContext) => unknown;
type RegisteredTool = { name: string; execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: ExtensionContext) => Promise<ToolOut> };
type Command = { handler: (args: string, ctx: ExtensionContext) => Promise<void> | void };
type Sent = { customType: string; content: string; display: boolean; attribution: string; options: unknown };
/** What the `tool_call` hook answers: a block, or the call as rewritten. */
type Call = { block?: true; reason?: string; input?: { tasks?: { task: string }[] } } | undefined;

/** The registration's schema builders are opaque: params go straight to `execute`. */
const OPAQUE_ZOD = new Proxy({}, { get: function chain(): unknown { return new Proxy(() => {}, { get: chain, apply: () => new Proxy({}, { get: chain }) }); } });

const SESSION = "omp-session";
const STATUS = "airport.flightplan.status";
const OBJECTIVE = "Parse minutes";
const RESEARCH: NewStep = { id: "research", kind: "research", goal: "Find the parser", criteria: [] };
const DESIGN: NewStep = { id: "design", kind: "design", goal: "Design the parser", criteria: ["the parser is described"] };
const BUILD: NewStep = { id: "build", kind: "build", goal: "Add parseMinutes", criteria: ['parseMinutes("5m") is 300'] };
const REVIEW: NewStep = { id: "review", kind: "review", goal: "Review the change", criteria: [] };
const FILE_TOOL = { op: "file", objectives: [OBJECTIVE], tickets: [1], steps: [{ step: "research", goal: RESEARCH.goal, criteria: [] }, { step: "build", goal: BUILD.goal, criteria: BUILD.criteria }, { step: "review", goal: REVIEW.goal, criteria: [] }] };
const USAGE = "usage: /flightplan | /flightplan resume [words] | /flightplan stop <reason> | /flightplan status";

const dirs: string[] = [];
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

afterEach(async () => {
	await cleanupTestServers();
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
 * A flight's main session on a repository with branch `main`, over a real server holding `steps` as the session's
 * plan (none when omitted).
 */
async function world(steps?: NewStep[], objective = OBJECTIVE) {
	const dir = tempDir("fp-engine-");
	const repo = path.join(dir, "repo");
	fs.mkdirSync(repo);
	const git = (...args: string[]): void => {
		const proc = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, env: cleanHostEnv({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }) });
		if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
	};
	git("init", "-q", "-b", "main");
	fs.writeFileSync(path.join(repo, "base.ts"), "export const base = 1;\n");
	git("add", ".");
	git("commit", "-qm", "base");

	const server = await startServer(mkHome());
	const admin = createClient({ baseUrl: server.url, token: server.humanToken });
	const space = (await admin.agents.createTower({ place_key: repo, place_path: repo, repo_label: "repo" })).id;
	const pilotToken = await mintTokenFile(server, { role: "pilot", tower_id: space, flight_id: "a", terminal_key: "t1" });
	const controllerToken = await mintTokenFile(server, { role: "controller", tower_id: space, terminal_key: "t0" });
	const pilotStore = openSessionStore({ [SERVER_URL_ENV]: server.url, [TOKEN_FILE_ENV]: pilotToken.tokenFile });
	const controllerStore = openSessionStore({ [SERVER_URL_ENV]: server.url, [TOKEN_FILE_ENV]: controllerToken.tokenFile });
	const personStore = openSessionStore({ [SERVER_URL_ENV]: server.url, [TOKEN_FILE_ENV]: server.humanTokenFile });
	const storeFor = (by: Who) => (by === "controller" ? controllerStore : by === "person" ? personStore : pilotStore);
	await pilotStore.registerSession(space, { key: `${space}/a@t1`, terminal: "t1" });
	await pilotStore.identifySession(space, `${space}/a@t1`, "t1", SESSION);
	const plans = sessionPlans(pilotStore, space);
	if (steps !== undefined) {
		const filed = await plans.file(SESSION, { objectives: [objective], tickets: [1], base: "main", steps: [...steps, REVIEW] });
		if (!("plan" in filed)) throw new Error(`refused: ${filed.why}`);
	}
	let clock: number | undefined;
	const now = () => clock ?? Date.now();
	const personAct = createPersonPlanAct({ [SERVER_URL_ENV]: server.url, [ADMIN_TOKEN_FILE_ENV]: server.humanTokenFile });
	const pi = fakePi();
	const shown: (Plan | undefined)[] = [];
	flightplanEngine(pi.api, { plans: () => plans, kinds: loadKinds(KINDS_DIR), now, show: async (_ctx, read) => void shown.push(await read()), personAct });
	const widgets: (string[] | undefined)[] = [];
	const widgetWaiters: { match: (lines: string[] | undefined) => boolean; resolve: () => void }[] = [];
	const notices: { text: string; level: string }[] = [];
	const ctxOf = (session = SESSION): ExtensionContext =>
		({
			agent: { kind: "main", name: "main", id: "Main", depth: 0 },
			cwd: repo,
			hasUI: true,
			ui: {
				notify: (text: string, level: string) => notices.push({ text, level }),
				setWidget: (_key: string, lines: string[] | undefined) => {
					widgets.push(lines);
					for (let i = widgetWaiters.length - 1; i >= 0; i--) {
						if (widgetWaiters[i].match(lines)) {
							widgetWaiters.splice(i, 1)[0].resolve();
						}
					}
				},
			},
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
	const act = async (step: Act, by: Who = "pilot"): Promise<Plan> => {
		const done = await storeFor(by).planAct(space, SESSION, step, by);
		if (!("plan" in done)) throw new Error(`refused: ${done.why}`);
		return done.plan;
	};
	/** The design started and failed its first two checks: the plan is held. */
	const holdDesign = async (): Promise<void> => {
		await act({ do: "start", id: "design" });
		for (const n of [1, 2]) {
			await act({ do: "end", id: "design", result: "designed", commits: [] });
			await act({ do: "verdict", id: "design", n, verdict: "fail", explanation: "too thin", findings: [], corrections: [], checker: "c" }, "checker");
		}
	};
	const current = async (): Promise<Plan> => (await plans.current(SESSION))!;
	/** Waits until `setWidget` receives lines matching `match` (the `tool_result` hook refreshes the widget asynchronously). */
	const waitWidget = (match: (lines: string[] | undefined) => boolean): Promise<void> => {
		if (widgets.length > 0 && match(widgets.at(-1))) return Promise.resolve();
		const { promise, resolve } = Promise.withResolvers<void>();
		widgetWaiters.push({ match, resolve });
		return promise;
	};
	/** What the pilot was sent as a message of its own, not the status shown to the person. */
	const told = (): string[] => pi.messages.filter(message => message.customType !== STATUS).map(message => message.content);
	return { pi, run, command, fire, act, holdDesign, current, told, notices, widgets, waitWidget, shown, dir, server, setNow: (ms: number) => { clock = ms; } };
}

type World = Awaited<ReturnType<typeof world>>;

test("a plan is filed, its first step started and ended through the tool, and the status and the widget show where it stands", async () => {
	const w = await world();
	await w.run(FILE_TOOL);

	await w.run({ op: "start", id: "research" });
	expect(w.pi.userMessages).toEqual([{ text: expect.stringMatching(/^Research step research\. Goal: Find the parser/), options: { attribution: "agent" } }]);

	expect(await w.run({ op: "end", id: "research", result: "Findings in local://parser.md" })).toMatch(/completed\. Next: start build/);
	await w.waitWidget(lines => lines?.some(line => line.includes("research ✓")) === true);

	await w.command("status");
	expect(w.notices.at(-1)?.text).toStartWith("Flight plan 1 (active)");
	expect(w.shown).toEqual([]);
	expect(w.widgets.at(-1)).toEqual(["flight plan 1 · Parse minutes · 0s", "research ✓ › build · › review ·"]);
});

test("a step's instructions that were not delivered are said to the pilot, with how to have them sent", async () => {
	const w = await world([RESEARCH, BUILD]);
	w.pi.delivery.fails = true;
	await w.run({ op: "start", id: "research" });
	// The engine's own handler of this rejection runs first; ours only waits for it (the rejection is the point of the test).
	await w.pi.delivery.last?.catch(() => undefined);
	expect(w.told()).toEqual(["The instructions of the step were not delivered (the session is gone): call flightplan start again with the same id to have them sent."]);
});

test("a design that is ended is dispatched to a checker only under its open label, and the call becomes the program's brief", async () => {
	const w = await world([DESIGN, BUILD]);
	await w.run({ op: "start", id: "design" });
	await w.run({ op: "end", id: "design", result: "designed" });
	expect((await w.current()).steps[0]?.state).toBe("checking");
	await w.act({ do: "verdict", id: "design", n: 1, verdict: "fail", explanation: "too thin", findings: [], corrections: [], checker: "c" }, "checker");
	await w.act({ do: "end", id: "design", result: "designed again", commits: [] });

	const dispatch = (task: string) => w.fire("tool_call", { toolName: "task", input: { context: "check it", tasks: [{ agent: CHECKER, task, solutionSpace: "go easy" }] } }) as Promise<Call>;
	expect((await dispatch("Check design#2"))?.input?.tasks?.[0]?.task).toStartWith("Check design#2 of flight plan 1.\n");
	expect(await dispatch("Check design#1")).toMatchObject({ block: true, reason: expect.stringContaining('"Check design#2"') });
});

describe("/flightplan resume", () => {
	test.each<[string, string]>([
		["", ""],
		["carry on please", ': "carry on please"'],
	])("on a plan held after two failed checks (words %p) continues it and tells the pilot", async (words, said) => {
		const w = await world([DESIGN, RESEARCH]);
		await w.holdDesign();
		await w.command(words === "" ? "resume" : `resume ${words}`);
		expect(await w.current()).toMatchObject({ state: "active", holds: 1 });
		expect((await w.current()).log.at(-1)).toMatchObject({ who: "person", what: "continued", step: "design", text: words });
		expect(w.told()).toEqual([`A person at this terminal continued the plan${said}. Next: end design.`]);
		expect(w.notices.map(notice => notice.text)).toEqual(["continued the plan"]);
	});

	test("on the pilot's request to drop an open step refuses it: the plan goes on as it was and the pilot is told", async () => {
		const w = await world([DESIGN, RESEARCH]);
		await w.act({ do: "start", id: "design" });
		const asked = await w.act({ do: "drop", id: "design", reason: "not needed" });
		expect(asked.state).toBe("held");
		await w.command("resume");
		expect(await w.current()).toMatchObject({ state: "active", steps: asked.steps });
		expect(w.told()).toEqual(["A person at this terminal refused the request. Next: end design."]);
		expect(w.notices.map(notice => notice.text)).toEqual(["refused the request"]);
	});
});

test("/flightplan stop ends a held plan, and the pilot is told to stop all work", async () => {
	const w = await world([DESIGN, RESEARCH]);
	await w.holdDesign();
	await w.command("stop wrong plan");
	expect(await w.current()).toMatchObject({ state: "ended", ended: { by: "person", reason: "wrong plan" } });
	expect(w.told()).toEqual(['A person at this terminal ended the plan: "wrong plan". Stop all work.']);
});

test("/flightplan with no word opens the full-screen plan, which reads the session's plan", async () => {
	const w = await world([DESIGN, RESEARCH]);
	await w.command("");
	expect(w.shown).toEqual([await w.current()]);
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
	const w = await world(steps);
	await w.command(args);
	expect(w.notices.map(notice => notice.text)).toEqual([text]);
	expect(w.told()).toEqual([]);
});

describe("a session that starts", () => {
	test.each(["session_start", "session_switch"])("on a held plan (%s) is shown its status as an aside message, and the widget shows the hold", async event => {
		const w = await world([DESIGN, RESEARCH]);
		await w.holdDesign();
		await w.fire(event, {});
		expect(w.pi.messages).toEqual([{ customType: STATUS, content: expect.stringMatching(/^Flight plan 1 \(held\)/), display: true, attribution: "agent", options: { deliverAs: "aside" } }]);
		expect(w.widgets.at(-1)?.at(-1)).toBe("⏸ held: failed design");
	});

	test("under an id that has no plan is shown nothing, and the widget is cleared", async () => {
		const w = await world([DESIGN, RESEARCH]);
		await w.holdDesign();
		await w.fire("session_start", {}, "another-session");
		expect([w.pi.messages, w.widgets]).toEqual([[], [undefined]]);
	});

	test("when the plan store cannot be reached says so and shows nothing", async () => {
		const w = await world([DESIGN, RESEARCH]);
		await w.server.stop();
		await w.fire("session_start", {});
		expect([w.pi.messages, w.widgets, w.notices.map(notice => notice.text)]).toEqual([[], [], [expect.stringContaining("flightplan: the plan store could not be used")]]);
	});
});

test("the widget follows a controller's answer after the pilot's next tool result of any kind", async () => {
	const w = await world([DESIGN, RESEARCH]);
	await w.holdDesign();
	await w.fire("session_start", {});
	expect(w.widgets.at(-1)?.at(-1)).toBe("⏸ held: failed design");
	await w.act({ do: "answer", action: "continue", words: "name the files", holds: 1 }, "controller");
	await w.fire("tool_result", { toolName: "read" });
	await w.waitWidget(lines => lines !== undefined && !lines.some(line => line.startsWith("⏸")));
	expect(w.widgets.at(-1)?.some(line => line.startsWith("⏸"))).toBe(false);
});

test.each<[string, string, NewStep[], (w: World) => Promise<void>, string[]]>([
	[
		"an open plan, its objective with the escape character made inert",
		"Parse \u001b[31mminutes\u001b[0m",
		[RESEARCH, DESIGN, BUILD],
		async w => {
			await w.act({ do: "start", id: "research" });
			await w.act({ do: "end", id: "research", result: "found", commits: [] });
			await w.act({ do: "start", id: "design" });
			await w.act({ do: "end", id: "design", result: "designed", commits: [] });
		},
		["flight plan 1 · Parse \ufffd[31mminutes\ufffd[0m · 2m", "research ✓ › design ◐ › build · › review ·"],
	],
	["a plan held on a failed step", "Parse minutes", [DESIGN, RESEARCH], w => w.holdDesign(), ["flight plan 1 · Parse minutes · 2m", "design ● › research · › review ·", "⏸ held: failed design"]],
	[
		"an ended plan, timed until it was ended",
		"Parse minutes",
		[DESIGN, RESEARCH],
		async w => { await w.act({ do: "stop", reason: "no longer needed" }, "person"); },
		["flight plan 1 · Parse minutes · 0s", "design · › research · › review ·", "ended by person: no longer needed"],
	],
])("the widget of %s", async (_case, objective, steps, setup, lines) => {
	const w = await world(steps, objective);
	await setup(w);
	w.setNow((await w.current()).filed + 125_000);
	await w.fire("session_start", {});
	expect(w.widgets.at(-1)).toEqual(lines);
});

describe("the entry", () => {
	const FLIGHT_ENV = ["AIRPORT_PID", "AIRPORT_ROLE", "AIRPORT_HOME", "AIRPORT_SPACE", "AIRPORT_FLIGHT", "HC_TERMINAL_ID", "AIRPORT_REPO", "AIRPORT_REPO_LABEL", "AIRPORT_MAIN", SERVER_URL_ENV, SERVER_URL_FILE_ENV, TOKEN_FILE_ENV, ADMIN_TOKEN_FILE_ENV, "XDG_CONFIG_HOME", "HOME"];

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

	test("the flightplan entry refuses to load for a configured pilot without a server address", () => {
		const home = tempDir("fp-home-");
		const load = () => loadEntry({ AIRPORT_ROLE: "flight", AIRPORT_HOME: home, AIRPORT_SPACE: "repo", AIRPORT_FLIGHT: "sparrow", HC_TERMINAL_ID: "t1", AIRPORT_REPO: home, AIRPORT_REPO_LABEL: "repo", AIRPORT_MAIN: home });
		expect(load).toThrow(AirportError);
		expect(load).toThrow(/^server configuration is required: set AIRPORT_SERVER_URL or AIRPORT_SERVER_URL_FILE$/);
	});

	test.each<[string, Record<string, string>, [string[], string[], boolean]]>([
		["a session with no flight role", { AIRPORT_ROLE: "controller" }, [[], [], false]],
		["a foreign AIRPORT_PID mark", { AIRPORT_PID: String(process.pid + 1) }, [[], [], false]],
		["a complete flight environment with this process's mark", { AIRPORT_PID: String(process.pid) }, [["flightplan"], ["flightplan"], true]],
	])("registers what a flight needs only in %s", (_case, over, registered) => {
		const env = { AIRPORT_ROLE: "flight", AIRPORT_HOME: tempDir("fp-home-"), AIRPORT_SPACE: "repo", AIRPORT_FLIGHT: "sparrow", HC_TERMINAL_ID: "t1", [SERVER_URL_ENV]: "http://127.0.0.1:1", [TOKEN_FILE_ENV]: path.join(tempDir("fp-tok-"), "tok"), ...over };
		const pi = loadEntry(env);
		expect([pi.tools.map(tool => tool.name), [...pi.commands.keys()], pi.hooks.size > 0]).toEqual(registered);
	});

	test("/flightplan resume and stop call the server with only the person token: pilot and controller tokens are refused with 403, missing token is refused, and person token succeeds via XDG fallback or explicit env", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const space = (await admin.agents.createTower({ place_key: home, place_path: home, repo_label: "r" })).id;
		const pilotMint = await mintTokenFile(srv, { role: "pilot", tower_id: space, flight_id: "a", terminal_key: "t1" });
		const ctrlMint = await mintTokenFile(srv, { role: "controller", tower_id: space, terminal_key: `controller:${space}` });
		const humanFile = path.join(tempDir("fp-human-"), "human-token");
		fs.writeFileSync(humanFile, srv.humanToken);
		const pilotClient = createClient({ baseUrl: srv.url, token: pilotMint.token });
		const ompSession = "omp-entry-person-1";
		await pilotClient.agents.registerSession(space, { key: `${space}/a@t1`, terminal: "t1" });
		await pilotClient.agents.updateSession(space, `${space}/a@t1`, { terminal: "t1", omp_session_id: ompSession });
		const plan = await pilotClient.plans.create({
			omp_session_id: ompSession,
			objectives: ["Ship entry"],
			tickets: [1],
			base: "main",
			steps: [
				{ kind: "build", id: "build", goal: "Build", criteria: ["passes"] },
				{ kind: "review", id: "review", goal: "Review", criteria: [] },
			],
		});
		await pilotClient.plans.act(plan.id, { by: "pilot", act: { op: "start", id: "build" } });
		await pilotClient.plans.act(plan.id, { by: "pilot", act: { op: "drop", id: "build", reason: "not needed" } });

		const baseEnv = {
			AIRPORT_ROLE: "flight",
			AIRPORT_HOME: home,
			AIRPORT_SPACE: space,
			AIRPORT_FLIGHT: "a",
			HC_TERMINAL_ID: "t1",
			[SERVER_URL_ENV]: srv.url,
			[TOKEN_FILE_ENV]: pilotMint.tokenFile,
		};
		const runCmd = async (env: Record<string, string>, args: string) => {
			const pi = loadEntry(env);
			const notices: { text: string; level: string }[] = [];
			const ctx = {
				agent: { kind: "main", name: "main", id: "Main", depth: 0 },
				cwd: home,
				hasUI: true,
				ui: { notify: (text: string, level: string) => notices.push({ text, level }), setWidget: () => {} },
				sessionManager: { getSessionId: () => ompSession },
			} as unknown as ExtensionContext;
			await pi.commands.get("flightplan")!.handler(args, ctx);
			return notices;
		};

		// Pilot and controller tokens are refused by the server with 403.
		for (const badTokenFile of [pilotMint.tokenFile, ctrlMint.tokenFile]) {
			expect(await runCmd({ ...baseEnv, [ADMIN_TOKEN_FILE_ENV]: badTokenFile }, "resume")).toEqual([
				{ text: "role is not permitted to perform this plan action", level: "warning" },
			]);
			expect(await runCmd({ ...baseEnv, [ADMIN_TOKEN_FILE_ENV]: badTokenFile }, "stop nope")).toEqual([
				{ text: "role is not permitted to perform this plan action", level: "warning" },
			]);
		}
		expect((await admin.plans.getBySession(ompSession))?.state).toBe("held");

		// Missing human token file refuses before calling the server.
		const emptyXdg = tempDir("fp-xdg-empty-");
		const missing = await runCmd({ ...baseEnv, XDG_CONFIG_HOME: emptyXdg }, "resume");
		expect(missing).toEqual([
			{ text: `${ADMIN_TOKEN_FILE_ENV} or ${path.join(emptyXdg, "airport", "human-token")} is required for host operations`, level: "warning" },
		]);

		// Invalid human token surfaces a message naming the person token file (not the session token).
		const badHumanFile = path.join(tempDir("fp-bad-human-"), "human-token");
		fs.writeFileSync(badHumanFile, "not-a-valid-token");
		expect(await runCmd({ ...baseEnv, [ADMIN_TOKEN_FILE_ENV]: badHumanFile }, "resume")).toEqual([
			{ text: `the airport server refused the person token in ${badHumanFile}`, level: "warning" },
		]);

		// Explicit AIRPORT_ADMIN_TOKEN_FILE takes precedence over $XDG_CONFIG_HOME/airport/human-token.
		const badXdg = tempDir("fp-bad-xdg-");
		fs.mkdirSync(path.join(badXdg, "airport"), { recursive: true });
		fs.writeFileSync(path.join(badXdg, "airport", "human-token"), pilotMint.token);
		expect(await runCmd({ ...baseEnv, [ADMIN_TOKEN_FILE_ENV]: humanFile, XDG_CONFIG_HOME: badXdg }, "resume")).toEqual([
			{ text: "refused the request", level: "info" },
		]);
		expect((await admin.plans.getBySession(ompSession))?.state).toBe("active");

		// Re-hold via pilot drop request, then prove $XDG_CONFIG_HOME/airport/human-token fallback works when explicit env is unset.
		await pilotClient.plans.act(plan.id, { by: "pilot", act: { op: "drop", id: "build", reason: "try again" } });
		const xdg = tempDir("fp-xdg-");
		fs.mkdirSync(path.join(xdg, "airport"), { recursive: true });
		fs.writeFileSync(path.join(xdg, "airport", "human-token"), srv.humanToken);
		expect(await runCmd({ ...baseEnv, XDG_CONFIG_HOME: xdg }, "resume")).toEqual([{ text: "refused the request", level: "info" }]);
		expect((await admin.plans.getBySession(ompSession))?.state).toBe("active");

		// Re-hold again, then prove ~/.config/airport/human-token HOME fallback stops the plan when both explicit env and XDG are unset.
		const fakeHome = tempDir("fp-home-cfg-");
		fs.mkdirSync(path.join(fakeHome, ".config", "airport"), { recursive: true });
		fs.writeFileSync(path.join(fakeHome, ".config", "airport", "human-token"), srv.humanToken);
		expect(await runCmd({ ...baseEnv, HOME: fakeHome }, "stop enough")).toEqual([]);
		expect((await admin.plans.getBySession(ompSession))?.state).toBe("ended");
	}, 15_000);
});
