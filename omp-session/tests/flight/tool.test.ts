/** The `flightplan` tool through its real registration: each op executed against a real plan store and git repository, with the tickets and the pilot's mailbox stubbed. */
import { afterAll, afterEach, beforeAll, describe, expect, mock, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createClient } from "../../../client/index.ts";
import { SERVER_URL_ENV, TOKEN_FILE_ENV } from "../../../core/host/server-env.ts";
import { type Act, type HoldReason, type NewStep, type Plan, PlanError, type Who } from "../../../core/store/plans.ts";
import { cleanHostEnv, cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../../testing/server.ts";
import { CHECKER } from "../../flight/checker.ts";
import type { AsyncPlans } from "../../flight/index.ts";
import { openSessionStore } from "../../shared/store.ts";
import { KINDS_DIR, loadKinds } from "../../flight/kinds.ts";
import { flightplanTool, renderStatus } from "../../flight/tool.ts";
import type { ToolOut } from "../../flight/util.ts";

mock.module("@oh-my-pi/pi-coding-agent/config/keybindings/keybindings", () => ({
	KeybindingsManager: { inMemory: () => ({ matches: () => false }) },
}));
mock.module("@oh-my-pi/pi-tui/driver/input/decoder", () => ({
	decodeInput: () => [],
}));
// Dynamic import so mock.module stand-ins register before flight/index.ts loads TUI view modules.
const { sessionPlans } = await import("../../flight/index.ts");

type RegisteredTool = { name: string; execute: (id: string, params: unknown, signal: unknown, onUpdate: unknown, ctx: ExtensionContext) => Promise<ToolOut> };
type Params = Record<string, unknown>;

/** The registration's schema builders are opaque: params go straight to `execute`. */
const OPAQUE_ZOD = new Proxy({}, { get: function chain(): unknown { return new Proxy(() => {}, { get: chain, apply: () => new Proxy({}, { get: chain }) }); } });

const SESSION = "omp-session";
const STEPS: NewStep[] = [
	{ id: "build", kind: "build", goal: "Add parseMinutes", criteria: ['parseMinutes("5m") is 300'] },
	{ id: "review", kind: "review", goal: "Review the change", criteria: ["nothing is left undone"] },
];
const RESEARCH_FIRST: NewStep[] = [{ id: "research", kind: "research", goal: "Find the parser", criteria: [] }, ...STEPS];
const TWO_RESEARCHES: NewStep[] = [
	{ id: "a", kind: "research", goal: "Read the parser", criteria: [] },
	{ id: "b", kind: "research", goal: "Read the tests", criteria: [] },
	STEPS[1],
];
const WITH_A_SECOND_BUILD: NewStep[] = [STEPS[0], { id: "one", kind: "research", goal: "Read the tests", criteria: [] }, { id: "two", kind: "build", goal: "Add formatMinutes", criteria: ["formatMinutes(300) is 5m"] }, STEPS[1]];
const FILE = { op: "file", objectives: ["Parse minutes"], tickets: [1], steps: [{ step: "build", goal: "Add parseMinutes", criteria: ['parseMinutes("5m") is 300'] }, { step: "review", goal: "Review the change", criteria: ["nothing is left undone"] }] };
const WHY = "the goal grew";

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

/**
 * The pilot's tool on a repository whose branch `work` has one commit (`built`) beyond `main` (`base`), over a real plan
 * store holding `steps` as the session's plan (none when `null`); `bare` is a directory that is no repository.
 */
async function world({ steps = STEPS, agents = [CHECKER], plans }: { steps?: NewStep[] | null; agents?: string[]; plans?: () => AsyncPlans } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-tool-"));
	dirs.push(dir);
	const repo = path.join(dir, "repo");
	const bare = path.join(dir, "bare");
	fs.mkdirSync(repo);
	fs.mkdirSync(bare);
	const git = (...args: string[]): string => {
		const proc = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, env: cleanHostEnv({ GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" }) });
		if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
		return proc.stdout.toString().trim();
	};
	git("init", "-q", "-b", "main");
	fs.writeFileSync(path.join(repo, "base.ts"), "export const base = 1;\n");
	git("add", ".");
	git("commit", "-qm", "base");
	const base = git("rev-parse", "HEAD");
	git("checkout", "-q", "-b", "work");
	fs.writeFileSync(path.join(repo, "parser.ts"), "export const parseMinutes = 1;\n");
	git("add", ".");
	git("commit", "-qm", "parser");
	const built = git("rev-parse", "HEAD");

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
	const pilotPlans = sessionPlans(pilotStore, space);
	if (steps !== null) {
		const filed = await pilotPlans.file(SESSION, { objectives: ["Parse minutes"], tickets: [1], base: "main", steps });
		if (!("plan" in filed)) throw new Error(`refused: ${filed.why}`);
	}
	const sent: string[] = [];
	const tools: RegisteredTool[] = [];
	const pi = {
		zod: OPAQUE_ZOD,
		registerTool: (tool: RegisteredTool) => tools.push(tool),
		getAllTools: () => [{ name: "task", description: `Agents:\n${agents.map(name => `- \`${name}\`: an agent`).join("\n")}` }],
	} as unknown as ExtensionAPI;
	flightplanTool(pi, {
		plans: plans ?? (() => pilotPlans),
		kinds: loadKinds(KINDS_DIR),
		now: () => 1000,
		send: text => sent.push(text),
	});
	const tool = tools.find(registered => registered.name === "flightplan")!;

	const run = async (params: Params, { cwd = repo, kind = "main" }: { cwd?: string; kind?: "main" | "sub" } = {}) => {
		const ctx = { cwd, agent: { kind }, sessionManager: { getSessionId: () => SESSION } } as unknown as ExtensionContext;
		const out = await tool.execute("call", params, undefined, undefined, ctx);
		return { text: out.content.map(part => part.text).join("\n"), isError: out.isError === true };
	};
	/** An act made straight on the store, to set a plan up. */
	const act = async (step: Act, by: Who = "pilot"): Promise<Plan> => {
		const done = await storeFor(by).planAct(space, SESSION, step, by);
		if (!("plan" in done)) throw new Error(`refused: ${done.why}`);
		return done.plan;
	};
	const current = (): Promise<Plan | undefined> => pilotPlans.current(SESSION);
	return { run, act, sent, base, built, bare, current };
}

type World = Awaited<ReturnType<typeof world>>;
type Options = NonNullable<Parameters<typeof world>[0]>;
type Out = Awaited<ReturnType<World["run"]>>;

const start = (id: string): Act => ({ do: "start", id });
const end = (id: string, commits: string[] = []): Act => ({ do: "end", id, result: "done", commits });
const lines = (text: string): string[] => text.split("\n").map(line => line.trim());

describe("file", () => {
	test("files the plan and answers with its status", async () => {
		const w = await world({ steps: null });
		const out = await w.run(FILE);
		const plan = (await w.current())!;
		expect(out.isError).toBe(false);
		expect(out.text).toStartWith("plan 1 filed.");
		expect(out.text).toContain("Flight plan 1 (active)");
		expect({ objectives: plan.objectives, tickets: plan.tickets, base: plan.base, steps: plan.steps.map(step => step.id) }).toEqual({ objectives: ["Parse minutes"], tickets: [1], base: "main", steps: ["build", "review"] });
	});

	test.each<[string, Options, (w: World) => Promise<Out>, (w: World) => string, number | undefined]>([
		["a directory that is no git repository", { steps: null }, w => w.run(FILE, { cwd: w.bare }), w => `base: ${w.bare} is not a git repository: a flight plan needs one`, undefined],
		[
			"an unknown step kind",
			{ steps: null },
			w => w.run({ ...FILE, steps: [{ step: "plan", goal: "Think" }, ...FILE.steps] }),
			() => 'step "plan" is not kind or kind:id (kinds: research, design, spec, build, review; id: lowercase letters, digits, hyphens)',
			undefined,
		],
		["the checker agent missing from the task tool", { steps: null, agents: ["devils-advocate"] }, w => w.run(FILE), () => "this plan needs what this session lacks: the agent flight-validator. Say so on your ticket: the person installs them.", undefined],
		["a second file while a plan is open", {}, w => w.run(FILE), () => "flight plan 1 is open: only a person ends a plan (/flightplan stop <reason>)", 1],
	])("refuses %s and files nothing new", async (_case, options, attempt, expected, stored) => {
		const w = await world(options);
		expect(await attempt(w)).toEqual({ text: expected(w), isError: true });
		expect((await w.current())?.id).toBe(stored);
	});
});

test.each<[string, Params, string]>([
	["file without objectives", { op: "file", tickets: [7], steps: FILE.steps }, "file needs objectives"],
	["start without an id", { op: "start" }, "start needs id"],
	["end without a result", { op: "end", id: "build", commits: [] }, "end needs result"],
	["add without a goal", { op: "add", step: "build:fix", reason: WHY }, "add needs goal"],
	["drop without a reason", { op: "drop", id: "review" }, "drop needs reason"],
])("%s is refused by the field's name", async (_case, params, expected) => {
	expect(await (await world()).run(params)).toEqual({ text: expected, isError: true });
});

describe("start", () => {
	test("opens the step and sends its instructions once, closed with how to end it", async () => {
		const w = await world();
		const out = await w.run({ op: "start", id: "build" });
		expect(out).toEqual({ text: "build open", isError: false });
		expect((await w.current())!.steps[0].state).toBe("open");
		expect(w.sent).toHaveLength(1);
		expect(w.sent[0]).toContain("Goal: Add parseMinutes");
		expect(w.sent[0]).toContain('- parseMinutes("5m") is 300');
		expect(w.sent[0]).toContain('call flightplan end {id: "build", result: "<…>"}');
	});

	test("a build started with a spec sheet is sent the spec build's instructions naming it", async () => {
		const w = await world();
		await w.run({ op: "start", id: "build", spec: "local://spec.md" });
		expect(w.sent[0]).toContain("held to a spec");
		expect(w.sent[0]).toContain("local://spec.md");
	});

	test("starting an open step again sends its instructions again, as they were", async () => {
		const w = await world();
		await w.run({ op: "start", id: "build" });
		const out = await w.run({ op: "start", id: "build" });
		expect(out).toEqual({ text: "build is open: its instructions are sent again, as it was started", isError: false });
		expect(w.sent).toHaveLength(2);
		expect(w.sent[1]).toBe(w.sent[0]);
	});

	test("a step is refused while the one in front of it is not done, and nothing is sent", async () => {
		const w = await world();
		const out = await w.run({ op: "start", id: "review" });
		expect(out).toEqual({ text: "step review starts once the steps before it are done: build is planned", isError: true });
		expect(w.sent).toEqual([]);
	});
});

describe("end", () => {
	const closes = (id: string) => ({ op: "end", id, result: "done", commits: [] });

	test.each<[string, Options, (w: World) => Promise<void>, (w: World) => Params, string]>([
		["an unchecked step closes and names what is next", { steps: RESEARCH_FIRST }, async w => { await w.act(start("research")); }, () => closes("research"), "research completed. Next: start build"],
		[
			"the plan's last step closes the plan",
			{ steps: [TWO_RESEARCHES[0], STEPS[1]] },
			async w => {
				for (const step of [start("a"), end("a"), start("review")]) await w.act(step);
			},
			() => closes("review"),
			"review completed. The flight plan is complete: report it as your assignment says.",
		],
	])("%s", async (_case, options, prepare, params, expected) => {
		const w = await world(options);
		await prepare(w);
		expect(await w.run(params(w))).toEqual({ text: expected, isError: false });
	});

	test.each<[string, Options, (w: World) => Promise<void>, (w: World) => Params, (w: World) => string]>([
		[
			"a commit that is not on the branch",
			{},
			async w => { await w.act(start("build")); },
			w => ({ op: "end", id: "build", result: "done", commits: [w.base] }),
			w => `commit ${w.base} is not a commit of this branch beyond main (a merge, a base commit or a commit of another branch does not count)`,
		],
		["a build with no commits", {}, async w => { await w.act(start("build")); }, () => ({ op: "end", id: "build", result: "done", commits: [] }), () => "end needs commits: name the commits you made for this step"],
		["a plan that was never filed", { steps: null }, async () => {}, () => closes("build"), () => "no open flight plan; file one"],
	])("refuses %s", async (_case, options, prepare, params, expected) => {
		const w = await world(options);
		await prepare(w);
		expect(await w.run(params(w))).toEqual({ text: expected(w), isError: true });
	});

	test("a build with a commit on the branch goes to checking, and the pilot is told how to dispatch its checker", async () => {
		const w = await world();
		await w.act(start("build"));
		const out = await w.run({ op: "end", id: "build", result: "parseMinutes added", commits: [w.built] });
		expect(out).toEqual({
			text: `build is being checked (build#1; failed check 2 holds the plan). No check runs until you dispatch the checker yourself: call \`task\` with one \`flight-validator\` whose task text is exactly "Check build#1", in a call of its own with no other task beside it. The program then writes its brief and the call's context in place of yours, and its yield is the verdict. When a checker ends without a verdict, you dispatch it again with the same task.`,
			isError: false,
		});
		const step = (await w.current())!.steps[0];
		expect({ state: step.state, commits: step.checks[0].commits }).toEqual({ state: "checking", commits: [w.built] });
	});

	test("ending the step that is being checked opens its next check", async () => {
		const w = await world();
		await w.act(start("build"));
		await w.act(end("build", [w.built]));
		const out = await w.run({ op: "end", id: "build", result: "again", commits: [w.built] });
		expect(out.text).toStartWith("build is being checked (build#2;");
		expect((await w.current())!.steps[0].checks).toHaveLength(2);
	});
});

