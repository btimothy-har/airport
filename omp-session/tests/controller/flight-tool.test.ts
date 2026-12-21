/**
 * The controller's `flight` tool.
 */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { gitSandbox } from "../../../testing/world.ts";
import { ALPHA, SPACE, BRAVO, CONTROLLER_ENV, type Outcome, boot, refused, closeRigs } from "../../../testing/extension-rig.ts";

gitSandbox();
afterEach(closeRigs);
afterAll(closeRigs);

describe("flight", () => {
	test("each flight operation runs the airport program once with its arguments, the text as one argument, and answers what it printed, with neither OMPCODE nor an input but a new flight's", async () => {
		const controller = await boot(CONTROLLER_ENV);
		// Inner blank lines and spaces stay; only the ends are trimmed.
		controller.program({ out: "flight a\n\n  queue r  \nlast\n" });
		const awkward = "  two words; $(not run) `x` 'q' \"d\"\nline two\t ";
		// A field an operation does not use rides nowhere.
		const asked: [object, string[]][] = [
			[{ op: "new", flight: "a", title: "t", charter: "c", text: "x", ticket: 3 }, ["new"]],
			[{ op: "start", flight: "a", ticket: 3, text: "x", title: "t" }, ["start", "a"]],

		];
		for (const [params] of asked) expect(await controller.run("flight", params)).toEqual({ text: "flight a\n\n  queue r  \nlast" });
		const calls = controller.calls();
		expect(calls.map(call => call.args)).toEqual(asked.map(([, args]) => args));
		expect(calls.map(call => call.stdin !== "")).toEqual([true, ...asked.slice(1).map(() => false)]);
		for (const call of calls) expect(call.env).toMatchObject({ OMPCODE: "unset", AIRPORT_HOME: controller.home, AIRPORT_ROLE: "controller" });
	});

	test("a new flight's id, title, charter and repo go to the program as JSON on its input, with repo left out when it is not given or empty", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const charter = "Everything about it:\n- \"quotes\", $HOME, `ticks`, ünïcode \\ and a trailing space ";
		const base = { id: "parser", title: "Parser flight", charter };
		for (const repo of [undefined, "", "~/some/where", BRAVO.main]) await controller.run("flight", { op: "new", flight: base.id, title: base.title, charter, ...(repo !== undefined && { repo }), text: "not sent", ticket: 4, seconds: 9 });
		const calls = controller.calls();
		expect(calls.map(call => call.args)).toEqual(Array(4).fill(["new"]));
		const inputs = calls.map(call => JSON.parse(call.stdin));
		expect(inputs).toEqual([base, base, { ...base, repo: "~/some/where" }, { ...base, repo: BRAVO.main }]);
		expect(inputs.map(input => Object.keys(input).sort())).toEqual([["charter", "id", "title"], ["charter", "id", "title"], ["charter", "id", "repo", "title"], ["charter", "id", "repo", "title"]]);
		for (const call of calls) expect(call.env.OMPCODE).toBe("unset");
		// Values go as given, spaces included: a repo of spaces is given, not empty.
		await controller.run("flight", { op: "new", flight: " a ", title: " t ", charter: " c ", repo: " ~/x " });
		await controller.run("flight", { op: "new", flight: "a", title: "t", charter: "c", repo: "  " });
		expect(controller.calls().slice(4).map(call => JSON.parse(call.stdin))).toEqual([{ id: " a ", title: " t ", charter: " c ", repo: " ~/x " }, { id: "a", title: "t", charter: "c", repo: "  " }]);
	});

	test("a new flight's effort goes to the program in the JSON as given, and is left out when it is not given", async () => {
		const controller = await boot(CONTROLLER_ENV);
		for (const effort of ["lo", "med", "hi", undefined]) await controller.run("flight", { op: "new", flight: "a", title: "t", charter: "c", ...(effort && { effort }) });
		expect(controller.calls().map(call => JSON.parse(call.stdin))).toEqual([
			{ id: "a", title: "t", charter: "c", effort: "lo" },
			{ id: "a", title: "t", charter: "c", effort: "med" },
			{ id: "a", title: "t", charter: "c", effort: "hi" },
			{ id: "a", title: "t", charter: "c" },
		]);
	});

	test("a new flight without a flight name goes to the program as JSON with no id, so the program gives it a callsign", async () => {
		const controller = await boot(CONTROLLER_ENV);
		for (const flight of [undefined, ""]) await controller.run("flight", { op: "new", title: "Ticket panel", charter: "c", ...(flight !== undefined && { flight }) });
		expect(controller.calls().map(call => call.args)).toEqual([["new"], ["new"]]);
		expect(controller.calls().map(call => JSON.parse(call.stdin))).toEqual([{ title: "Ticket panel", charter: "c" }, { title: "Ticket panel", charter: "c" }]);
	});

	test("the flight tool answers with what the program printed, output then error, each trimmed, and refuses when it exits with a code other than 0", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const cases: [{ out?: string; err?: string; exit?: number }, Outcome][] = [
			[{ out: "hello\n  world\n" }, { text: "hello\n  world" }],
			[{ out: "  \n flight a \n\n" }, { text: "flight a" }],
			[{ err: "  note  \n" }, { text: "note" }],
			[{ out: "a\n", err: "b\n" }, { text: "a\nb" }],
			[{ out: " \n", err: "b" }, { text: "b" }],
			[{ out: "a", err: " \n" }, { text: "a" }],
			[{}, { text: "the airport program ended with 0" }],
			[{ out: "\n\n", err: "\n" }, { text: "the airport program ended with 0" }],
			[{ out: "a", err: "b", exit: 1 }, refused("a\nb")],
			[{ exit: 3 }, refused("the airport program ended with 3")],
			[{ err: "flight a is not ready", exit: 1 }, refused("flight a is not ready")],
			[{ out: "partial", exit: 2 }, refused("partial")],
			[{ out: "flight a\n\n  queue r  \nlast\n" }, { text: "flight a\n\n  queue r  \nlast" }],
			[{ out: "x\n", err: "a\n\n  b  \n" }, { text: "x\na\n\n  b" }],
			[{ err: "a\n\n  b  \n" }, { text: "a\n\n  b" }],
		];
		for (const [reply, outcome] of cases) {
			controller.program(reply);
			expect(await controller.run("flight", { op: "start", flight: "a" })).toEqual(outcome);
		}
		expect(controller.calls()).toHaveLength(cases.length);
	});

	test("a call that is already stopped still lets `new` and `start` run to their end and answers what the program printed, and the other operations are ended", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const tool = controller.tools.find(found => found.name === "flight")!;
		const slept = path.join(controller.dir, "slept");
		// The program sleeps a second and then leaves `slept`, which a killed one never does.
		controller.program({ out: "launched a", sleep: 1 });
		for (const params of [{ op: "new", flight: "a", title: "t", charter: "c" }, { op: "start", flight: "a" }]) {
			fs.rmSync(slept, { force: true });
			const result = await tool.execute("call", params, AbortSignal.abort(), undefined, controller.ctx());
			expect({ text: result.content[0].text, isError: result.isError }).toEqual({ text: "launched a", isError: undefined });
			expect(fs.existsSync(slept)).toBe(true);
		}
		for (const params of [{ op: "assign", flight: "a", ticket: 1 }, { op: "send", flight: "a", text: "x" }, { op: "sessions" }, { op: "status" }]) {
			const stopped = await tool.execute("call", params, AbortSignal.abort(), undefined, controller.ctx());
			expect(stopped.content[0].text).toMatch(/abort/i);
			if (params.op === "send" || params.op === "assign") expect(stopped.content[0].text).toContain("may have arrived");
			expect(stopped.isError).toBe(true);
		}
	}, 20_000);

	test("a program that cannot be started is a refusal with a text, whichever operation runs it", async () => {
		const controller = await boot(CONTROLLER_ENV);
		fs.rmSync(path.join(controller.dir, "airport"));
		for (const params of [{ op: "new", flight: "a", title: "t", charter: "c" }, { op: "start", flight: "a" }]) {
			const outcome = await controller.run("flight", params);
			expect(outcome.isError).toBe(true);
			expect(outcome.text).not.toBe("");
		}
	});

	test("watch takes 0 or a whole number of 5 to 86400, stores it for the controller's workspace, starts no polling timer, and runs no program", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin.agents;
		await admin.createTower({ id: "sp2", place_key: BRAVO.main, place_path: BRAVO.main, repo_label: BRAVO.label });
		await admin.updateControllerState("sp2", { watch_seconds: 33 });
		await controller.fire("session_start");
		const live = (): number[] => controller.timers.filter(timer => !timer.cleared).map(timer => timer.ms);
		const watchOf = async (space: string): Promise<number> => (await admin.getControllerState(space)).watch_seconds;
		expect(live()).toEqual([]);

		expect(await controller.run("flight", { op: "watch", seconds: 7 })).toEqual({ text: "pushed notices are on" });
		expect(live()).toEqual([]);
		expect(await watchOf(SPACE)).toBe(7);
		for (const seconds of [4, 3, 1, -1, -5, 0.5, 4.99, 5.5, 7.5, 100.1, 86_401, 100_000]) {
			expect(await controller.run("flight", { op: "watch", seconds })).toEqual(refused("watch needs 0 or 5 to 86400 seconds"));
		}
		expect(live()).toEqual([]);
		expect(await watchOf(SPACE)).toBe(7);

		expect(await controller.run("flight", { op: "watch", seconds: 0 })).toEqual({ text: "pushed notices are off" });
		expect(live()).toEqual([]);
		expect(await watchOf(SPACE)).toBe(0);
		expect(await controller.run("flight", { op: "watch", seconds: 5 })).toEqual({ text: "pushed notices are on" });
		expect(live()).toEqual([]);
		expect(await controller.run("flight", { op: "watch", seconds: 86_400 })).toEqual({ text: "pushed notices are on" });
		expect(await watchOf(SPACE)).toBe(86_400);
		expect(await watchOf("sp2")).toBe(33);
		expect(controller.calls()).toEqual([]);
	});

	test("sessions queries the machine sessions route with optional flight and limit, returns its text, and refuses invalid limits without spawning the CLI", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const realFetch = globalThis.fetch;
		const seen: string[] = [];
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.includes(`/api/v1/machine/towers/${SPACE}/sessions`)) {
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
			const asked: [object, string][] = [
				[{ op: "sessions" }, ""],
				[{ op: "sessions", limit: 1 }, "?limit=1"],
				[{ op: "sessions", flight: "f1" }, "?flight=f1"],
				[{ op: "sessions", flight: "f1", limit: 50, text: "ignored", ticket: 3 }, "?flight=f1&limit=50"],
				[{ op: "sessions", flight: "", limit: 7 }, "?limit=7"],
				[{ op: "sessions", flight: "controller" }, "?flight=controller"],
			];
			for (const [params] of asked) expect(await controller.run("flight", params)).toEqual({ text: "Earlier sessions of the alpha tower's folder\nf1 [listed]" });
			expect(seen).toEqual(asked.map(([, search]) => search));
			expect(await controller.run("flight", { op: "sessions", limit: 0 })).toEqual(refused("sessions needs a limit of 1 to 50"));
			expect(controller.calls()).toEqual([]);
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
			if (url.includes(`/api/v1/machine/towers/${SPACE}/flights/`) && url.endsWith("/assign")) {
				seen.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
				return next();
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			const awkward = "  two words; $(not run) `x` 'q' \"d\"\nline two\t ";
			expect(await controller.run("flight", { op: "assign", flight: "a", ticket: 7, text: "x", title: "t" })).toEqual({ text: "assigned #7 to a" });
			expect(await controller.run("flight", { op: "assign", flight: "b-2", ticket: 0 })).toEqual({ text: "assigned #7 to a" });
			expect(await controller.run("flight", { op: "assign", flight: "b-2", ticket: 5, text: awkward })).toEqual({ text: "assigned #7 to a" });
			expect(await controller.run("flight", { op: "assign", flight: "a", ticket: 4, text: "" })).toEqual({ text: "assigned #7 to a" });
			expect(seen).toEqual([
				{ url: `${controller.server!.running.url}/api/v1/machine/towers/${SPACE}/flights/a/assign`, method: "POST", body: JSON.stringify({ ticket: 7, text: "x" }) },
				{ url: `${controller.server!.running.url}/api/v1/machine/towers/${SPACE}/flights/b-2/assign`, method: "POST", body: JSON.stringify({ ticket: 0 }) },
				{ url: `${controller.server!.running.url}/api/v1/machine/towers/${SPACE}/flights/b-2/assign`, method: "POST", body: JSON.stringify({ ticket: 5, text: awkward }) },
				{ url: `${controller.server!.running.url}/api/v1/machine/towers/${SPACE}/flights/a/assign`, method: "POST", body: JSON.stringify({ ticket: 4 }) },
			]);
			next = () => new Response(JSON.stringify({ error: "conflict", message: "ticket #7 is held by flight b" }), { status: 409, headers: { "content-type": "application/json" } });
			expect(await controller.run("flight", { op: "assign", flight: "a", ticket: 7 })).toEqual(refused("ticket #7 is held by flight b"));
			expect(controller.calls()).toEqual([]);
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
			if (url.endsWith(`/api/v1/machine/towers/${SPACE}/messages`)) {
				seen.push({ url, method: init?.method, body: typeof init?.body === "string" ? init.body : undefined });
				return next();
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			const awkward = "  two words; $(not run) `x` 'q' \"d\"\nline two\t ";
			expect(await controller.run("flight", { op: "send", flight: "a", text: awkward, ticket: 3, title: "t" })).toEqual({ text: "sent to a" });
			expect(seen).toEqual([{ url: `${controller.server!.running.url}/api/v1/machine/towers/${SPACE}/messages`, method: "POST", body: JSON.stringify({ to: "a", text: awkward }) }]);

			next = () => new Response(JSON.stringify({ error: "conflict", message: "flight a's session has ended\u0007" }), { status: 409, headers: { "content-type": "application/json" } });
			expect(await controller.run("flight", { op: "send", flight: "a", text: "hi" })).toEqual(refused("flight a's session has ended\uFFFD"));

			next = () => new Response(null, { status: 404, statusText: "Not Found" });
			expect(await controller.run("flight", { op: "send", flight: "a", text: "hi" })).toEqual(refused("not found on the airport server"));

			next = () => new Response(JSON.stringify({ error: "internal_error", message: "SECRET-RAW-500" }), { status: 500, headers: { "content-type": "application/json" } });
			expect(await controller.run("flight", { op: "send", flight: "a", text: "hi" })).toEqual(refused("the airport server returned an error"));

			expect(controller.calls()).toEqual([]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});

	test("status reads tower status and plans from the server, includes each flight's omp session file and queues, and runs no CLI", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const admin = controller.server!.admin;
		await admin.agents.upsertFlight(SPACE, "a", {
			id: "a",
			title: "Parser",
			charter: "Ship parser",
			repo: { key: ALPHA.key, label: ALPHA.label, main: ALPHA.main },
			effort: "hi",
			terminal: "t7",
			launched: 1_000,
			copy: { path: "/tmp/wt-a", branch: "wt/a", base: "main" },
		});
		const tid = (await admin.tickets.create({ place_key: ALPHA.main, place_label: ALPHA.label, title: "T1", body: "b" })).id;
		await admin.tickets.postUpdate(tid, { state: "ready", text: "" });

		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const res = await realFetch(input, init);
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith(`/api/v1/towers/${SPACE}/status`) && res.ok) {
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
			expect(out.text).toContain("- a [unknown] Parser");
			expect(out.text).toContain("  repo r, effort hi (slow role, else thinking high), terminal t7");
			expect(out.text).toContain("  session file /tmp/sessions/omp-a.jsonl");
			expect(out.text).toContain("  working copy /tmp/wt-a, branch wt/a");
			expect(out.text).toContain("Queue of alpha\nready: #1\nnew: none\ndone: none");
			expect(controller.calls()).toEqual([]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});
	test("status surfaces server errors from plan enrichment instead of swallowing them", async () => {
		const controller = await boot(CONTROLLER_ENV);
		const realFetch = globalThis.fetch;
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith(`/api/v1/towers/${SPACE}/status`)) {
				return new Response(
					JSON.stringify({
						tower_id: SPACE,
						label: "alpha",
						place_key: ALPHA.main,
						place_path: ALPHA.main,
						server_commit: "abc1234",
						controller_presence: "live",
						flights: [
							{
								id: "a",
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
			if (url.endsWith("/api/v1/plans/by-session/omp-err")) {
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
		let next: () => Response = () =>
			new Response(
				JSON.stringify({
					flight_id: "a",
					released_tickets: [],
					unclaimed_assigned_tickets: [],
					text: "closed a\nIts working copy was removed.",
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
			const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
			if (url.endsWith(`/api/v1/machine/towers/${SPACE}/flights/a/close`)) {
				seen.push({ url, method: init?.method, aborted: init?.signal?.aborted });
				return next();
			}
			return realFetch(input, init);
		}) as typeof fetch;
		try {
			// Even an already-aborted caller signal must not abort `close`.
			const res = await tool.execute("call", { op: "close", flight: "a", text: "ignored", ticket: 3 }, AbortSignal.abort(), undefined, controller.ctx());
			expect({ text: res.content[0].text, isError: res.isError }).toEqual({ text: "closed a\nIts working copy was removed.", isError: undefined });
			expect(seen).toEqual([{ url: `${controller.server!.running.url}/api/v1/machine/towers/${SPACE}/flights/a/close`, method: "POST", aborted: false }]);

			next = () => new Response(JSON.stringify({ error: "not_found", message: "no flight a\u0007" }), { status: 404, headers: { "content-type": "application/json" } });
			expect(await controller.run("flight", { op: "close", flight: "a" })).toEqual(refused("no flight a\uFFFD"));

			next = () =>
				new Response(
					JSON.stringify({ error: "herdr_error", message: "flight a: terminal t7 could not be ended (boom): end it, then close again" }),
					{ status: 502, headers: { "content-type": "application/json" } },
				);
			expect(await controller.run("flight", { op: "close", flight: "a" })).toEqual(
				refused("flight a: terminal t7 could not be ended (boom): end it, then close again"),
			);

			next = () => new Response(JSON.stringify({ error: "internal_error", message: "SECRET-RAW-500" }), { status: 500, headers: { "content-type": "application/json" } });
			expect(await controller.run("flight", { op: "close", flight: "a" })).toEqual(refused("the airport server returned an error"));

			expect(controller.calls()).toEqual([]);
		} finally {
			globalThis.fetch = realFetch;
		}
	});
});
