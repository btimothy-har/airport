import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { mintTokenFile, startServer } from "../../testing/server.ts";
import { runGit } from "./machine-start-flight-fixture.ts";
import {
	api,
	cleanupWiringTests,
	type Deliveries,
	type EndRes,
	mutatePlanDoc,
	type Plan,
	setupFlight,
	waitPendingDelivery,
} from "./plan-wiring-fixture.ts";

type StartFlightResponse = components["schemas"]["StartFlightResponse"];

afterEach(cleanupWiringTests);

const onePlan = (flight_id: string) => ({
	flight_id, base: "main", objectives: ["Ship"], tickets: [],
	steps: [{ id: "a", kind: "build", goal: "Build", criteria: ["ok"] }],
});

async function nextDeliveryCreated(events: Response, recipientAgentId: string) {
	const dec = new TextDecoder();
	let buf = "";
	const reader = events.body!.getReader();
	for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
		buf += dec.decode(chunk.value, { stream: true });
		const frames = buf.split("\n\n");
		buf = frames.pop()!;
		for (const frame of frames) {
			const data = frame.split("\n").find(line => line.startsWith("data:"));
			if (!frame.includes("event: delivery_created") || !data) continue;
			const ev = JSON.parse(data.slice(5));
			if (ev.data.recipient_agent_id === recipientAgentId) return ev.data;
		}
	}
	throw new Error(`no delivery_created for ${recipientAgentId}`);
}

