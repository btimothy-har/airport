import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { startServer } from "../../testing/server.ts";
import {
	ackPlanHold,
	api,
	cleanupWiringTests,
	type AnswerRes,
	type CheckerAction,
	type Deliveries,
	type EndRes,
	type ErrBody,
	type Inbox,
	mutatePlanDoc,
	type Plan,
	setupFlight,
	waitPendingDelivery,
} from "./plan-wiring-fixture.ts";

afterEach(cleanupWiringTests);

describe("flight-keyed plan checker failures, retries, and truthful holds", () => {
	const failureCases: Array<{
		name: string;
		timeoutMs?: number;
		action: CheckerAction;
		expectTry1: string;
		expectTry2: string;
	}> = [
		{
			name: "crash then bad report",
			action: ({ runIndex, resultFile, finish }) => {
				if (runIndex === 1) return finish(1);
				fs.writeFileSync(resultFile, JSON.stringify({ invalid: true }));
				finish(0);
			},
			expectTry1: "try 1: checker crashed",
			expectTry2: "try 2: checker produced an unusable report",
		},
		{
			name: "a report without its items on both tries",
			action: ({ resultFile, finish }) => {
				fs.writeFileSync(resultFile, JSON.stringify({ summary: "All clear" }));
				finish(0);
			},
			expectTry1: "try 1: checker produced an unusable report: missing field `items`",
			expectTry2: "try 2: checker produced an unusable report: missing field `items`",
		},
		{
			name: "a report too large, then no report",
			action: ({ runIndex, resultFile, finish }) => {
				if (runIndex === 1) fs.writeFileSync(resultFile, JSON.stringify({ summary: "x".repeat(256 * 1024), items: [] }));
				finish(0);
			},
			expectTry1: "try 1: checker produced an unusable report: checker wrote a report over 256 KB",
			expectTry2: "try 2: checker produced an unusable report: checker wrote no result file",
		},
		{
			name: "hung timeout on both tries",
			timeoutMs: 2_000,
			action: () => {},
			expectTry1: "try 1: checker did not report within the time limit",
			expectTry2: "try 2: checker did not report within the time limit",
		},
		{
			name: "files changed on both tries",
			action: ({ runIndex, resultFile, wt, finish }) => {
				fs.writeFileSync(path.join(wt, `dirty-${runIndex}.txt`), `edit ${runIndex}\n`);
				fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
				finish(0);
			},
			expectTry1: "try 1: files in the working copy changed during the check: dirty-1.txt",
			expectTry2: "try 2: files in the working copy changed during the check: dirty-2.txt",
		},
	];

	for (const tc of failureCases) {
		test(`holds with truthful per-try text, notifies inbox, and removes discarded folders/terminals: ${tc.name}`, async () => {
			const ctx = await setupFlight(tc.action, { timeoutMs: tc.timeoutMs });
			const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
				flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
				steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
			})).body.id;
			await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
			const held = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
				result: "try",
			});
			expect(held.body.outcome).toBe("held_for_controller");
			expect(held.body.plan.hold?.reason).toBe("checker_failed");
			const text = held.body.plan.hold?.text ?? "";
			expect(text).toContain(tc.expectTry1);
			expect(text).toContain(tc.expectTry2);
			expect(text).not.toContain("attempt ");
			expect(ctx.herdr.runs.length).toBe(2);
			expect(ctx.herdr.removed.length).toBeGreaterThanOrEqual(2);
			expect(fs.existsSync(path.join(ctx.home, "plan-checks", `p${planId}-build-l1-a1`))).toBe(false);
			expect(fs.existsSync(path.join(ctx.home, "plan-checks", `p${planId}-build-l1-a2`))).toBe(false);
			expect(fs.existsSync(path.join(ctx.wt, ".airport-check"))).toBe(false);

			const inbox = (await api<Inbox>(ctx.srv, ctx.ctrl, "GET", `/api/v1/towers/${ctx.towerId}/inbox`)).body;
			expect(inbox.conditions.some(c => c.condition === "held" && c.hold_number === 1)).toBe(true);
			const messages = (await api<Deliveries>(ctx.srv, ctx.pilot, "GET", `/api/v1/deliveries?recipient_agent_id=${ctx.pilotAgentId}`)).body.deliveries;
			expect(messages.filter(d => d.kind === "plan_check")).toEqual([]);
		}, tc.timeoutMs ? 15_000 : undefined);
	}

	test("time limit passing before Herdr is asked records timeout, not Herdr unreachable", async () => {
		const ctx = await setupFlight(() => {}, { timeoutMs: 1 });
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		const held = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "try",
		});
		expect(held.body.outcome).toBe("held_for_controller");
		expect(held.body.plan.hold?.reason).toBe("checker_failed");
		const text = held.body.plan.hold?.text ?? "";
		expect(text).toContain("try 1: checker did not report within the time limit");
		expect(text).toContain("try 2: checker did not report within the time limit");
		expect(text).not.toContain("Herdr unreachable");
		expect(ctx.herdr.runs.length).toBe(0);
	});

	test("checker_failed continue restarts at look 1 try 1 with stale folder removed before checker starts", async () => {
		const staleSeenAtStart: boolean[] = [];
		let staleMarker = "";
		const ctx = await setupFlight(({ runIndex, resultFile, finish }) => {
			if (runIndex <= 2) return finish(1);
			staleSeenAtStart.push(fs.existsSync(staleMarker));
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "Clean pass", items: [] }));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "t" });

		staleMarker = path.join(ctx.home, "plan-checks", `p${planId}-build-l1-a1`, "stale.txt");
		fs.mkdirSync(path.dirname(staleMarker), { recursive: true });
		fs.writeFileSync(staleMarker, "leftover");

		const ack = ackPlanHold(ctx.srv, ctx.pilot, ctx.pilotAgentId);
		await api<AnswerRes>(ctx.srv, ctx.ctrl, "POST", `/api/v1/machine/towers/${ctx.towerId}/plans/${planId}/answer`, {
			action: "continue", hold: 1, words: "Try again",
		});
		await ack;

		const passed = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "retry" });
		expect(passed.body.outcome).toBe("completed");
		expect(ctx.herdr.runs[2]!.labels["airport.plan_look"]).toBe("1");
		expect(ctx.herdr.runs[2]!.labels["airport.plan_attempt"]).toBe("1");
		expect(staleSeenAtStart).toEqual([false]);
	});

	test("transient Herdr errors do not burn tries; check succeeds on try 1 once Herdr responds", async () => {
		let failRuns = 2;
		let failGets = 3;
		const ctx = await setupFlight(
			({ resultFile, finish }) => {
				fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
				finish(0);
			},
			{
				herdrOpts: {
					failRunRemaining: () => failRuns,
					onFailRun: () => { failRuns -= 1; },
					failGetRemaining: () => failGets,
					onFailGet: () => { failGets -= 1; },
				},
			},
		);
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		const done = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "ok" });
		expect(done.body.outcome).toBe("completed");
		expect(ctx.herdr.runs.length).toBe(1);
		expect(failRuns).toBe(0);
		expect(failGets).toBe(0);
	});

	test("timeout counts from persisted started_at across server restart", async () => {
		const ctx = await setupFlight(() => {}, { timeoutMs: 10_000 });
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		const endP = api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "slow",
		}).catch(() => null); // expected disconnect on server stop
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // waiting for live server to start checker
		await Bun.sleep(50); // allow terminal persistence
		await ctx.srv.stop();
		await endP;

		// Backdate started_at by 20s (> 10s timeout) and set attempt=2 so restart immediately times out & holds.
		mutatePlanDoc(ctx.home, planId, doc => {
			const steps = doc.steps as Array<Record<string, unknown>>;
			const cs = steps[0]!.check_state as Record<string, unknown>;
			cs.started_at = Date.now() - 20_000;
			cs.attempt = 2;
		});
		const srv2 = await startServer(ctx.home, ctx.env);
		const deliv = await waitPendingDelivery(srv2, ctx.pilot, ctx.pilotAgentId, "plan_check");
		expect((deliv.payload as Record<string, unknown>).outcome).toBe("held_for_controller");
		expect(ctx.herdr.runs.length).toBe(1);
	});

	test("StartUncertain re-starts after grace window and succeeds on try 1", async () => {
		let corruptRuns = 1;
		const ctx = await setupFlight(
			({ resultFile, finish }) => {
				fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok after uncertain", items: [] }));
				finish(0);
			},
			{
				extraEnv: { AIRPORT_START_UNCERTAIN_GRACE_MS: "150" },
				herdrOpts: {
					corruptRunRemaining: () => corruptRuns,
					onCorruptRun: () => { corruptRuns -= 1; },
				},
			},
		);
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		const done = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "ok" });
		expect(done.status).toBe(200);
		expect(done.body.outcome).toBe("completed");
		expect(corruptRuns).toBe(0);
		expect(ctx.herdr.runs.length).toBe(1);
		expect(ctx.herdr.runs[0]!.labels["airport.plan_attempt"]).toBe("1");
	});

	test("Herdr unreachable past limit holds immediately on try 1 without a second wait", async () => {
		const ctx = await setupFlight(() => {}, {
			timeoutMs: 2_000,
			herdrOpts: { failRunRemaining: () => 999 },
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		const held = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "ok" });
		expect(held.status).toBe(200);
		expect(held.body.outcome).toBe("held_for_controller");
		const text = held.body.plan.hold?.text ?? "";
		expect(text).toContain("try 1: checker could not be started: Herdr unreachable");
		expect(text).not.toContain("try 2:");
	}, 15_000);

	test("plan stopped while driver waits on Herdr answers waiting end caller with 409", async () => {
		let failRuns = 0;
		const ctx = await setupFlight(() => {}, {
			timeoutMs: 10_000,
			herdrOpts: {
				failRunRemaining: () => 999,
				onFailRun: () => { failRuns += 1; },
			},
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		const waiting = api<ErrBody>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "ok" });
		while (failRuns === 0) await Bun.sleep(15); // wait until driver enters Herdr retry loop
		const stopped = await api<Plan>(ctx.srv, ctx.srv.humanToken, "POST", `/api/v1/plans/${planId}/act`, {
			by: "person", act: { op: "stop", reason: "cancelled while unreachable" },
		});
		expect(stopped.status).toBe(200);
		const res = await waiting;
		expect(res.status).toBe(409);
		expect(res.body.message).toContain("stopped");
	});
});
