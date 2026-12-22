/** The pilot's `flightplan` tool through its real registration over a real local HTTP stand-in of the flight-keyed plan contract. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createClient } from "../../../client/index.ts";
import type { EndPlanStepResponse, Plan as ServerPlan, PlanItem as ServerPlanItem } from "../../../client/plans.ts";
import { holdText, type Plan } from "../../../core/store/plans.ts";
import { toPlan } from "../../../core/store/server-map.ts";
import { serverPlans } from "../../shared/server/plans.ts";
import { sessionPlans } from "../../flight/index.ts";
import { flightplanTool, renderStatus } from "../../flight/tool.ts";
import type { ToolOut } from "../../flight/util.ts";

type RegisteredTool = {
	name: string;
	execute: (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: ExtensionContext) => Promise<ToolOut>;
};

const OPAQUE_ZOD = new Proxy(
	{},
	{
		get: function chain(): unknown {
			return new Proxy(() => {}, { get: chain, apply: () => new Proxy({}, { get: chain }) });
		},
	},
);

const FLIGHT_ID = "sparrow-82";
const dirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];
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
	for (const srv of servers.splice(0)) srv.stop(true);
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeStep(id: string, kind: "research" | "design" | "spec" | "build", state: ServerPlan["steps"][number]["state"], items: ServerPlanItem[] = []): ServerPlan["steps"][number] {
	return { id, kind, state, goal: `Goal for ${id}`, criteria: [`${id} works`], fails: 0, holds_at: 2, checks: [], items };
}

function makePlan(steps: ServerPlan["steps"], over: Partial<ServerPlan> = {}): ServerPlan {
	return {
		id: 5,
		omp_session_id: "sess-1",
		flight_id: FLIGHT_ID,
		state: "active",
		base: "main",
		filed: 1000,
		holds: 0,
		objectives: ["Ship checks"],
		tickets: [12],
		steps,
		log: [],
		...over,
	};
}

interface StandInHandlers {
	plan?: ServerPlan;
	startPrompt?: string;
	onFile?: (body: Record<string, unknown>) => Response;
	onStart?: (stepId: string, body: Record<string, unknown>) => Response;
	onEnd?: (stepId: string, body: Record<string, unknown>, req: Request) => Response | Promise<Response>;
	onItem?: (stepId: string, itemId: string) => Response;
	onAct?: (body: Record<string, unknown>) => Response;
	timeoutMs?: number;
}

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function setupTool(handlers: StandInHandlers = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-tool-offline-"));
	dirs.push(dir);
	const repo = path.join(dir, "repo");
	fs.mkdirSync(repo);
	const git = (...args: string[]) => {
		const proc = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
			cwd: repo,
			env: { PATH: process.env.PATH ?? "", HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
		});
		if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
	};
	git("init", "-q", "-b", "main");
	fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 1;\n");
	git("add", ".");
	git("commit", "-qm", "init");

	let currentPlan = handlers.plan;
	const seen: { method: string; path: string; body?: unknown }[] = [];

	const srv = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const body = req.method === "POST" ? ((await req.json()) as Record<string, unknown>) : undefined;
			seen.push({ method: req.method, path: url.pathname, body });

			if (req.method === "POST" && url.pathname === "/api/v1/plans/flight") {
				if (handlers.onFile) return handlers.onFile(body!);
				const steps = (body!.steps as Array<{ id: string; kind: "research" | "design" | "spec" | "build"; goal: string; criteria: string[]; estimate_lines?: number }>).map(s => ({
					...makeStep(s.id, s.kind, "planned"),
					goal: s.goal,
					criteria: s.criteria,
					...(s.estimate_lines !== undefined ? { estimate_lines: s.estimate_lines } : {}),
				}));
				currentPlan = makePlan(steps, {
					base: String(body!.base),
					objectives: body!.objectives as string[],
					tickets: (body!.tickets as number[]) ?? [],
				});
				return json(currentPlan);
			}
			if (req.method === "GET" && url.pathname === `/api/v1/plans/by-flight/${FLIGHT_ID}`) {
				if (!currentPlan) return json({ error: "not_found", message: "no plan" }, 404);
				return json(currentPlan);
			}
			const startMatch = /^\/api\/v1\/plans\/\d+\/steps\/([^/]+)\/start$/.exec(url.pathname);
			if (req.method === "POST" && startMatch) {
				const stepId = decodeURIComponent(startMatch[1]!);
				if (handlers.onStart) return handlers.onStart(stepId, body!);
				if (!currentPlan) return json({ error: "not_found", message: "no plan" }, 404);
				currentPlan = {
					...currentPlan,
					steps: currentPlan.steps.map(s => (s.id === stepId ? { ...s, state: "open" } : s)),
				};
				return json({ plan: currentPlan, prompt: handlers.startPrompt ?? `Server prompt for ${stepId}.` });
			}
			const endMatch = /^\/api\/v1\/plans\/\d+\/steps\/([^/]+)\/end$/.exec(url.pathname);
			if (req.method === "POST" && endMatch) {
				const stepId = decodeURIComponent(endMatch[1]!);
				if (handlers.onEnd) return handlers.onEnd(stepId, body!, req);
				return json({ error: "not_implemented", message: "unhandled end" }, 501);
			}
			const itemMatch = /^\/api\/v1\/plans\/\d+\/steps\/([^/]+)\/items\/([^/]+)$/.exec(url.pathname);
			if (req.method === "GET" && itemMatch) {
				const stepId = decodeURIComponent(itemMatch[1]!);
				const itemId = decodeURIComponent(itemMatch[2]!);
				if (handlers.onItem) return handlers.onItem(stepId, itemId);
				const item = currentPlan?.steps.find(s => s.id === stepId)?.items?.find(i => i.id === itemId);
				if (!item) return json({ error: "not_found", message: `item ${itemId} not found` }, 404);
				return json(item);
			}
			if (req.method === "POST" && /^\/api\/v1\/plans\/\d+\/act$/.exec(url.pathname)) {
				if (handlers.onAct) return handlers.onAct(body!);
				return json(currentPlan ?? {}, 200);
			}
			return json({ error: "not_found", message: "unknown route" }, 404);
		},
	});
	servers.push(srv);

	const client = createClient({ baseUrl: srv.url.toString(), token: "tok", timeoutMs: handlers.timeoutMs ?? 5_000 });
	const plans = sessionPlans({ ...serverPlans(client) } as unknown as Parameters<typeof sessionPlans>[0], "sp");
	const sent: string[] = [];
	const tools: RegisteredTool[] = [];
	const pi = {
		zod: OPAQUE_ZOD,
		registerTool: (tool: RegisteredTool) => tools.push(tool),
		// Explicitly omit flight-validator to prove file no longer requires it.
		getAllTools: () => [{ name: "task", description: "Agents:\n- `scout`: read-only scout" }],
	} as unknown as ExtensionAPI;

	flightplanTool(pi, { flightId: FLIGHT_ID, plans: () => plans, now: () => 5_000, send: text => sent.push(text) });
	const tool = tools.find(t => t.name === "flightplan")!;

	const run = async (params: Record<string, unknown>, opts: { sessionId?: string; signal?: AbortSignal; kind?: "main" | "sub" } = {}) => {
		const ctx = {
			cwd: repo,
			agent: { kind: opts.kind ?? "main" },
			sessionManager: { getSessionId: () => opts.sessionId ?? "sess-1" },
		} as unknown as ExtensionContext;
		const out = await tool.execute("call", params, opts.signal, undefined, ctx);
		return { text: out.content.map(part => part.text).join("\n"), isError: out.isError === true };
	};

	return { run, sent, seen, setPlan: (p: ServerPlan) => (currentPlan = p) };
}

describe("flightplan tool", () => {
	test("file refuses review and files flight-keyed steps with estimate_lines without requiring flight-validator", async () => {
		const w = setupTool();
		const bad = await w.run({ op: "file", objectives: ["Ship it"], steps: [{ step: "review", goal: "Review it" }] });
		expect(bad).toEqual({
			isError: true,
			text: 'step "review" is not kind or kind:id (kinds: research, design, spec, build; id: lowercase letters, digits, hyphens)',
		});

		const ok = await w.run({
			op: "file",
			objectives: ["Ship it"],
			steps: [{ step: "build", goal: "Build it", criteria: ["tests pass"], estimate_lines: 120 }],
		});
		expect(ok.isError).toBe(false);
		expect(ok.text.startsWith("plan 5 filed.")).toBe(true);
		const fileCall = w.seen.find(c => c.path === "/api/v1/plans/flight");
		expect(fileCall?.body).toMatchObject({
			flight_id: FLIGHT_ID,
			steps: [{ id: "build", kind: "build", goal: "Build it", criteria: ["tests pass"], estimate_lines: 120 }],
		});
	});

	test("start delivers the server-provided prompt verbatim and repeats cleanly on an already-open step", async () => {
		const w = setupTool({
			plan: makePlan([makeStep("build", "build", "planned")]),
			startPrompt: "Server build prompt for build.",
		});
		const first = await w.run({ op: "start", id: "build", spec: "local://s.md" });
		expect(first).toEqual({ isError: false, text: "build open" });
		expect(w.sent).toEqual(["Server build prompt for build."]);

		const second = await w.run({ op: "start", id: "build" });
		expect(second).toEqual({ isError: false, text: "build is open: its instructions are sent again, as it was started" });
		expect(w.sent).toEqual(["Server build prompt for build.", "Server build prompt for build."]);
	});

	test("end formats completed (with optional size_notice), suggestions only, blocking + suggestions, and held_for_controller outcomes", async () => {
		const basePlan = makePlan([makeStep("build", "build", "open")]);
		let nextEnd: EndPlanStepResponse = {
			plan: makePlan([makeStep("build", "build", "completed")], { state: "complete" }),
			outcome: "completed",
			blocking: [],
			suggestions: [],
			size_notice: "build patch is 450 lines (estimate 200)",
		};
		const w = setupTool({
			plan: basePlan,
			onEnd: () => json(nextEnd),
		});

		const completed = await w.run({ op: "end", id: "build", result: "Implemented parser." });
		expect(completed.isError).toBe(false);
		expect(completed.text).toBe(
			"build completed. The flight plan is complete: report it as your assignment says.\nbuild patch is 450 lines (estimate 200)",
		);

		nextEnd = {
			plan: basePlan,
			outcome: "await_pilot_answers",
			summary: "Looks good with two suggestions.",
			blocking: [],
			suggestions: [
				{ id: "S1", title: "Extract helper" },
				{ id: "S2", title: "Tighten error text" },
			],
		};
		const suggestionsOnly = await w.run({ op: "end", id: "build", result: "Done." });
		expect(suggestionsOnly.isError).toBe(false);
		expect(suggestionsOnly.text).toContain("build has open suggestions (no blocking items):");
		expect(suggestionsOnly.text).toContain("- S1 Extract helper");
		expect(suggestionsOnly.text).toContain("- S2 Tighten error text");
		expect(suggestionsOnly.text).toContain("Use flightplan item to read an item's evidence. Call flightplan end again with one answer per open suggestion (actioned, ignored, or duplicate).");

		nextEnd = {
			plan: makePlan([makeStep("build", "build", "held")]),
			outcome: "held_for_pilot",
			summary: "One bug found.",
			blocking: [{ id: "B1", title: "Null deref on empty input", evidence: "src/a.ts:12 throws TypeError" }],
			suggestions: [{ id: "S1", title: "Rename var" }],
		};
		const heldForPilot = await w.run({ op: "end", id: "build", result: "Done." });
		expect(heldForPilot.isError).toBe(false);
		expect(heldForPilot.text).toContain("- B1 Null deref on empty input\n  src/a.ts:12 throws TypeError");
		expect(heldForPilot.text).toContain("- S1 Rename var");

		const heldPlan = makePlan([makeStep("build", "build", "held")], {
			state: "held",
			holds: 1,
			hold: { reason: "declined", step: "build", text: "B1 declined", since: 1000 },
		});
		nextEnd = {
			plan: heldPlan,
			outcome: "held_for_controller",
			blocking: [{ id: "B1", title: "Null deref", evidence: "src/a.ts:12" }],
			suggestions: [],
		};
		const heldForController = await w.run({
			op: "end",
			id: "build",
			result: "Declined B1",
			answers: [{ id: "B1", disposition: "declined", reason: "out of scope" }],
		});
		expect(heldForController.isError).toBe(false);
		expect(heldForController.text).toContain(holdText(toPlan(heldPlan) as Plan));
		expect(heldForController.text).toContain("- B1 Null deref\n  src/a.ts:12");
		expect(heldForController.text).toContain("Wait for the controller's answer.");
	});

	test("end surfaces server refusal verbatim when an item is left unanswered", async () => {
		const w = setupTool({
			plan: makePlan([makeStep("build", "build", "open")]),
			onEnd: () => json({ error: "invalid", message: "item S1 has no answer" }, 400),
		});
		const out = await w.run({ op: "end", id: "build", result: "Done.", answers: [] });
		expect(out).toEqual({ isError: true, text: "item S1 has no answer" });
	});

	test("end waits past the client default timeout without timing out, and Esc abort tells the pilot the check is still running", async () => {
		// Exercises real AbortSignal.timeout(30) against a slow 90 ms stand-in response to prove endStep ignores timeoutMs.
		const donePlan = makePlan([makeStep("build", "build", "completed")], { state: "complete" });
		let mode: "slow" | "hang" = "slow";
		const w = setupTool({
			plan: makePlan([makeStep("build", "build", "open")]),
			timeoutMs: 30,
			onEnd: async (_stepId, _body, req) => {
				if (mode === "slow") {
					await Bun.sleep(90);
					return json({ plan: donePlan, outcome: "completed", blocking: [], suggestions: [] });
				}
				const { promise, resolve } = Promise.withResolvers<Response>();
				req.signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 })), { once: true });
				return promise;
			},
		});

		const slowOut = await w.run({ op: "end", id: "build", result: "Done." });
		expect(slowOut.isError).toBe(false);
		expect(slowOut.text).toContain("build completed.");

		mode = "hang";
		const ac = new AbortController();
		const pending = w.run({ op: "end", id: "build", result: "Done." }, { signal: ac.signal });
		ac.abort();
		const aborted = await pending;
		expect(aborted).toEqual({
			isError: false,
			text: "The check for build is still running on the server; its report will arrive as a message when it finishes.",
		});
	});

	test("item fetches full evidence and history and resolves omitted step id (current step, single match, missing, ambiguous)", async () => {
		const s1Design: ServerPlanItem = {
			id: "S1",
			kind: "suggestion",
			title: "Design note",
			evidence: "design.md:5",
			state: "actioned",
			history: [{ at: 1000, by: "checker", event: "raised", look: 1 }],
		};
		const s1Build: ServerPlanItem = {
			id: "S1",
			kind: "suggestion",
			title: "Extract helper",
			evidence: "src/x.ts:10-30 duplicates parse",
			state: "open",
			history: [{ at: 1000, by: "checker", event: "raised", look: 1 }],
		};
		const w = setupTool({
			plan: makePlan([
				makeStep("design", "design", "completed", [s1Design]),
				makeStep("build", "build", "open", [s1Build]),
			]),
		});

		// Current step wins when both design and build have S1.
		const fromCurrent = await w.run({ op: "item", item: "S1" });
		expect(fromCurrent.isError).toBe(false);
		expect(fromCurrent.text).toContain("S1 [suggestion, open] Extract helper");
		expect(fromCurrent.text).toContain("src/x.ts:10-30 duplicates parse");
		expect(fromCurrent.text).toContain("- raised by checker (look 1)");

		// Explicit id fetches design's S1.
		const explicit = await w.run({ op: "item", id: "design", item: "S1" });
		expect(explicit.isError).toBe(false);
		expect(explicit.text).toContain("design.md:5");

		// Missing item returns error naming it.
		expect(await w.run({ op: "item", item: "X9" })).toEqual({ isError: true, text: "item X9 not found in plan" });

		// Single non-current match resolves cleanly.
		w.setPlan(makePlan([makeStep("design", "design", "completed", [s1Design]), makeStep("build", "build", "open", [])]));
		const single = await w.run({ op: "item", item: "S1" });
		expect(single.isError).toBe(false);
		expect(single.text).toContain("design.md:5");

		// Multiple non-current matches ask for explicit id.
		w.setPlan(
			makePlan([
				makeStep("design", "design", "completed", [s1Design]),
				makeStep("spec", "spec", "completed", [s1Design]),
				makeStep("build", "build", "open", []),
			]),
		);
		expect(await w.run({ op: "item", item: "S1" })).toEqual({
			isError: true,
			text: "item S1 appears in multiple steps (design, spec): pass id",
		});
	});

	test("status recovers the same plan across a pilot session restart and lists every step's items", async () => {
		const plan = makePlan([
			makeStep("design", "design", "completed", [
				{ id: "S1", kind: "suggestion", title: "Clarify boundary", evidence: "design.md:1", state: "actioned", history: [] },
			]),
			makeStep("build", "build", "held", [
				{ id: "B1", kind: "blocking", title: "Handle empty input", evidence: "src/a.ts:9", state: "open", history: [] },
			]),
		]);
		const w = setupTool({ plan });
		const beforeRestart = await w.run({ op: "status" }, { sessionId: "sess-1" });
		const afterRestart = await w.run({ op: "status" }, { sessionId: "sess-2" });
		expect(afterRestart).toEqual(beforeRestart);
		expect(afterRestart.text).toContain("- S1 [suggestion, actioned] Clarify boundary");
		expect(afterRestart.text).toContain("- B1 [blocking, open] Handle empty input");
		expect(renderStatus(toPlan(plan), 5_000)).toBe(afterRestart.text);
	});
});