describe("a flight plan when its flight is closed or started again", () => {
	test("closing a flight during a check ends its plan, removes the checker and its files, and frees the flight id", async () => {
		const ctx = await setupFlight(() => {});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan(ctx.flightId))).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		const end = api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a" });
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // polling the live server until its checker runs
		expect(ctx.herdr.runs[0]!.config).toEndWith(path.join("omp-session", "checker", "checker.yml"));
		const checksDir = path.join(ctx.home, "plan-checks");
		expect(fs.readdirSync(checksDir)).toContain(`p${planId}-a-l1.patch`);

		expect((await api(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/${ctx.flightId}/close`)).status).toBe(200);

		const plan = (await api<Plan>(ctx.srv, ctx.ctrl, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`)).body;
		expect(plan.state).toBe("ended");
		expect(plan.ended).toEqual({ by: "program", reason: "the flight was closed" });
		expect((await end).status).toBe(409);
		const checker = ctx.herdr.runs[0]!.address;
		expect(ctx.herdr.killed).toContain(checker);
		expect(ctx.herdr.removed).toContain(checker);
		expect(fs.readdirSync(checksDir)).toEqual([]);

		const nextFl = await api<{ id: string }>(ctx.srv, ctx.ctrl, "POST", `/api/v1/towers/${ctx.towerId}/flights`, {
			callsign: "owl-1", title: "owl-1", charter: "work",
			repo: { key: ctx.repo, label: "repo", main: ctx.repo, folder: null },
			effort: "med", terminal: "t2", launched: Date.now(),
			copy: { kind: "full", path: ctx.wt, branch: "wt/owl-1", base: "main" },
		});
		expect(nextFl.status).toBe(201);
		const nextPilot = (await mintTokenFile(ctx.srv, { role: "pilot", tower_id: ctx.towerId, flight_id: nextFl.body.id })).token;
		expect((await api(ctx.srv, nextPilot, "POST", "/api/v1/plans/flight", onePlan(nextFl.body.id))).status).toBe(201);
	});

	test.each([
		["closing it", "POST", "/api/v1/machine/towers/TOWER/flights/FLIGHT/close", "active"],
		["deleting its record", "DELETE", "/api/v1/towers/TOWER/flights/FLIGHT", "active"],
		["closing it", "POST", "/api/v1/machine/towers/TOWER/flights/FLIGHT/close", "held"],
	])("%s ends the flight's plan and removes its files between checks: %s %s, plan %s", async (_case, method, route, state) => {
		const ctx = await setupFlight(({ resultFile, finish }) => {
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "One fault", items: [{ kind: "blocking", title: "Fault", evidence: "seen" }] }));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan(ctx.flightId))).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a" });
		if (state === "held") {
			expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/answers`, {
				answers: [{ item: "B1", disposition: "declined", reason: "as meant" }],
			})).status).toBe(200);
			await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a" });
		}
		expect((await api<Plan>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`)).body.state).toBe(state as Plan["state"]);
		const checksDir = path.join(ctx.home, "plan-checks");
		expect(fs.readdirSync(checksDir)).not.toEqual([]);

		expect((await api(ctx.srv, ctx.ctrl, method, route.replace("TOWER", ctx.towerId).replace("FLIGHT", ctx.flightId))).status).toBeLessThan(300);

		const plan = (await api<Plan>(ctx.srv, ctx.ctrl, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`)).body;
		expect(plan.ended).toEqual({ by: "program", reason: "the flight was closed" });
		expect(fs.readdirSync(checksDir)).toEqual([]);
	});

	test.each([
		["closed", (doc: Record<string, unknown>) => { doc.state = "ended"; }, []],
		["was held without Herdr", (doc: Record<string, unknown>) => {
			doc.state = "held";
			const step = (doc.steps as Array<Record<string, unknown>>)[0]!;
			step.state = "held";
			delete step.check_state;
		}, ["-a-l1-whole.patch", "-a-l1.patch"]],
	])("a plan that %s before the server stopped has its checker removed at the next start", async (_case, change, kept) => {
		const ctx = await setupFlight(() => {});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan(ctx.flightId))).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		const cut = api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a" })
			.catch(() => null); // the wait breaks when the server stops
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // polling the live server until its checker runs
		await ctx.srv.stop();
		await cut;
		mutatePlanDoc(ctx.home, planId, change);

		await startServer(ctx.home, ctx.env);

		const checksDir = path.join(ctx.home, "plan-checks");
		while (fs.readdirSync(checksDir).length > kept.length) await Bun.sleep(15); // polling the live server's clean-up
		expect(fs.readdirSync(checksDir).sort()).toEqual(kept.map(name => `p${planId}${name}`));
		expect(ctx.herdr.removed).toContain(ctx.herdr.runs[0]!.address);
	});

	test("a checker that could not be ended before the server stopped is ended by a later start", async () => {
		let refusing = true;
		let refusals = 0;
		const ctx = await setupFlight(() => {}, { herdrOpts: { refuseEnd: () => refusing, onRefusedEnd: () => { refusals += 1; } } });
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan(ctx.flightId))).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		const end = api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a" })
			.catch(() => null); // the wait may break when the server stops
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // polling the live server until its checker runs
		const refusedAgain = async () => {
			const before = refusals;
			while (refusals === before) await Bun.sleep(15); // polling the live server's clean-up
		};
		await api(ctx.srv, ctx.srv.humanToken, "POST", `/api/v1/plans/${planId}/act`, { by: "person", act: { op: "stop", reason: "enough" } });
		await refusedAgain();
		await ctx.srv.stop();
		await end;
		const second = await startServer(ctx.home, ctx.env);
		await refusedAgain();
		await second.stop();

		refusing = false;
		await startServer(ctx.home, ctx.env);

		while (ctx.herdr.removed.length === 0) await Bun.sleep(15); // polling the live server's clean-up
		expect(ctx.herdr.removed).toContain(ctx.herdr.runs[0]!.address);
	});

	test.each([1, 2])("a plan stopped while the change is being read for try %i keeps no patch file", async attempt => {
		const ctx = await setupFlight(({ finish }) => {
			slowRead();
			finish(1);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan(ctx.flightId))).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		// git runs this filter as it reads slow.txt: it says it began and waits to be let go.
		const [began, go] = [path.join(ctx.home, "began"), path.join(ctx.home, "go")];
		const slowRead = () => {
			runGit(ctx.wt, "config", "filter.slow.clean", `touch '${began}'; while [ ! -e '${go}' ]; do sleep 0.02; done; cat`);
			fs.writeFileSync(path.join(ctx.wt, ".gitattributes"), "slow.txt filter=slow\n");
			fs.writeFileSync(path.join(ctx.wt, "slow.txt"), "x\n");
		};
		if (attempt === 1) slowRead();
		const end = api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a" });
		while (!fs.existsSync(began)) await Bun.sleep(15);
		expect((await api(ctx.srv, ctx.srv.humanToken, "POST", `/api/v1/plans/${planId}/act`, { by: "person", act: { op: "stop", reason: "enough" } })).status).toBe(200);

		fs.writeFileSync(go, "");

		expect((await end).status).toBe(409);
		expect(fs.readdirSync(path.join(ctx.home, "plan-checks"))).toEqual([]);
	});

	test.each(["pending", "claimed"])("a %s check result survives restart and resets on a new session run", async state => {
		const { promise: gate, resolve: releaseChecker } = Promise.withResolvers<void>();
		const ctx = await setupFlight(async ({ resultFile, finish }) => {
			await gate;
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "All clear", items: [] }));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan(ctx.flightId))).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		const abort = new AbortController();
		const abortedEnd = api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, {
			result: "a",
		}, abort.signal).catch(() => null); // expected AbortError when the client disconnects mid-check
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // polling the live server until its checker runs
		abort.abort();
		await abortedEnd;
		const directRes = await api<{ delivery: { id: number } }>(ctx.srv, ctx.ctrl, "POST", "/api/v1/deliveries", {
			tower_id: ctx.towerId,
			recipient_agent_id: ctx.pilotAgentId,
			kind: "direct",
			sender_kind: "controller",
			sender_agent_id: ctx.ctrlAgentId,
			payload: "hello",
			ttl_ms: 60_000,
		});
		expect(directRes.status).toBe(201);
		const directId = directRes.body.delivery.id;
		const db = new Database(path.join(ctx.home, "airport.db"));
		db.query(`INSERT INTO deliveries (tower_id, recipient_agent_id, kind, sender_kind, sender_agent_id, nonce, payload_json, state, created_at, expires_at)
			VALUES (?, ?, 'plan_check', 'program', NULL, 'aaaaaaaaaaaa', '{}', 'delivered', ?, ?)`).run(ctx.towerId, ctx.pilotAgentId, Date.now(), Date.now() + 60_000);
		db.close();
		releaseChecker();
		const result = await waitPendingDelivery(ctx.srv, ctx.pilot, ctx.pilotAgentId, "plan_check");
		if (state === "claimed") {
			expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/deliveries/${directId}/claim`)).status).toBe(200);
			expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/deliveries/${result.id}/claim`)).status).toBe(200);
		}

		const started = await api<StartFlightResponse>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/${ctx.flightId}/start`);
		expect(started.status).toBe(200);
		const terminal = started.body.flight.terminal;
		expect(terminal).not.toBe("t1");
		expect(started.body.flight.pilot_agent_id).toBe(ctx.pilotAgentId);

		const listed = async () =>
			(await api<Deliveries>(ctx.srv, ctx.srv.humanToken, "GET", `/api/v1/deliveries?recipient_agent_id=${ctx.pilotAgentId}`)).body.deliveries;

		if (state === "pending") {
			expect((await listed()).map(d => [d.kind, d.state])).toEqual([
				["direct", "pending"],
				["plan_check", "delivered"],
				["plan_check", "pending"],
			]);
			expect((await listed()).find(d => d.id === result.id)?.state).toBe("pending");
		} else {
			const events = await fetch(`${ctx.srv.url}/api/v1/events`, {
				headers: { authorization: `Bearer ${ctx.ctrl}` },
				signal: AbortSignal.timeout(4000),
			});
			const nextPilot = (await mintTokenFile(ctx.srv, {
				role: "pilot", tower_id: ctx.towerId, flight_id: ctx.flightId,
			})).token;
			expect((await api(ctx.srv, nextPilot, "POST", `/api/v1/towers/${ctx.towerId}/sessions`, {
				key: `${ctx.towerId}/owl-1@${terminal}`,
				terminal,
				worktree: ctx.wt,
				omp_session_id: "omp-owl-2",
			})).status).toBe(201);

			expect((await listed()).map(d => [d.kind, d.state])).toEqual([
				["direct", "claimed"],
				["plan_check", "delivered"],
				["plan_check", "pending"],
			]);
			expect((await listed()).find(d => d.id === result.id)?.state).toBe("pending");
			expect(await nextDeliveryCreated(events, ctx.pilotAgentId)).toEqual({
				delivery_id: result.id,
				recipient_agent_id: ctx.pilotAgentId,
				kind: "plan_check",
			});
		}
	});
});
