/**
 * The controller's `flight` tool.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { gitSandbox } from "../../../testing/world.ts";
import { ALPHA, BRAVO, CONTROLLER_ENV, type Outcome, boot, refused, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("flight", () => {
	const jsonResponse = (body: object, status = 200): Response =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

	const withMachineStub = async (
		suffix: string,
		fn: (ctx: {
			seen: { url: string; method?: string; body?: object; aborted?: boolean }[];
			reply: (res: () => Response) => void;
		}) => Promise<void>,
	): Promise<void> => {
		const realFetch = globalThis.fetch;
		const seen: { url: string; method?: string; body?: object; aborted?: boolean }[] = [];
		let next: () => Response = () => jsonResponse({ text: "ok" });
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith(suffix)) {
				seen.push({
					url,
					method: init?.method,
					...(typeof init?.body === "string" ? { body: JSON.parse(init.body) } : {}),
					aborted: init?.signal?.aborted,
				});
				return next();
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			await fn({ seen, reply: r => { next = r; } });
		} finally {
			globalThis.fetch = realFetch;
		}
	};

	test("new posts to the machine flights route with optional id, repo and effort, ignores caller abort, preserves scrubbed refusals, and hides 500 details", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const tool = controller.tools.find(found => found.name === "flight")!;
		const suffix = `/api/v1/machine/towers/${controller.space}/flights`;
		await withMachineStub(suffix, async ({ seen, reply }) => {
			reply(() => jsonResponse({ flight: {}, text: "started kestrel-42 · Ticket panel as t8" }, 201));
			const charter = "Everything about it:\n- \"quotes\", $HOME, `ticks`, ünïcode \\ and a trailing space ";
			const res = await tool.execute(
				"call",
				{ op: "new", title: "Ticket panel", charter, text: "ignored", ticket: 4, seconds: 9 },
				AbortSignal.abort(),
				undefined,
				controller.ctx(),
			);
			expect({ text: res.content[0].text, isError: res.isError }).toEqual({ text: "started kestrel-42 · Ticket panel as t8", isError: undefined });
			await controller.run("flight", { op: "new", flight: "", title: "T", charter: "c", repo: "" });
			await controller.run("flight", { op: "new", flight: "parser", title: "Parser", charter: "c", repo: BRAVO.main, effort: "hi" });
			await controller.run("flight", { op: "new", flight: " a ", title: " t ", charter: " c ", repo: "  ", effort: "lo" });
			const url = `${controller.server!.running.url}${suffix}`;
			expect(seen).toEqual([
				{ url, method: "POST", body: { title: "Ticket panel", charter }, aborted: false },
				{ url, method: "POST", body: { title: "T", charter: "c" }, aborted: false },
				{ url, method: "POST", body: { id: "parser", title: "Parser", charter: "c", repo: BRAVO.main, effort: "hi" }, aborted: false },
				{ url, method: "POST", body: { id: " a ", title: " t ", charter: " c ", repo: "  ", effort: "lo" }, aborted: false },
			]);

			reply(() => jsonResponse({ error: "bad_request", message: "title must be one line\u0007" }, 400));
			expect(await controller.run("flight", { op: "new", title: "t", charter: "c" })).toEqual(refused("title must be one line\uFFFD"));

			reply(() => jsonResponse({ error: "worktree_failed", message: "git fetch failed: offline" }, 502));
			expect(await controller.run("flight", { op: "new", title: "t", charter: "c" })).toEqual(refused("git fetch failed: offline"));

			reply(() => jsonResponse({ error: "launch_failed", message: "flight a did not start (may still run)" }, 502));
			expect(await controller.run("flight", { op: "new", title: "t", charter: "c" })).toEqual(refused("flight a did not start (may still run)"));

			reply(() => jsonResponse({ error: "internal_error", message: "SECRET-RAW-500" }, 500));
			expect(await controller.run("flight", { op: "new", title: "t", charter: "c" })).toEqual(refused("the airport server returned an error"));

		});
	});

	test("start posts to the machine start route without spawning the CLI, ignores caller abort, preserves scrubbed refusals and launch_failed, and hides 500 details", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const tool = controller.tools.find(found => found.name === "flight")!;
		const flightId = "fl_000000000000000a";
		const suffix = `/api/v1/machine/towers/${controller.space}/flights/${flightId}/start`;
		await withMachineStub(suffix, async ({ seen, reply }) => {
			reply(() => jsonResponse({ flight: {}, released_tickets: [], remade_copy: false, unclaimed_assigned_tickets: [], text: `started a (${flightId}) again as t9` }));
			const res = await tool.execute("call", { op: "start", flight: flightId, text: "ignored", ticket: 3 }, AbortSignal.abort(), undefined, controller.ctx());
			expect({ text: res.content[0].text, isError: res.isError }).toEqual({ text: `started a (${flightId}) again as t9`, isError: undefined });
			expect(seen).toEqual([{ url: `${controller.server!.running.url}${suffix}`, method: "POST", aborted: false }]);

			reply(() => jsonResponse({ error: "conflict", message: `flight a (${flightId}) is already running as t7\u0007` }, 409));
			expect(await controller.run("flight", { op: "start", flight: flightId })).toEqual(refused(`flight a (${flightId}) is already running as t7\uFFFD`));

			reply(() => jsonResponse({ error: "launch_failed", message: `flight a (${flightId}) did not start: boom` }, 502));
			expect(await controller.run("flight", { op: "start", flight: flightId })).toEqual(refused(`flight a (${flightId}) did not start: boom`));

			reply(() => jsonResponse({ error: "internal_error", message: "SECRET-RAW-500" }, 500));
			expect(await controller.run("flight", { op: "start", flight: flightId })).toEqual(refused("the airport server returned an error"));

		});
	});

	test("a call that is already stopped ends abortable operations", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const tool = controller.tools.find(found => found.name === "flight")!;
		for (const params of [{ op: "assign", flight: "fl_000000000000000a", ticket: 1 }, { op: "send", flight: "fl_000000000000000a", text: "x" }, { op: "sessions" }, { op: "status" }]) {
			const stopped = await tool.execute("call", params, AbortSignal.abort(), undefined, controller.ctx());
			expect(stopped.content[0].text).toMatch(/abort/i);
			if (params.op === "send" || params.op === "assign") expect(stopped.content[0].text).toContain("may have arrived");
			expect(stopped.isError).toBe(true);
		}
	}, 20_000);

	test("watch takes 0 or a whole number of 5 to 86400, stores it for the controller's workspace, starts no polling timer, and runs no program", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin.agents;
		const otherTower = (await admin.createTower({ place_key: BRAVO.main, folder: BRAVO.main, label: BRAVO.label })).id;
		await admin.updateControllerState(otherTower, { watch_seconds: 33 });
		await controller.fire("session_start");
		const live = (): number[] => controller.timers.filter(timer => !timer.cleared).map(timer => timer.ms);
		const watchOf = async (space: string): Promise<number> => (await admin.getControllerState(space)).watch_seconds;
		expect(live()).toEqual([]);

		expect(await controller.run("flight", { op: "watch", seconds: 7 })).toEqual({ text: "pushed notices are on" });
		expect(live()).toEqual([]);
		expect(await watchOf(controller.space)).toBe(7);
		for (const seconds of [4, 3, 1, -1, -5, 0.5, 4.99, 5.5, 7.5, 100.1, 86_401, 100_000]) {
			expect(await controller.run("flight", { op: "watch", seconds })).toEqual(refused("watch needs 0 or 5 to 86400 seconds"));
		}
		expect(live()).toEqual([]);
		expect(await watchOf(controller.space)).toBe(7);

		expect(await controller.run("flight", { op: "watch", seconds: 0 })).toEqual({ text: "pushed notices are off" });
		expect(live()).toEqual([]);
		expect(await watchOf(controller.space)).toBe(0);
		expect(await controller.run("flight", { op: "watch", seconds: 5 })).toEqual({ text: "pushed notices are on" });
		expect(live()).toEqual([]);
		expect(await controller.run("flight", { op: "watch", seconds: 86_400 })).toEqual({ text: "pushed notices are on" });
		expect(await watchOf(controller.space)).toBe(86_400);
		expect(await watchOf(otherTower)).toBe(33);
	});

	test("sessions queries the machine sessions route with optional flight and limit, returns its text, and refuses invalid limits without spawning the CLI", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const realFetch = globalThis.fetch;
		const seen: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes(`/api/v1/machine/towers/${controller.space}/sessions`)) {
				seen.push(new URL(url).search);
				if (url.includes("limit=0")) return realFetch(input, init);
				return new Response(JSON.stringify({ sessions: [], more: 0, text: "Earlier sessions of the alpha tower's folder\nf1 [listed]" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			const fl1 = "fl_00000000000000f1";
			const asked: [object, string][] = [
				[{ op: "sessions" }, ""],
				[{ op: "sessions", limit: 1 }, "?limit=1"],
				[{ op: "sessions", flight: fl1 }, `?flight_id=${fl1}`],
				[{ op: "sessions", flight: fl1, limit: 50, text: "ignored", ticket: 3 }, `?flight_id=${fl1}&limit=50`],
				[{ op: "sessions", flight: "", limit: 7 }, "?limit=7"],
				[{ op: "sessions", flight: "controller" }, "?flight_id=controller"],
			];
			for (const [params] of asked) expect(await controller.run("flight", params)).toEqual({ text: "Earlier sessions of the alpha tower's folder\nf1 [listed]" });
			expect(seen).toEqual(asked.map(([, search]) => search));
			expect(await controller.run("flight", { op: "sessions", limit: 0 })).toEqual(refused("sessions needs a limit of 1 to 50"));
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("assign posts to the machine assign route with ticket and optional text without spawning the CLI, preserving refusals", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const realFetch = globalThis.fetch;
		const seen: { url: string; method?: string; body?: string }[] = [];
		let next: () => Response = () => new Response(JSON.stringify({ recorded: true, sent_back: false, text: "assigned #7 to a" }), { status: 200, headers: { "content-type": "application/json" } });
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes(`/api/v1/machine/towers/${controller.space}/flights/`) && url.endsWith("/assign")) {
				seen.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
				return next();
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			const flA = "fl_000000000000000a";
			const flB = "fl_000000000000000b";
			const awkward = "  two words; $(not run) `x` 'q' \"d\"\nline two\t ";
			expect(await controller.run("flight", { op: "assign", flight: flA, ticket: 7, text: "x", title: "t" })).toEqual({ text: "assigned #7 to a" });
			expect(await controller.run("flight", { op: "assign", flight: flB, ticket: 0 })).toEqual({ text: "assigned #7 to a" });
			expect(await controller.run("flight", { op: "assign", flight: flB, ticket: 5, text: awkward })).toEqual({ text: "assigned #7 to a" });
			expect(await controller.run("flight", { op: "assign", flight: flA, ticket: 4, text: "" })).toEqual({ text: "assigned #7 to a" });
			expect(seen).toEqual([
				{ url: `${controller.server!.running.url}/api/v1/machine/towers/${controller.space}/flights/${flA}/assign`, method: "POST", body: JSON.stringify({ ticket: 7, text: "x" }) },
				{ url: `${controller.server!.running.url}/api/v1/machine/towers/${controller.space}/flights/${flB}/assign`, method: "POST", body: JSON.stringify({ ticket: 0 }) },
				{ url: `${controller.server!.running.url}/api/v1/machine/towers/${controller.space}/flights/${flB}/assign`, method: "POST", body: JSON.stringify({ ticket: 5, text: awkward }) },
				{ url: `${controller.server!.running.url}/api/v1/machine/towers/${controller.space}/flights/${flA}/assign`, method: "POST", body: JSON.stringify({ ticket: 4 }) },
			]);
			next = () => new Response(JSON.stringify({ error: "conflict", message: "ticket #7 is held by flight b" }), { status: 409, headers: { "content-type": "application/json" } });
			expect(await controller.run("flight", { op: "assign", flight: flA, ticket: 7 })).toEqual(refused("ticket #7 is held by flight b"));
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("send posts to the machine messages route through the HTTP client without spawning the CLI, preserving machine refusals and hiding 5xx details", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const realFetch = globalThis.fetch;
		const seen: { url: string; method?: string; body?: string }[] = [];
		let next: () => Response = () => new Response(JSON.stringify({ text: "sent to a" }), { status: 200, headers: { "content-type": "application/json" } });
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith(`/api/v1/machine/towers/${controller.space}/messages`)) {
				seen.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
				return next();
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			const flA = "fl_000000000000000a";
			const awkward = "  two words; $(not run) `x` 'q' \"d\"\nline two\t ";
			expect(await controller.run("flight", { op: "send", flight: flA, text: awkward, ticket: 3, title: "t" })).toEqual({ text: "sent to a" });
			expect(seen).toEqual([{ url: `${controller.server!.running.url}/api/v1/machine/towers/${controller.space}/messages`, method: "POST", body: JSON.stringify({ to: flA, text: awkward }) }]);

			next = () => new Response(JSON.stringify({ error: "conflict", message: "flight a's session has ended\u0007" }), { status: 409, headers: { "content-type": "application/json" } });
			expect(await controller.run("flight", { op: "send", flight: flA, text: "hi" })).toEqual(refused("flight a's session has ended\uFFFD"));

			next = () => new Response(null, { status: 404, statusText: "Not Found" });
			expect(await controller.run("flight", { op: "send", flight: flA, text: "hi" })).toEqual(refused("not found on the airport server"));

			next = () => new Response(JSON.stringify({ error: "internal_error", message: "SECRET-RAW-500" }), { status: 500, headers: { "content-type": "application/json" } });
			expect(await controller.run("flight", { op: "send", flight: flA, text: "hi" })).toEqual(refused("the airport server returned an error"));
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("status reads tower status and plans from the server, includes each flight's omp session file and queues, and runs no CLI", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin;
		const flightA = await admin.agents.createFlight(controller.space, {
			callsign: "a",
			title: "Parser",
			charter: "Ship parser",
			repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main },
			effort: "hi",
			terminal: "t7",
			launched: 1_000,
			copy: { kind: "full", path: "/tmp/wt-a", branch: "wt/a", base: "main" },
		});
		const tid = (await admin.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "T1", body: "b" })).id;
		await admin.tickets.postUpdate(tid, { state: "ready", text: "" });

		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const res = await realFetch(input, init);
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith(`/api/v1/towers/${controller.space}/status`) && res.ok) {
				const body = (await res.json()) as { flights: Record<string, unknown>[] };
				if (body.flights[0]) body.flights[0].session_file = "/tmp/sessions/omp-a.jsonl";
				return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
			}
			return res;
		}) as typeof fetch;
		try {
			const out = await controller.run("flight", { op: "status" });
			expect(out.isError).toBeUndefined();
			expect(out.text).toContain("Tower alpha: 1 flight, airport 0.2.0 (0123456)");
			expect(out.text).toContain(`- a (${flightA.id}) [unknown] Parser`);
			expect(out.text).toContain("  repo r, effort hi (slow role, else thinking high), terminal t7");
			expect(out.text).toContain("  session file /tmp/sessions/omp-a.jsonl");
			expect(out.text).toContain("  working copy /tmp/wt-a, branch wt/a");
			expect(out.text).toContain("Queue of alpha\nready: #1\nnew: none\ndone: none");
		} finally {
			globalThis.fetch = realFetch;
		}
	});
	test("status surfaces server errors from plan enrichment instead of swallowing them", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith(`/api/v1/towers/${controller.space}/status`)) {
				return new Response(
					JSON.stringify({
						tower_id: controller.space,
						label: "alpha",
						place_key: ALPHA.main,
						place_path: ALPHA.main,
						server_commit: "abc1234",
						controller_presence: "live",
						flights: [
							{
								id: "fl_0000000000000001",
								callsign: "a",
								title: "Parser",
								terminal: "t7",
								effort: null,
								launched: 1_000,
								repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main },
								copy: { kind: "full", path: "/tmp/wt-a", branch: "wt/a", base: "main" },
								presence: "live",
								run_id: null,
								worktree: null,
								omp_session_id: "omp-err",
								presence_changed_at: null,
								activity: "working",
								activity_changed_at: null,
								condition: null,
								plan: { id: 1, state: "active", active_step: "build", holds: 0 },
								holds: [],
								assigned: [],
							},
						],
						queue: { ready: [], fresh: [], done: [] },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				);
			}
			if (url.endsWith("/api/v1/plans/by-flight/fl_0000000000000001")) {
				return new Response(JSON.stringify({ error: "internal_error", message: "boom" }), { status: 500, headers: { "content-type": "application/json" } });
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			expect(await controller.run("flight", { op: "status" })).toEqual(refused("the airport server returned an error"));
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("close posts to the machine close route without spawning the CLI, ignores caller abort, preserves scrubbed refusals and herdr_error, and hides 500 details", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const tool = controller.tools.find(found => found.name === "flight")!;
		const realFetch = globalThis.fetch;
		const seen: { url: string; method?: string; aborted?: boolean }[] = [];
		const flA = "fl_000000000000000a";
		let next: () => Response = () =>
			new Response(
				JSON.stringify({
					flight_id: flA,
					released_tickets: [],
					unclaimed_assigned_tickets: [],
					text: `closed a (${flA})\nIts working copy was removed.`,
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith(`/api/v1/machine/towers/${controller.space}/flights/${flA}/close`)) {
				seen.push({ url, method: init?.method, aborted: init?.signal?.aborted });
				return next();
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			// Even an already-aborted caller signal must not abort `close`.
			const res = await tool.execute("call", { op: "close", flight: flA, text: "ignored", ticket: 3 }, AbortSignal.abort(), undefined, controller.ctx());
			expect({ text: res.content[0].text, isError: res.isError }).toEqual({ text: `closed a (${flA})\nIts working copy was removed.`, isError: undefined });
			expect(seen).toEqual([{ url: `${controller.server!.running.url}/api/v1/machine/towers/${controller.space}/flights/${flA}/close`, method: "POST", aborted: false }]);

			next = () => new Response(JSON.stringify({ error: "not_found", message: `no flight ${flA}\u0007` }), { status: 404, headers: { "content-type": "application/json" } });
			expect(await controller.run("flight", { op: "close", flight: flA })).toEqual(refused(`no flight ${flA}\uFFFD`));

			next = () =>
				new Response(
					JSON.stringify({ error: "herdr_error", message: `flight a (${flA}): terminal t7 could not be ended (boom): end it, then close again` }),
					{ status: 502, headers: { "content-type": "application/json" } },
				);
			expect(await controller.run("flight", { op: "close", flight: flA })).toEqual(
				refused(`flight a (${flA}): terminal t7 could not be ended (boom): end it, then close again`),
			);

			next = () => new Response(JSON.stringify({ error: "internal_error", message: "SECRET-RAW-500" }), { status: 500, headers: { "content-type": "application/json" } });
			expect(await controller.run("flight", { op: "close", flight: flA })).toEqual(refused("the airport server returned an error"));
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});