describe("status", () => {
	test("says so when there is no plan", async () => {
		expect(await (await world({ steps: null })).run({ op: "status" })).toEqual({ text: "no flight plan; file one", isError: false });
	});

	test("shows the objectives, each step and what is next", async () => {
		const out = await (await world()).run({ op: "status" });
		expect(out.text).toContain("Parse minutes");
		expect(lines(out.text)).toContain("- build planned: Add parseMinutes");
		expect(lines(out.text)).toContain("- review planned: Review the change");
		expect(lines(out.text).at(-1)).toBe("next: start build");
	});

	test("shows a complete plan with the step that was dropped and why", async () => {
		const w = await world({ steps: TWO_RESEARCHES });
		await w.run({ op: "drop", id: "b", reason: "the first answer was enough" });
		for (const step of [start("a"), end("a"), start("review"), end("review")]) await w.act(step);
		const shown = lines((await w.run({ op: "status" })).text);
		expect(shown[0]).toBe("Flight plan 1 (complete)");
		expect(shown).toContain("- research:a completed: Read the parser");
		expect(shown).toContain("- research:b dropped: Read the tests — dropped: the first answer was enough");
	});
});

describe("add and move", () => {
	test.each<[string, Params, string]>([
		["right after the open step when none is named", { op: "add", step: "build:fix", goal: "Fix it", criteria: ["it is fixed"], reason: WHY }, "added build:fix after build"],
		["after the step it is told to follow", { op: "add", step: "review:again", goal: "Review it again", after: "review", reason: WHY }, "added review:again after review"],
	])("a step added %s is placed there", async (_case, params, expected) => {
		const w = await world();
		await w.act(start("build"));
		expect(await w.run(params)).toEqual({ text: expected, isError: false });
	});

	test("a planned step moves to just after the step named", async () => {
		const w = await world({ steps: WITH_A_SECOND_BUILD });
		await w.act(start("build"));
		const out = await w.run({ op: "move", id: "two", after: "build", reason: WHY });
		expect(out).toEqual({ text: "moved build:two after build", isError: false });
		expect((await w.current())!.steps.map(step => step.id)).toEqual(["build", "two", "one", "review"]);
	});

	test.each<[string, Params, string]>([
		["an id that repeats", { op: "add", step: "build", goal: "again", reason: WHY }, 'step id "build" repeats; give each step its own id'],
		["a step that is no kind", { op: "add", step: "fix up", goal: "Fix it", reason: WHY }, 'step "fix up" is not kind or kind:id (kinds: research, design, spec, build, review; id: lowercase letters, digits, hyphens)'],
		["a place after a step the plan lacks", { op: "add", step: "build:fix", goal: "Fix it", after: "ghost", reason: WHY }, "after: step ghost is not in the plan"],
		["moving the open step", { op: "move", id: "build", after: "review", reason: WHY }, "step build is open and stays where it is"],
	])("refuses %s with the rules' words", async (_case, params, expected) => {
		const w = await world();
		await w.act(start("build"));
		expect(await w.run(params)).toEqual({ text: expected, isError: true });
	});
});

