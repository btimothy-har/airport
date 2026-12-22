import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { mintTokenFile, startServer } from "../../testing/server.ts";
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

const onePlan = {
	flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
	steps: [{ id: "a", kind: "build", goal: "Build", criteria: ["ok"] }],
};

async function nextDeliveryCreated(events: Response, terminal: string) {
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
			if (ev.data.terminal_key === terminal) return ev.data;
		}
	}
	throw new Error(`no delivery_created for ${terminal}`);
}

describe("a flight plan when its flight is closed or started again", () => {
	test("closing a flight during a check ends its plan, removes the checker and its files, and frees the flight id", async () => {
		const ctx = await setupFlight(() => {});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan)).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		const end = api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a", item_answers: [] });
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // polling the live server until its checker runs
		const checksDir = path.join(ctx.home, "plan-checks");
		expect(fs.readdirSync(checksDir)).toContain(`p${planId}-a-l1.patch`);

		expect((await api(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/owl-1/close`)).status).toBe(200);

		const plan = (await api<Plan>(ctx.srv, ctx.ctrl, "GET", "/api/v1/plans/by-flight/owl-1")).body;
		expect(plan.state).toBe("ended");
		expect(plan.ended).toEqual({ by: "program", reason: "the flight was closed" });
		expect((await end).status).toBe(409);
		const checker = ctx.herdr.runs[0]!.address;
		expect(ctx.herdr.killed).toContain(checker);
		expect(ctx.herdr.removed).toContain(checker);
		expect(fs.readdirSync(checksDir)).toEqual([]);

		expect((await api(ctx.srv, ctx.ctrl, "PUT", `/api/v1/towers/${ctx.towerId}/flights/owl-1`, {
			id: "owl-1", title: "owl-1", charter: "work",
			repo: { key: ctx.repo, label: "repo", main: ctx.repo, folder: null },
			effort: "med", terminal: "t2", launched: Date.now(),
			copy: { kind: "full", path: ctx.wt, branch: "wt/owl-1", base: "main" },
		})).status).toBe(200);
		const nextPilot = (await mintTokenFile(ctx.srv, { role: "pilot", tower_id: ctx.towerId, flight_id: "owl-1", terminal_key: "t2" })).token;
		expect((await api(ctx.srv, nextPilot, "POST", "/api/v1/plans/flight", onePlan)).status).toBe(201);
	});

	test.each([
		["closing it", "POST", "/api/v1/machine/towers/TOWER/flights/owl-1/close"],
		["deleting its record", "DELETE", "/api/v1/towers/TOWER/flights/owl-1"],
	])("%s ends the flight's plan and removes its files between checks", async (_case, method, route) => {
		const ctx = await setupFlight(({ resultFile, finish }) => {
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "One fault", items: [{ kind: "blocking", title: "Fault", evidence: "seen" }] }));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan)).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a", item_answers: [] });
		const checksDir = path.join(ctx.home, "plan-checks");
		expect(fs.readdirSync(checksDir)).not.toEqual([]);

		expect((await api(ctx.srv, ctx.ctrl, method, route.replace("TOWER", ctx.towerId))).status).toBeLessThan(300);

		const plan = (await api<Plan>(ctx.srv, ctx.ctrl, "GET", "/api/v1/plans/by-flight/owl-1")).body;
		expect(plan.ended).toEqual({ by: "program", reason: "the flight was closed" });
		expect(fs.readdirSync(checksDir)).toEqual([]);
	});

	test("a plan that closed as the server stopped has its checker and files removed at the next start", async () => {
		const ctx = await setupFlight(() => {});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan)).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		const cut = api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a", item_answers: [] })
			.catch(() => null); // the wait breaks when the server stops
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // polling the live server until its checker runs
		await ctx.srv.stop();
		await cut;
		mutatePlanDoc(ctx.home, planId, doc => { doc.state = "ended"; });

		await startServer(ctx.home, ctx.env);

		const checksDir = path.join(ctx.home, "plan-checks");
		while (fs.readdirSync(checksDir).length > 0) await Bun.sleep(15); // polling the live server's clean-up
		expect(ctx.herdr.removed).toContain(ctx.herdr.runs[0]!.address);
	});

	test.each([1, 2])("a plan stopped while the change is being read for try %i keeps no patch file", async attempt => {
		const ctx = await setupFlight(({ finish }) => {
			slowRead();
			finish(1);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan)).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		// git runs this filter as it reads slow.txt: it says it began and waits to be let go.
		const [began, go] = [path.join(ctx.home, "began"), path.join(ctx.home, "go")];
		const slowRead = () => {
			Bun.spawnSync(["git", "config", "filter.slow.clean", `touch '${began}'; while [ ! -e '${go}' ]; do sleep 0.02; done; cat`], { cwd: ctx.wt });
			fs.writeFileSync(path.join(ctx.wt, ".gitattributes"), "slow.txt filter=slow\n");
			fs.writeFileSync(path.join(ctx.wt, "slow.txt"), "x\n");
		};
		if (attempt === 1) slowRead();
		const end = api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "a", item_answers: [] });
		while (!fs.existsSync(began)) await Bun.sleep(15);
		expect((await api(ctx.srv, ctx.srv.humanToken, "POST", `/api/v1/plans/${planId}/act`, { by: "person", act: { op: "stop", reason: "enough" } })).status).toBe(200);

		fs.writeFileSync(go, "");

		expect((await end).status).toBe(409);
		expect(fs.readdirSync(path.join(ctx.home, "plan-checks"))).toEqual([]);
	});

	test.each(["pending", "claimed"])("a %s check result follows a flight started again to its new terminal", async state => {
		const { promise: gate, resolve: releaseChecker } = Promise.withResolvers<void>();
		const ctx = await setupFlight(async ({ resultFile, finish }) => {
			await gate;
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "All clear", items: [] }));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", onePlan)).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		const abort = new AbortController();
		const abortedEnd = api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, {
			result: "a", item_answers: [],
		}, abort.signal).catch(() => null); // expected AbortError when the client disconnects mid-check
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // polling the live server until its checker runs
		abort.abort();
		await abortedEnd;
		expect((await api(ctx.srv, ctx.ctrl, "POST", "/api/v1/deliveries", {
			tower_id: ctx.towerId, terminal_key: "t1", kind: "direct", sender: "controller", payload: "hello", ttl_ms: 60_000,
		})).status).toBe(201);
		releaseChecker();
		const result = await waitPendingDelivery(ctx.srv, ctx.pilot, "t1", "plan_check");
		if (state === "claimed") {
			expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/deliveries/${result.id}/claim`)).status).toBe(200);
		}
		const events = await fetch(`${ctx.srv.url}/api/v1/events`, {
			headers: { authorization: `Bearer ${ctx.ctrl}` },
			signal: AbortSignal.timeout(4000),
		});

		const started = await api<StartFlightResponse>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/flights/owl-1/start`);
		expect(started.status).toBe(200);
		const terminal = started.body.flight.terminal;

		const listed = async (term: string) =>
			(await api<Deliveries>(ctx.srv, ctx.srv.humanToken, "GET", `/api/v1/deliveries?terminal_key=${term}`)).body.deliveries;
		expect((await listed(terminal)).map(d => [d.id, d.kind, d.state])).toEqual([[result.id, "plan_check", "pending"]]);
		expect((await listed("t1")).map(d => d.kind)).toEqual(["direct"]);
		expect(await nextDeliveryCreated(events, terminal)).toEqual({ delivery_id: result.id, terminal_key: terminal, kind: "plan_check" });
	});
});
