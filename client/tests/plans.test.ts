import { afterEach, describe, expect, test } from "bun:test";
import { createClient, PlanError } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("plans client", () => {
	test("create, get, getBySession (including encoded ids), and act work end to end against the real server", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const humanClient = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const tower = await humanClient.agents.createTower({ place_key: "/work/r-t1", place_path: "/work/r-t1" });
		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: "f1", terminal_key: "p1" });
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: tower.id, flight_id: null, terminal_key: `controller:${tower.id}` });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });
		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile });
		const sessionId = "sess/1:a";
		await pilotClient.agents.registerSession(tower.id, { key: `${tower.id}/f1@p1`, terminal: "p1" });
		await pilotClient.agents.updateSession(tower.id, `${tower.id}/f1@p1`, { terminal: "p1", omp_session_id: sessionId });
		expect(await pilotClient.plans.getBySession(sessionId)).toBeUndefined();
		const created = await pilotClient.plans.create({
			omp_session_id: sessionId,
			base: "main",
			objectives: ["Ship plans client"],
			tickets: [1],
			steps: [
				{ id: "build", kind: "build", goal: "Build it", criteria: ["tests pass"] },
				{ id: "review", kind: "review", goal: "Review it", criteria: [] },
			],
		});
		expect(created.state).toBe("active");
		expect(created.holds).toBe(0);

		const fetched = await ctrlClient.plans.get(created.id);
		expect(fetched.id).toBe(created.id);

		const bySession = await pilotClient.plans.getBySession(sessionId);
		expect(bySession?.id).toBe(created.id);

		const started = await pilotClient.plans.act(created.id, {
			by: "pilot",
			act: { op: "start", id: "build", base_commit: "abc123" },
		});
		expect(started.steps[0]!.state).toBe("open");
		expect(started.steps[0]!.base_commit_at_start).toBe("abc123");

		const asked = await pilotClient.plans.act(created.id, {
			by: "pilot",
			act: { op: "objective", objectives: ["Narrower scope"], reason: "descope" },
		});
		expect(asked.state).toBe("held");
		expect(asked.holds).toBe(1);

		const approved = await ctrlClient.plans.act(created.id, {
			by: "controller",
			act: { op: "answer", action: "approve", words: "ok", holds: 1 },
		});
		expect(approved.state).toBe("active");
		expect(approved.objectives).toEqual(["Narrower scope"]);

		const stopped = await humanClient.plans.act(created.id, {
			by: "person",
			act: { op: "stop", reason: "done" },
		});
		expect(stopped.state).toBe("ended");
	});

	test("role refusals, missing plans, and non-404 errors map to PlanError with exact status and code", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: "t1", flight_id: null, terminal_key: "controller:t1" });
		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile });

		await expect(
			ctrlClient.plans.create({
				omp_session_id: "sess-ctrl",
				base: "main",
				objectives: ["Nope"],
				steps: [
					{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] },
					{ id: "review", kind: "review", goal: "Review", criteria: [] },
				],
			}),
		).rejects.toMatchObject({ status: 403, code: "forbidden" });

		await expect(ctrlClient.plans.get(99999)).rejects.toThrow(PlanError);
		await expect(ctrlClient.plans.get(99999)).rejects.toMatchObject({ status: 404, code: "not_found" });

		const unmatchedRoute = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () => new Response("Not Found", { status: 404, statusText: "Not Found" }),
		});
		await expect(unmatchedRoute.plans.getBySession("sess-bad-url")).rejects.toThrow(PlanError);
		await expect(unmatchedRoute.plans.getBySession("sess-bad-url")).rejects.toMatchObject({ status: 404, code: "http_error" });
		await expect(unmatchedRoute.plans.getByFlight("flight-bad-url")).rejects.toThrow(PlanError);
		await expect(unmatchedRoute.plans.getByFlight("flight-bad-url")).rejects.toMatchObject({ status: 404, code: "http_error" });
	});

	test("flight-keyed plan routes (createFlight, getByFlight, startStep, endStep, getItem) hit the contract endpoints and map 404 not_found to undefined", async () => {
		const seen: { method: string; path: string; body?: unknown }[] = [];
		const samplePlan = {
			id: 7,
			omp_session_id: "sess-1",
			flight_id: "sparrow-82",
			state: "active",
			base: "main",
			filed: 1000,
			holds: 0,
			objectives: ["Ship checks"],
			tickets: [12],
			steps: [],
			log: [],
		};
		const sampleItem = {
			id: "S1",
			kind: "suggestion",
			title: "Extract helper",
			evidence: "src/a.ts:10",
			state: "open",
			history: [{ at: 1000, by: "checker", event: "raised", look: 1 }],
		};
		let missingMode: "not_found" | "http_error" = "not_found";
		const client = createClient({
			baseUrl: "http://127.0.0.1:7420",
			token: "tok",
			fetch: async (input, init) => {
				const url = new URL(String(input));
				const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
				seen.push({ method: init?.method ?? "GET", path: url.pathname, body });
				if (url.pathname === "/api/v1/plans/flight") {
					return new Response(JSON.stringify(samplePlan), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/by-flight/sparrow-82") {
					return new Response(JSON.stringify(samplePlan), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/by-flight/missing") {
					if (missingMode === "not_found") {
						return new Response(JSON.stringify({ error: "not_found", message: "no plan" }), { status: 404, headers: { "content-type": "application/json" } });
					}
					return new Response("Not Found", { status: 404, statusText: "Not Found" });
				}
				if (url.pathname === "/api/v1/plans/7/steps/build/start") {
					return new Response(JSON.stringify({ plan: samplePlan, prompt: "Build prompt." }), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/7/steps/build/end") {
					return new Response(
						JSON.stringify({ plan: samplePlan, outcome: "completed", blocking: [], suggestions: [] }),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				if (url.pathname === "/api/v1/plans/7/steps/build/items/S1") {
					return new Response(JSON.stringify(sampleItem), { status: 200, headers: { "content-type": "application/json" } });
				}
				return new Response("unexpected", { status: 500 });
			},
		});

		const created = await client.plans.createFlight({
			flight_id: "sparrow-82",
			base: "main",
			objectives: ["Ship checks"],
			tickets: [12],
			steps: [{ id: "build", kind: "build", goal: "Build it", criteria: ["passes"], estimate_lines: 120 }],
		});
		expect(created.flight_id).toBe("sparrow-82");
		expect(await client.plans.getByFlight("sparrow-82")).toMatchObject({ id: 7, flight_id: "sparrow-82" });
		expect(await client.plans.getByFlight("missing")).toBeUndefined();
		missingMode = "http_error";
		await expect(client.plans.getByFlight("missing")).rejects.toMatchObject({ status: 404, code: "http_error" });
		expect(await client.plans.startStep(7, "build", { spec: "local://s.md" })).toMatchObject({ prompt: "Build prompt." });
		expect(await client.plans.endStep(7, "build", { result: "Done." })).toMatchObject({ outcome: "completed" });
		expect(await client.plans.getItem(7, "build", "S1")).toMatchObject({ id: "S1", evidence: "src/a.ts:10" });
		expect(seen.map(call => `${call.method} ${call.path}`)).toEqual([
			"POST /api/v1/plans/flight",
			"GET /api/v1/plans/by-flight/sparrow-82",
			"GET /api/v1/plans/by-flight/missing",
			"GET /api/v1/plans/by-flight/missing",
			"POST /api/v1/plans/7/steps/build/start",
			"POST /api/v1/plans/7/steps/build/end",
			"GET /api/v1/plans/7/steps/build/items/S1",
		]);
	});
});