describe("drop, criteria and objective", () => {
	test.each<[string, Params, string, (plan: Plan) => unknown, unknown]>([
		["changes the criteria of a planned step at once", { op: "criteria", id: "review", criteria: ["the tests are read"], reason: WHY }, "criteria of review changed", plan => plan.steps[1].criteria, ["the tests are read"]],
	])("%s", async (_case, params, expected, read, stored) => {
		const w = await world();
		await w.act(start("build"));
		expect(await w.run(params)).toEqual({ text: expected, isError: false });
		expect(read((await w.current())!)).toEqual(stored);
	});

	test("drops a planned step at once", async () => {
		const w = await world({ steps: RESEARCH_FIRST });
		expect(await w.run({ op: "drop", id: "research", reason: WHY })).toEqual({ text: "dropped research", isError: false });
		expect((await w.current())!.steps[0].state).toBe("dropped");
	});

	test.each<[string, Params, HoldReason]>([
		["dropping the open step", { op: "drop", id: "build", reason: WHY }, "drop"],
		["changing the criteria of the open step", { op: "criteria", id: "build", criteria: ["it parses hours too"], reason: WHY }, "criteria"],
		["changing the objective", { op: "objective", objectives: ["Parse minutes and hours"], reason: WHY }, "objective"],
	])("%s holds the plan for the controller and tells the pilot to ask it", async (_case, params, held) => {
		const w = await world();
		await w.act(start("build"));
		const out = await w.run(params);
		expect(out).toEqual({ text: `the plan is held until the controller decides: ${WHY}. Tell the controller with flight send what you ask and why, and wait.`, isError: false });
		const cur = (await w.current())!;
		expect({ state: cur.state, hold: cur.hold?.reason }).toEqual({ state: "held", hold: held });
	});

	const HELD_REFUSAL = "the plan is held: answer the hold or stop the plan";
	test.each<[string, Params, string]>([
		["start", { op: "start", id: "review" }, HELD_REFUSAL],
		["end", { op: "end", id: "build", result: "done", commits: ["nosuchcommit"] }, HELD_REFUSAL],
		["add", { op: "add", step: "build:fix", goal: "Fix it", reason: WHY }, HELD_REFUSAL],
		["move", { op: "move", id: "review", after: "build", reason: WHY }, HELD_REFUSAL],
		["drop", { op: "drop", id: "review", reason: WHY }, HELD_REFUSAL],
		["criteria", { op: "criteria", id: "review", criteria: ["the tests are read"], reason: WHY }, HELD_REFUSAL],
		["objective", { op: "objective", objectives: ["Parse hours"], reason: WHY }, HELD_REFUSAL],
		["file", FILE, "flight plan 1 is open: only a person ends a plan (/flightplan stop <reason>)"],
	])("a held plan refuses %s with the rules' held words", async (_case, params, expected) => {
		const w = await world();
		await w.act(start("build"));
		await w.run({ op: "drop", id: "build", reason: WHY });
		expect(await w.run(params)).toEqual({ text: expected, isError: true });
	});
});

