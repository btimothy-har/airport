import { afterEach, describe, expect, test } from "bun:test";
import { createClient, PlanError } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("plans client", () => {
	test("createFlight, getByFlight, startStep, act, and role/error refusals work end to end against the real server", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const humanClient = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const tower = await humanClient.agents.createTower({ place_key: "/work/r-t1", folder: "/work/r-t1" });
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: tower.id, flight_id: null });
		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile });
		const flight = await ctrlClient.agents.upsertFlight(tower.id, "f1", {
			callsign: "f1", title: "f1", charter: "work",
			repo: { key: "/work/r-t1", label: "repo", main: "/work/r-t1", folder: null },
			effort: "med", terminal: "p1", launched: Date.now(),
			copy: { kind: "full", path: "/work/r-t1", branch: "wt/f1", base: "main" },
		});
		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: flight.id });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });
		expect(await pilotClient.plans.getByFlight(flight.id)).toBeUndefined();
		const ticket = await ctrlClient.tickets.create({
			place_key: "/work/r-t1",
			place_label: "repo",
			title: "Ship plans client",
			body: "Track plans client work",
		});
		const created = await pilotClient.plans.createFlight({
			flight_id: flight.id,
			base: "main",
			objectives: ["Ship plans client"],
			tickets: [ticket.id],
			steps: [{ id: "build", kind: "build", goal: "Build it", criteria: ["tests pass"] }],
		});
		expect(created.flight_id).toBe(flight.id);
		expect(created.callsign).toBe("f1");
		expect(created.state).toBe("active");
		expect(created.holds).toBe(0);

		const fetched = await ctrlClient.plans.getByFlight(flight.id);
		expect(fetched?.id).toBe(created.id);

		const started = await pilotClient.plans.startStep(created.id, "build", {});
		expect(started.plan.steps[0]!.state).toBe("open");

		const asked = await pilotClient.plans.act(created.id, {
			by: "pilot",
			act: { op: "objective", objectives: ["Narrower scope"], reason: "descope" },
		});
		expect(asked.state).toBe("held");
		expect(asked.holds).toBe(1);

		const approved = await humanClient.plans.act(created.id, {
			by: "person",
			act: { op: "answer", action: "approve", words: "ok", holds: 1 },
		});
		expect(approved.state).toBe("active");
		expect(approved.objectives).toEqual(["Narrower scope"]);

		const stopped = await humanClient.plans.act(created.id, {
			by: "person",
			act: { op: "stop", reason: "done" },
		});
		expect(stopped.state).toBe("ended");

		await expect(
			ctrlClient.plans.createFlight({
				flight_id: flight.id, base: "main", objectives: ["Nope"], tickets: [],
				steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
			}),
		).rejects.toMatchObject({ status: 403, code: "forbidden" });

		const unmatchedRoute = createClient({
			baseUrl: "http://127.0.0.1:1",
			fetch: async () => new Response("Not Found", { status: 404, statusText: "Not Found" }),
		});
		await expect(unmatchedRoute.plans.getByFlight("flight-bad-url")).rejects.toThrow(PlanError);
		await expect(unmatchedRoute.plans.getByFlight("flight-bad-url")).rejects.toMatchObject({ status: 404, code: "http_error" });
	});

	test("flight-keyed plan routes (createFlight, getByFlight, getById, getStep, startStep, answerItems, endStep) hit the contract endpoints and map 404 not_found to undefined", async () => {
		const seen: { method: string; path: string; body?: unknown }[] = [];
		const sampleStep = {
			id: "build",
			kind: "build",
			state: "open",
			goal: "Build it",
			criteria: ["passes"],
			items: [
				{
					id: "S1",
					kind: "suggestion",
					title: "Extract helper",
					evidence: "src/a.ts:10",
					state: "open",
					history: [{ at: 1000, by: "checker", event: "raised", look: 1 }],
				},
			],
		};
		const samplePlan = {
			id: 7,
			flight_id: "fl_00000000000000a1",
			callsign: "flight-a",
			state: "active",
			base: "main",
			filed: 1000,
			holds: 0,
			objectives: ["Ship checks"],
			tickets: [12],
			steps: [sampleStep],
			log: [],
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
				if (url.pathname === "/api/v1/plans/by-flight/fl_00000000000000a1" || url.pathname === "/api/v1/plans/7") {
					return new Response(JSON.stringify(samplePlan), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/by-flight/missing" || url.pathname === "/api/v1/plans/999") {
					if (missingMode === "not_found") {
						return new Response(JSON.stringify({ error: "not_found", message: "no plan" }), { status: 404, headers: { "content-type": "application/json" } });
					}
					return new Response("Not Found", { status: 404, statusText: "Not Found" });
				}
				if (url.pathname === "/api/v1/plans/7/steps/build") {
					return new Response(JSON.stringify(sampleStep), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/7/steps/build/start") {
					return new Response(JSON.stringify({ plan: samplePlan, prompt: "Build prompt." }), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/7/steps/build/answers") {
					return new Response(JSON.stringify(samplePlan), { status: 200, headers: { "content-type": "application/json" } });
				}
				if (url.pathname === "/api/v1/plans/7/steps/build/end") {
					return new Response(
						JSON.stringify({ plan: samplePlan, outcome: "completed", blocking: [], suggestions: [] }),
						{ status: 200, headers: { "content-type": "application/json" } },
					);
				}
				return new Response("unexpected", { status: 500 });
			},
		});

		const created = await client.plans.createFlight({
			flight_id: "fl_00000000000000a1",
			base: "main",
			objectives: ["Ship checks"],
			tickets: [12],
			steps: [{ id: "build", kind: "build", goal: "Build it", criteria: ["passes"], estimate_lines: 120 }],
		});
		expect(created.flight_id).toBe("fl_00000000000000a1");
		expect(created.callsign).toBe("flight-a");
		expect(await client.plans.getByFlight("fl_00000000000000a1")).toMatchObject({ id: 7, flight_id: "fl_00000000000000a1", callsign: "flight-a" });
		expect(await client.plans.getByFlight("missing")).toBeUndefined();
		expect(await client.plans.getById(7)).toMatchObject({ id: 7, flight_id: "fl_00000000000000a1", callsign: "flight-a" });
		expect(await client.plans.getById(999)).toBeUndefined();
		missingMode = "http_error";
		await expect(client.plans.getByFlight("missing")).rejects.toMatchObject({ status: 404, code: "http_error" });
		await expect(client.plans.getById(999)).rejects.toMatchObject({ status: 404, code: "http_error" });
		expect(await client.plans.getStep(7, "build")).toMatchObject({ id: "build", items: [{ id: "S1", evidence: "src/a.ts:10" }] });
		expect(await client.plans.startStep(7, "build", { spec: "local://s.md" })).toMatchObject({ prompt: "Build prompt." });
		expect(
			await client.plans.answerItems(7, "build", {
				answers: [{ item: "B1", disposition: "fixed", places: ["src/a.ts:10"] }],
			}),
		).toMatchObject({ id: 7, flight_id: "fl_00000000000000a1" });
		expect(await client.plans.endStep(7, "build", { result: "Done." })).toMatchObject({ outcome: "completed" });
		expect(seen.map(call => `${call.method} ${call.path}`)).toEqual([
			"POST /api/v1/plans/flight",
			"GET /api/v1/plans/by-flight/fl_00000000000000a1",
			"GET /api/v1/plans/by-flight/missing",
			"GET /api/v1/plans/7",
			"GET /api/v1/plans/999",
			"GET /api/v1/plans/by-flight/missing",
			"GET /api/v1/plans/999",
			"GET /api/v1/plans/7/steps/build",
			"POST /api/v1/plans/7/steps/build/start",
			"POST /api/v1/plans/7/steps/build/answers",
			"POST /api/v1/plans/7/steps/build/end",
		]);
		expect(seen.find(call => call.path === "/api/v1/plans/7/steps/build/answers")?.body).toEqual({
			answers: [{ item: "B1", disposition: "fixed", places: ["src/a.ts:10"] }],
		});
	});
});
