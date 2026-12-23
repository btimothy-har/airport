/** The pilot's `flightplan` tool and report presentation over a local HTTP stand-in of the flight-keyed plan contract. */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type AirportClient, createClient } from "../../../client/index.ts";
import type { Plan as ServerPlan, PlanItem as ServerPlanItem } from "../../../client/plans.ts";
import { serverPlans } from "../../shared/server/plans.ts";
import { sessionPlans } from "../../flight/index.ts";
import { flightplanTool } from "../../flight/tool.ts";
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

export const FLIGHT_ID = "flight-a";

export function makeStep(id: string, kind: "research" | "design" | "spec" | "build", state: ServerPlan["steps"][number]["state"], items: ServerPlanItem[] = []): ServerPlan["steps"][number] {
	return { id, kind, state, goal: `Goal for ${id}`, criteria: [`${id} works`], items };
}

export function makePlan(steps: ServerPlan["steps"], over: Partial<ServerPlan> = {}): ServerPlan {
	return {
		id: 5,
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
	onAnswer?: (stepId: string, body: Record<string, unknown>) => Response;
	onEnd?: (stepId: string, body: Record<string, unknown>, req: Request) => Response | Promise<Response>;
	onItem?: (stepId: string, itemId: string) => Response;
	onAct?: (body: Record<string, unknown>) => Response;
	timeoutMs?: number;
}

export function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

/** The pilot's tool over `client`, as omp calls it. */
export function bindTool(client: AirportClient, cwd: string, flightId = FLIGHT_ID) {
	const plans = sessionPlans({ ...serverPlans(client) } as unknown as Parameters<typeof sessionPlans>[0], "sp");
	const sent: string[] = [];
	const tools: RegisteredTool[] = [];
	const pi = {
		zod: OPAQUE_ZOD,
		registerTool: (tool: RegisteredTool) => tools.push(tool),
		// No flight-validator among the agents: filing a plan needs none.
		getAllTools: () => [{ name: "task", description: "Agents:\n- `scout`: read-only scout" }],
	} as unknown as ExtensionAPI;

	flightplanTool(pi, { flightId, plans: () => plans, now: () => 5_000, send: text => sent.push(text) });
	const tool = tools.find(t => t.name === "flightplan")!;

	const run = async (params: Record<string, unknown>, opts: { sessionId?: string; signal?: AbortSignal; kind?: "main" | "sub" } = {}) => {
		const ctx = {
			cwd,
			agent: { kind: opts.kind ?? "main" },
			sessionManager: { getSessionId: () => opts.sessionId ?? "sess-1" },
		} as unknown as ExtensionContext;
		const out = await tool.execute("call", params, opts.signal, undefined, ctx);
		return { text: out.content.map(part => part.text).join("\n"), isError: out.isError === true };
	};
	return { run, sent };
}

export function createToolFixture() {
	const dirs: string[] = [];
	const servers: Array<ReturnType<typeof Bun.serve>> = [];

	function isolateGitConfig() {
		const saved = { GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
		process.env.GIT_CONFIG_GLOBAL = "/dev/null";
		process.env.GIT_CONFIG_NOSYSTEM = "1";
		return () => {
			for (const [key, value] of Object.entries(saved)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		};
	}

	function cleanup() {
		for (const srv of servers.splice(0)) srv.stop(true);
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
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
				const answerMatch = /^\/api\/v1\/plans\/\d+\/steps\/([^/]+)\/answers$/.exec(url.pathname);
				if (req.method === "POST" && answerMatch) {
					const stepId = decodeURIComponent(answerMatch[1]!);
					if (handlers.onAnswer) return handlers.onAnswer(stepId, body!);
					return json(currentPlan ?? {}, 200);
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
		return { ...bindTool(client, repo), seen, setPlan: (p: ServerPlan) => (currentPlan = p) };
	}

	return { isolateGitConfig, cleanup, setupTool };
}
