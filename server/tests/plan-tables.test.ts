import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import type { components } from "../../client/schema.d.ts";
import { api, cleanupWiringTests, setupFlight, type EndRes, type ErrBody, type Plan, type TowerStatus } from "./plan-wiring-fixture.ts";

type PlanStep = components["schemas"]["PlanStep"];
type Ticket = components["schemas"]["Ticket"];

afterEach(cleanupWiringTests);

describe("normalized flight plan tables over HTTP", () => {
	test("filing against a missing ticket returns 404 without opening a plan, and a valid ticket persists", async () => {
		const ctx = await setupFlight(() => {});

		const missing = await api<ErrBody>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId,
			base: "main",
			objectives: ["Ship"],
			tickets: [99999],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		});
		expect(missing.status).toBe(404);
		expect(missing.body.message).toContain("ticket 99999");

		const firstTicket = await api<Ticket>(ctx.srv, ctx.ctrl, "POST", "/api/v1/tickets", {
			place_key: ctx.repo,
			place_label: "Repo",
			title: "First ticket",
			body: "Track work",
		});
		const secondTicket = await api<Ticket>(ctx.srv, ctx.ctrl, "POST", "/api/v1/tickets", {
			place_key: ctx.repo,
			place_label: "Repo",
			title: "Second ticket",
			body: "Track more work",
		});
		expect(firstTicket.status).toBe(201);
		expect(secondTicket.status).toBe(201);
		const t1 = firstTicket.body.id;
		const t2 = secondTicket.body.id;

		// Higher id filed first, plus a repeat: order is preserved and repeat dropped.
		const created = await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId,
			base: "main",
			objectives: ["Ship"],
			tickets: [t2, t1, t2],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		});
		expect(created.status).toBe(201);
		expect(created.body.tickets).toEqual([t2, t1]);

		const fetched = await api<Plan>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/${created.body.id}`);
		expect(fetched.status).toBe(200);
		expect(fetched.body.tickets).toEqual([t2, t1]);
	});

	test("filing a second open plan for the same flight returns 409", async () => {
		const ctx = await setupFlight(() => {});
		const body = {
			flight_id: ctx.flightId,
			base: "main",
			objectives: ["Ship"],
			tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		};

		const first = await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", body);
		expect(first.status).toBe(201);

		const second = await api<ErrBody>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", body);
		expect(second.status).toBe(409);
		expect(second.body.message).toContain(`flight plan ${first.body.id} is open`);
	});

	test("adding and moving steps keeps check items, evidence, answers, and full history intact across plan and step reads", async () => {
		let look = 0;
		const ctx = await setupFlight(({ resultFile, finish }) => {
			look += 1;
			if (look === 1) {
				fs.writeFileSync(
					resultFile,
					JSON.stringify({
						summary: "First look found two blockers and one suggestion",
						items: [
							{ kind: "blocking", title: "Missing check", evidence: "src/a.rs:10" },
							{ kind: "blocking", title: "Duplicate of B1", evidence: "src/a.rs:12" },
							{ kind: "suggestion", title: "Rename helper", evidence: "src/b.rs:5" },
						],
						estimates: { "build-a": 120 },
					}),
				);
			} else {
				fs.writeFileSync(
					resultFile,
					JSON.stringify({
						summary: "Second look resolved B1",
						statuses: [{ id: "B1", status: "resolved", evidence: "verified in src/a.rs:10" }],
						new_blocking: [],
					}),
				);
			}
			finish(0);
		});

		const created = await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId,
			base: "main",
			objectives: ["Split plan storage"],
			tickets: [],
			steps: [
				{ id: "design", kind: "design", goal: "Design tables", criteria: ["covers schema"] },
				{ id: "build-a", kind: "build", goal: "Build A", criteria: ["tests pass"] },
				{ id: "build-b", kind: "build", goal: "Build B", criteria: ["tests pass"] },
			],
		});
		expect(created.status).toBe(201);
		const planId = created.body.id;

		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/design/start`, {})).status).toBe(200);
		const end1 = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/design/end`, { result: "draft" });
		expect(end1.status).toBe(200);
		expect(end1.body.outcome).toBe("held_for_pilot");

		const answered = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/design/answers`, {
			answers: [
				{ item: "B1", disposition: "fixed", places: ["src/a.rs:10-15"], reason: "added guard" },
				{ item: "B2", disposition: "duplicate", duplicate_of: "B1" },
				{ item: "S1", disposition: "ignored", reason: "clear as written" },
			],
		});
		expect(answered.status).toBe(200);

		const end2 = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/design/end`, { result: "fixed" });
		expect(end2.status).toBe(200);
		expect(end2.body.outcome).toBe("completed");

		const beforeStep = await api<PlanStep>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/${planId}/steps/design`);
		expect(beforeStep.status).toBe(200);

		// Add a new step and move build-b ahead of build-a; design's items and history must survive intact.
		const added = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot",
			act: {
				op: "add",
				after: "design",
				step: { id: "spec", kind: "spec", goal: "Write spec", criteria: ["clear"] },
				reason: "add spec before builds",
			},
		});
		expect(added.status).toBe(200);
		expect(added.body.steps.map(s => s.id)).toEqual(["design", "spec", "build-a", "build-b"]);

		const moved = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot",
			act: { op: "move", id: "build-b", after: "spec", reason: "build-b goes first" },
		});
		expect(moved.status).toBe(200);
		expect(moved.body.steps.map(s => s.id)).toEqual(["design", "spec", "build-b", "build-a"]);

		const afterPlan = await api<Plan>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/${planId}`);
		const afterStep = await api<PlanStep>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/${planId}/steps/design`);
		expect(afterPlan.status).toBe(200);
		expect(afterStep.status).toBe(200);
		expect(afterStep.body).toEqual(beforeStep.body);
		expect(afterStep.body).toEqual(afterPlan.body.steps[0]!);

		const [b1, b2, s1] = afterStep.body.items ?? [];
		expect(b1).toMatchObject({ id: "B1", kind: "blocking", state: "resolved", evidence: "src/a.rs:10" });
		expect(b1?.history?.map(h => h.event)).toEqual(["raised", "fixed", "resolved"]);
		expect(b1?.history?.[1]).toMatchObject({ by: "pilot", places: ["src/a.rs:10-15"], text: "added guard", look: 1 });
		expect(b1?.history?.[2]).toMatchObject({ by: "checker", text: "verified in src/a.rs:10", look: 2 });

		expect(b2).toMatchObject({ id: "B2", kind: "blocking", state: "duplicate", duplicate_of: "B1" });
		expect(b2?.history?.map(h => h.event)).toEqual(["raised", "duplicate"]);
		expect(b2?.history?.[1]).toMatchObject({ by: "pilot", text: "B1", look: 1 });

		expect(s1).toMatchObject({ id: "S1", kind: "suggestion", state: "ignored", evidence: "src/b.rs:5" });
		expect(s1?.history?.map(h => h.event)).toEqual(["raised", "ignored"]);
		expect(s1?.history?.[1]).toMatchObject({ by: "pilot", text: "clear as written", look: 1 });

		const lookLogs = afterPlan.body.log.filter(e => e.step === "design" && (e.what === "failed" || e.what === "passed"));
		expect(lookLogs.map(e => ({ what: e.what, look: e.look }))).toEqual([
			{ what: "failed", look: 1 },
			{ what: "passed", look: 2 },
		]);
	});

	test("direct step read returns 404 for unknown plan or step", async () => {
		const ctx = await setupFlight(() => {});
		const created = await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId,
			base: "main",
			objectives: ["Ship"],
			tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		});
		expect(created.status).toBe(201);

		expect((await api(ctx.srv, ctx.pilot, "GET", "/api/v1/plans/99999/steps/build")).status).toBe(404);
		expect((await api(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/${created.body.id}/steps/nope`)).status).toBe(404);
	});

	test("dropping a planned step persists state dropped and the exact reason across plan and step reads", async () => {
		const ctx = await setupFlight(() => {});
		const created = await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId,
			base: "main",
			objectives: ["Ship"],
			tickets: [],
			steps: [
				{ id: "build-a", kind: "build", goal: "Build A", criteria: ["ok"] },
				{ id: "build-b", kind: "build", goal: "Build B", criteria: ["ok"] },
			],
		});
		expect(created.status).toBe(201);
		const planId = created.body.id;

		const dropped = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot",
			act: { op: "drop", id: "build-b", reason: "folded into build-a" },
		});
		expect(dropped.status).toBe(200);

		const fetchedPlan = await api<Plan>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/${planId}`);
		const fetchedStep = await api<PlanStep>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/${planId}/steps/build-b`);
		expect(fetchedPlan.status).toBe(200);
		expect(fetchedStep.status).toBe(200);
		expect(fetchedPlan.body.steps[1]).toMatchObject({ id: "build-b", state: "dropped", dropped: "folded into build-a" });
		expect(fetchedStep.body).toMatchObject({ id: "build-b", state: "dropped", dropped: "folded into build-a" });
	});

	test("tower status names the next non-done step by position after completing the first and reordering", async () => {
		const ctx = await setupFlight(() => {});
		const created = await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId,
			base: "main",
			objectives: ["Ship"],
			tickets: [],
			steps: [
				{ id: "research", kind: "research", goal: "Map code", criteria: [] },
				{ id: "build-a", kind: "build", goal: "Build A", criteria: ["ok"] },
				{ id: "build-b", kind: "build", goal: "Build B", criteria: ["ok"] },
			],
		});
		expect(created.status).toBe(201);
		const planId = created.body.id;

		const moved = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot",
			act: { op: "move", id: "build-b", after: "research", reason: "build-b goes first" },
		});
		expect(moved.status).toBe(200);

		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/research/start`, {})).status).toBe(200);
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/research/end`, { result: "mapped" })).status).toBe(200);

		const status = await api<TowerStatus>(ctx.srv, ctx.ctrl, "GET", `/api/v1/towers/${ctx.towerId}/status`);
		expect(status.status).toBe(200);
		const flight = status.body.flights.find(f => f.callsign === "owl-1");
		expect(flight?.plan?.active_step).toBe("build-b");
	});
});
