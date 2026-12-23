/** Wait, abort, disconnect, server-error, and pre-connect retry behaviour of `flightplan end`. */
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { type AirportClient, createClient, type FetchLike, readUrlFile } from "../../../client/index.ts";
import type { Plan as ServerPlan } from "../../../client/plans.ts";
import { sessionPlans } from "../../flight/index.ts";
import { flightplanTool } from "../../flight/tool.ts";
import type { ToolOut } from "../../flight/util.ts";
import { serverPlans } from "../../shared/server/plans.ts";
import { PlanEndInterruptedError } from "../../shared/store.ts";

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

const FLIGHT_ID = "finch-14";
const servers: Array<{ stop(closeActiveConnections?: boolean): unknown }> = [];
const dirs: string[] = [];

afterEach(() => {
	for (const srv of servers.splice(0)) srv.stop(true);
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function makeStep(
	id: string,
	kind: "research" | "design" | "spec" | "build",
	state: ServerPlan["steps"][number]["state"] = "open",
): ServerPlan["steps"][number] {
	return { id, kind, state, goal: `Goal for ${id}`, criteria: [`${id} works`], items: [] };
}

function makePlan(steps: ServerPlan["steps"]): ServerPlan {
	return {
		id: 7,
		flight_id: FLIGHT_ID,
		state: "active",
		base: "main",
		filed: 1000,
		holds: 0,
		objectives: ["Verify end wait behaviour"],
		tickets: [],
		steps,
		log: [],
	};
}

function buildTool(client: AirportClient) {
	const store = serverPlans(client);
	const plans = sessionPlans(store as unknown as Parameters<typeof sessionPlans>[0], "sp");
	const tools: RegisteredTool[] = [];
	const pi = {
		zod: OPAQUE_ZOD,
		registerTool: (tool: RegisteredTool) => tools.push(tool),
	} as unknown as ExtensionAPI;
	flightplanTool(pi, { flightId: FLIGHT_ID, plans: () => plans, now: () => 5_000, send: () => {} });
	const tool = tools.find(t => t.name === "flightplan")!;
	const run = async (params: Record<string, unknown>, signal?: AbortSignal) => {
		const ctx = {
			cwd: process.cwd(),
			agent: { kind: "main" },
			sessionManager: { getSessionId: () => "sess-wait" },
		} as unknown as ExtensionContext;
		const out = await tool.execute("call", params, signal, undefined, ctx);
		return { text: out.content.map(part => part.text).join("\n"), isError: out.isError === true };
	};
	return { run, store };
}

function setupServerTool(handlers: {
	plan?: ServerPlan;
	onLookup?: (req: Request) => Response | Promise<Response>;
	onEnd?: (stepId: string, req: Request) => Response | Promise<Response>;
}) {
	const seen: { method: string; path: string }[] = [];
	const srv = Bun.serve({
		port: 0,
		async fetch(req) {
			const url = new URL(req.url);
			seen.push({ method: req.method, path: url.pathname });
			if (req.method === "GET" && url.pathname === `/api/v1/plans/by-flight/${FLIGHT_ID}`) {
				if (handlers.onLookup) return handlers.onLookup(req);
				if (!handlers.plan) return json({ error: "not_found", message: "no plan" }, 404);
				return json(handlers.plan);
			}
			const endMatch = /^\/api\/v1\/plans\/\d+\/steps\/([^/]+)\/end$/.exec(url.pathname);
			if (req.method === "POST" && endMatch) {
				const stepId = decodeURIComponent(endMatch[1]!);
				if (handlers.onEnd) return handlers.onEnd(stepId, req);
			}
			return json({ error: "not_found", message: "unknown route" }, 404);
		},
	});
	servers.push(srv);
	const client = createClient({ baseUrl: srv.url.toString(), token: "tok", timeoutMs: 5_000 });
	return { ...buildTool(client), seen };
}

const BROKEN_WAIT_GUIDANCE =
	"Run flightplan status. If the step is being checked, do not call end again: its result arrives as a message. If status shows a check result for this step that you have not read, that is the result: act on it once, also when a message brings it again.";
const UNCERTAIN_GUIDANCE = `${BROKEN_WAIT_GUIDANCE} If status shows neither and the step still waits for your end (open, or held for your answers), the end did not reach the server: call end again.`;

function expectStillRunning(out: { isError: boolean; text: string }): void {
	expect(out.isError).toBe(false);
	expect(out.text).toMatch(/the check may still be running on the server\. Run flightplan status/);
	expect(out.text).toEndWith(BROKEN_WAIT_GUIDANCE);
}

function expectUncertain(out: { isError: boolean; text: string }, lead: string): void {
	expect(out.isError).toBe(false);
	expect(out.text).toBe(`${lead} ${UNCERTAIN_GUIDANCE}`);
}

function expectNotStillRunning(out: { isError: boolean; text: string }): void {
	expect(out.isError).toBe(true);
	expect(out.text).not.toMatch(/still (?:be )?running/);
	expect(out.text).not.toContain(BROKEN_WAIT_GUIDANCE);
}

function waitUntilAborted(req: Request, onReached: () => void): Promise<Response> {
	onReached();
	const { promise, resolve } = Promise.withResolvers<Response>();
	req.signal.addEventListener("abort", () => resolve(new Response(null, { status: 499 })), { once: true });
	return promise;
}

describe("flightplan end wait and cancellation", () => {
	test("aborting before an HTTP response arrives gives conditional status guidance without retrying", async () => {
		const endReached = Promise.withResolvers<void>();
		const w = setupServerTool({
			plan: makePlan([makeStep("build", "build", "open")]),
			onEnd: (_stepId, req) => waitUntilAborted(req, () => endReached.resolve()),
		});

		const ac = new AbortController();
		const pending = w.run({ op: "end", id: "build", result: "Done." }, ac.signal);
		await endReached.promise;
		ac.abort();

		expectUncertain(await pending, "Cannot tell whether end reached the server.");
		expect(w.seen.filter(call => call.path.endsWith("/end"))).toHaveLength(1);
	});

	test("aborting after a 2xx HTTP response arrives retains still-running wait guidance without retrying", async () => {
		const plan = makePlan([makeStep("build", "build", "open")]);
		const readingBody = Promise.withResolvers<void>();
		let endCalls = 0;
		const streamFetch: FetchLike = async (input, init) => {
			const url = new URL(String(input));
			if (url.pathname.endsWith(`/by-flight/${FLIGHT_ID}`)) return json(plan);
			endCalls++;
			const stream = new ReadableStream<Uint8Array>({
				pull(controller) {
					readingBody.resolve();
					init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason), { once: true });
				},
			});
			return new Response(stream, { status: 200 });
		};
		const w = buildTool(createClient({ baseUrl: "http://127.0.0.1:1", token: "tok", fetch: streamFetch }));
		const ac = new AbortController();
		const pending = w.run({ op: "end", id: "build", result: "Done." }, ac.signal);
		await readingBody.promise;
		ac.abort();

		expect(await pending).toEqual({
			isError: false,
			text: `Stopped waiting for build; the check may still be running on the server. ${BROKEN_WAIT_GUIDANCE}`,
		});
		expect(endCalls).toBe(1);
	});

	test("a lost connection before a 2xx response gives conditional guidance without retrying, while a mid-body disconnect after 200 retains still-running guidance", async () => {
		const plan = makePlan([makeStep("design", "design", "open")]);
		let endCalls = 0;
		const resetFetch: FetchLike = async input => {
			const url = new URL(String(input));
			if (url.pathname.endsWith(`/by-flight/${FLIGHT_ID}`)) return json(plan);
			endCalls++;
			if (endCalls > 1) return json({ error: "conflict", message: "The check is running; its result will arrive as a message." }, 409);
			throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
		};
		const resetTool = buildTool(createClient({ baseUrl: "http://127.0.0.1:1", token: "tok", fetch: resetFetch }));
		expectUncertain(
			await resetTool.run({ op: "end", id: "design", result: "Design done." }),
			"Lost connection while ending design; cannot tell whether end reached the server.",
		);
		expect(endCalls).toBe(1);

		// Mid-body disconnect after 200 headers knows the server accepted end and retains still-running guidance.
		const midBodyFetch: FetchLike = async input => {
			const url = new URL(String(input));
			if (url.pathname.endsWith(`/by-flight/${FLIGHT_ID}`)) return json(plan);
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.error(Object.assign(new Error("connection closed"), { code: "ConnectionClosed" }));
				},
			});
			return new Response(stream, { status: 200 });
		};
		const midBodyTool = buildTool(createClient({ baseUrl: "http://127.0.0.1:1", token: "tok", fetch: midBodyFetch }));
		expectStillRunning(await midBodyTool.run({ op: "end", id: "design", result: "Design done." }));
	});

	test("server 5xx error after a checked end gives conditional guidance without retrying, while 501 and 401/403/404 stay errors", async () => {
		let status = 502;
		const w = setupServerTool({
			plan: makePlan([makeStep("spec", "spec", "open")]),
			onEnd: () => json({ error: "internal", message: "gateway error" }, status),
		});

		for (const code of [500, 502, 503, 504]) {
			status = code;
			expectUncertain(
				await w.run({ op: "end", id: "spec", result: "Spec done." }),
				"The server returned an error while ending spec; cannot tell whether end reached the server.",
			);
		}
		expect(w.seen.filter(call => call.path.endsWith("/end"))).toHaveLength(4);

		for (const code of [401, 403, 404, 501]) {
			status = code;
			expectNotStillRunning(await w.run({ op: "end", id: "spec", result: "Spec done." }));
		}
	});

	test.each([
		["an unanswered item", "held", 400, "invalid_input", "item B1 has no answer"],
		["an end while checking", "checking", 409, "conflict", "The check for build is running; its result will arrive as a message."],
		["a person stopping the plan during the wait", "open", 409, "conflict", "plan stopped by a person: work is no longer needed"],
	] as const)("end shows the server refusal for %s without a running-check notice", async (_name, state, status, error, message) => {
		const w = setupServerTool({
			plan: makePlan([makeStep("build", "build", state)]),
			onEnd: () => json({ error, message }, status),
		});
		expect(await w.run({ op: "end", id: "build", result: "Done." })).toEqual({ isError: true, text: message });
	});

	test("research step never claims a check is running on abort, disconnect, or server 5xx", async () => {
		const plan = makePlan([makeStep("research", "research", "open")]);

		const endReached = Promise.withResolvers<void>();
		const abortTool = setupServerTool({
			plan,
			onEnd: (_stepId, req) => waitUntilAborted(req, () => endReached.resolve()),
		});
		const ac = new AbortController();
		const pending = abortTool.run({ op: "end", id: "research", result: "Notes." }, ac.signal);
		await endReached.promise;
		ac.abort();
		expectNotStillRunning(await pending);

		const dropTool = buildTool(
			createClient({
				baseUrl: "http://127.0.0.1:1",
				token: "tok",
				fetch: async input => {
					const url = new URL(String(input));
					if (url.pathname.endsWith(`/by-flight/${FLIGHT_ID}`)) return json(plan);
					throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
				},
			}),
		);
		expectNotStillRunning(await dropTool.run({ op: "end", id: "research", result: "Notes." }));

		const serverErrTool = setupServerTool({
			plan,
			onEnd: () => json({ error: "internal", message: "boom" }, 500),
		});
		expectNotStillRunning(await serverErrTool.run({ op: "end", id: "research", result: "Notes." }));
	});

	test("unsent aborts (pre-aborted signal and abort during plan lookup) never claim a check is running", async () => {
		const lookupReached = Promise.withResolvers<void>();
		const w = setupServerTool({
			plan: makePlan([makeStep("build", "build", "open")]),
			onLookup: req => waitUntilAborted(req, () => lookupReached.resolve()),
		});

		const alreadyAborted = new AbortController();
		alreadyAborted.abort();
		expectNotStillRunning(await w.run({ op: "end", id: "build", result: "Done." }, alreadyAborted.signal));
		expect(w.seen).toHaveLength(0);

		const ac = new AbortController();
		const pending = w.run({ op: "end", id: "build", result: "Done." }, ac.signal);
		await lookupReached.promise;
		ac.abort();

		expectNotStillRunning(await pending);
		expect(w.seen.filter(call => call.path.endsWith("/end"))).toHaveLength(0);
	});

	test("aborting after the plan lookup returns and before POST does not send end or claim still running", async () => {
		const plan = makePlan([makeStep("build", "build", "open")]);
		const ac = new AbortController();
		let urlCalls = 0;
		let endFetchCalls = 0;
		const raceClient = createClient({
			baseUrl: () => {
				urlCalls++;
				// Lookup has returned; caller aborts right before the POST fetch begins.
				if (urlCalls === 2) ac.abort();
				return "http://127.0.0.1:1";
			},
			token: "tok",
			fetch: async (input, init) => {
				const url = new URL(String(input));
				if (url.pathname.endsWith(`/by-flight/${FLIGHT_ID}`)) return json(plan);
				endFetchCalls++;
				if (init?.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
				return json({ error: "unexpected", message: "should not reach end" }, 500);
			},
		});
		const raceTool = buildTool(raceClient);
		const out = await raceTool.run({ op: "end", id: "build", result: "Done." }, ac.signal);
		expectNotStillRunning(out);
		expect(urlCalls).toBe(2);
		expect(endFetchCalls).toBe(0);
	});

	test("lookup 500 or network failure never claims a check is running", async () => {
		const w = setupServerTool({
			onLookup: () => json({ error: "internal", message: "db error" }, 500),
		});
		expectNotStillRunning(await w.run({ op: "end", id: "build", result: "Done." }));
	});

	test("pre-connect failures and retries do not mark end as sent, while a later connected attempt does", async () => {
		const plan = makePlan([makeStep("build", "build", "open")]);

		// 1. ECONNREFUSED enters retry sleep; aborting during retry sleep must not claim sent or still running.
		const acBackoff = new AbortController();
		const firstRefused = Promise.withResolvers<void>();
		const backoffClient = createClient({
			baseUrl: "http://127.0.0.1:1",
			token: "tok",
			fetch: async input => {
				const url = new URL(String(input));
				if (url.pathname.endsWith(`/by-flight/${FLIGHT_ID}`)) return json(plan);
				firstRefused.resolve();
				throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
			},
		});
		const backoffTool = buildTool(backoffClient);
		const backoffPending = backoffTool.run({ op: "end", id: "build", result: "Done." }, acBackoff.signal);
		await firstRefused.promise;
		await Promise.resolve();
		acBackoff.abort();
		expectNotStillRunning(await backoffPending);

		// Non-retryable pre-connect ENOTFOUND never claims still running.
		const dnsClient = createClient({
			baseUrl: "http://127.0.0.1:1",
			token: "tok",
			fetch: async input => {
				const url = new URL(String(input));
				if (url.pathname.endsWith(`/by-flight/${FLIGHT_ID}`)) return json(plan);
				throw Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" });
			},
		});
		const dnsTool = buildTool(dnsClient);
		await expect(dnsTool.store.planEndStep("sp", FLIGHT_ID, "build", "Done.")).rejects.toThrow("the airport server could not be reached");
		expectNotStillRunning(await dnsTool.run({ op: "end", id: "build", result: "Done." }));

		// 2. Missing server.url (ENOENT) aborted during retry sleep never marks sent.
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fp-end-wait-"));
		dirs.push(dir);
		const urlFile = path.join(dir, "server.url");
		const readUrl = readUrlFile(urlFile);
		const enoentSeen = Promise.withResolvers<void>();
		let lookupDone = false;
		const urlClient = createClient({
			baseUrl: () => {
				if (!lookupDone) return "http://127.0.0.1:1";
				enoentSeen.resolve();
				return readUrl();
			},
			token: "tok",
			fetch: async input => {
				const url = new URL(String(input));
				if (url.pathname.endsWith(`/by-flight/${FLIGHT_ID}`)) {
					lookupDone = true;
					return json(plan);
				}
				throw new Error("fetch should not run when URL file is missing");
			},
		});
		const acUrl = new AbortController();
		const urlTool = buildTool(urlClient);
		const urlPending = urlTool.run({ op: "end", id: "build", result: "Done." }, acUrl.signal);
		await enoentSeen.promise;
		await Promise.resolve();
		acUrl.abort();
		expectNotStillRunning(await urlPending);

		// 3. Attempt 1 fails with ECONNREFUSED (unsent); attempt 2 connects and then loses connection -> still running.
		let endAttempts = 0;
		const recoverClient = createClient({
			baseUrl: "http://127.0.0.1:1",
			token: "tok",
			fetch: async input => {
				const url = new URL(String(input));
				if (url.pathname.endsWith(`/by-flight/${FLIGHT_ID}`)) return json(plan);
				endAttempts++;
				if (endAttempts === 1) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
				throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
			},
		});
		const recoverTool = buildTool(recoverClient);
		let caught: unknown;
		try {
			await recoverTool.store.planEndStep("sp", FLIGHT_ID, "build", "Done.");
		} catch (error) {
			caught = error;
		}
		expect(endAttempts).toBe(2);
		expect(caught).toBeInstanceOf(PlanEndInterruptedError);
		expect((caught as PlanEndInterruptedError).kind).toBe("lost_connection");
		expect((caught as PlanEndInterruptedError).delivery).toBe("indeterminate");

		endAttempts = 0;
		expectUncertain(
			await recoverTool.run({ op: "end", id: "build", result: "Done." }),
			"Lost connection while ending build; cannot tell whether end reached the server.",
		);
		expect(endAttempts).toBe(2);
	});
});