describe("the tool's guards", () => {
	test("a sub-agent is refused, and files nothing", async () => {
		const w = await world({ steps: null });
		expect(await w.run(FILE, { kind: "sub" })).toEqual({ text: "flightplan ops run in the main session", isError: true });
		expect(await w.current()).toBeUndefined();
	});

	const throwing = (error: Error) => () => {
		throw error;
	};
	const broken = (error: Error): AsyncPlans => ({ current: throwing(error), file: throwing(error), act: throwing(error) });

	test.each<[string, Error, (error: Error) => () => AsyncPlans, Params]>([
		["a plan that cannot be read", new PlanError("flight plan 3 of omp-session cannot be read: its document is not JSON"), error => () => broken(error), { op: "status" }],
		["a database that stays locked", new Error("database is locked"), error => () => broken(error), { op: "start", id: "build" }],
		["a store that cannot be opened", new Error("database is locked"), throwing, { op: "status" }],
	])("%s is answered as a store that could not be used", async (_case, error, plans, params) => {
		const out = await (await world({ plans: plans(error) })).run(params);
		expect(out).toEqual({ text: `the plan store could not be used: ${error.message}`, isError: true });
	});
});

describe("renderStatus", () => {
	const failedThenChecking = async (w: World): Promise<Plan> => {
		await w.act(start("build"));
		await w.act(end("build", [w.built]));
		await w.act({ do: "verdict", id: "build", n: 1, verdict: "fail", explanation: "untested", findings: [{ priority: "P1", title: "Missing test", evidence: "no test" }], corrections: [], checker: CHECKER }, "checker");
		return w.act({ do: "end", id: "build", result: "built", commits: [w.built], answers: [{ disposition: "fixed" }] });
	};

	const STOP_ALL_WORK = "; stop all work: tell the controller with flight send what you ask and why, and wait for its answer; a person at this terminal can lift it with /flightplan resume";
	const head = (state: string, tickets: string): string[] => [`Flight plan 1 (${state})`, "objectives:", "- Parse minutes", tickets, "base: main"];
	const buildLines = ["  criteria:", '  - parseMinutes("5m") is 300'];
	const review = "- review planned: Review the change";

	test.each<[string, (w: World) => Promise<Plan>, string[]]>([
		[
			"a plan with no ticket and nothing started",
			async w => ({ ...(await w.current())!, tickets: [] }),
			[...head("active", "no tickets"), "- build planned: Add parseMinutes", ...buildLines, review, "next: start build"],
		],
		[
			"a held plan, with the hold and how long it has lasted",
			async w => {
				await w.act(start("build"));
				return w.act({ do: "drop", id: "build", reason: "start over" });
			},
			[
				...head("held", "tickets: 1"),
				"- build open: Add parseMinutes",
				...buildLines,
				review,
				`Held: the pilot asked to drop step build: "start over"${STOP_ALL_WORK} (held for 1s)`,
				`next: the plan is held: the pilot asked to drop step build: "start over"${STOP_ALL_WORK}`,
			],
		],
		[
			"an ended plan, with who ended it and why",
			async w => w.act({ do: "stop", reason: "the work moved to another flight" }, "person"),
			[
				...head("ended", "tickets: 1"),
				"- build planned: Add parseMinutes",
				...buildLines,
				review,
				"Ended by person: the work moved to another flight",
				'next: the plan was ended by person: "the work moved to another flight"',
			],
		],
		[
			"a step with a failed check, its finding, and a check that is running",
			failedThenChecking,
			[...head("active", "tickets: 1"), "- build checking: Add parseMinutes", ...buildLines, "  check 1: fail", "    P1 Missing test [fixed]", "  check 2: running", review, "next: wait for the verdict on build"],
		],
	])("shows %s", async (_case, makePlan, expected) => {
		const p = await makePlan(await world());
		expect(renderStatus(p, (p.hold?.since ?? p.filed) + 1000).split("\n")).toEqual(expected);
	});
});

test("end refused as already being checked answers with the open check's dispatch line", async () => {
	const w = await world();
	expect((await w.run({ op: "start", id: "build" })).isError).toBe(false);
	expect((await w.run({ op: "end", id: "build", result: "done", commits: [w.built] })).text).toContain("build#1");
	const realPlan = (await w.current())!;
	const wrapped = await world({
		plans: () => ({
			current: async () => realPlan,
			file: async () => ({ why: "unused" }),
			act: async () => ({ why: "step build is being checked" }),
		}),
	});
	const retried = await wrapped.run({ op: "end", id: "build", result: "done", commits: [wrapped.built] });
	expect(retried.isError).toBe(false);
	expect(retried.text).toContain("build is being checked (build#1");
	expect(retried.text).toContain('Check build#1');
});

test("end accepts finding answers, renderStatus shows them, and plan completion lists declined findings for the done report", async () => {
	const w = await world();
	await w.run({ op: "start", id: "build" });
	await w.run({ op: "end", id: "build", result: "built", commits: [w.built] });
	await w.act(
		{
			do: "verdict",
			id: "build",
			n: 1,
			verdict: "fail",
			explanation: "findings",
			findings: [
				{ priority: "P1", title: "bug", evidence: "a:1" },
				{ priority: "P2", title: "style", evidence: "a:2" },
			],
			corrections: [],
			checker: CHECKER,
		},
		"checker",
	);
	const retried = await w.run({
		op: "end",
		id: "build",
		result: "answered",
		commits: [w.built],
		answers: [{ disposition: "fixed" }, { disposition: "declined", reason: "out of scope" }],
	});
	expect(retried.isError).toBe(false);
	const status = renderStatus((await w.current())!, 1000);
	expect(status).toContain("    P1 bug [fixed]");
	expect(status).toContain("    P2 style [declined: out of scope]");
	await w.act({ do: "verdict", id: "build", n: 2, verdict: "pass", explanation: "ok", findings: [], corrections: [], checker: CHECKER }, "checker");
	await w.run({ op: "start", id: "review" });
	const completed = await w.run({ op: "end", id: "review", result: "reviewed" });
	expect(completed.isError).toBe(false);
	expect(completed.text).toContain("Declined findings (include in your done report):\n- build#1 P2 style — out of scope");
});
