import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import { mintTokenFile, startServer } from "../../testing/server.ts";
import {
	api,
	cleanupWiringTests,
	type Deliveries,
	type EndRes,
	type ErrBody,
	mutatePlanDoc,
	type Plan,
	setupFlight,
	waitPendingDelivery,
} from "./plan-wiring-fixture.ts";

afterEach(cleanupWiringTests);

describe("flight-keyed plan broken waits, live terminal delivery, and restart recovery", () => {
	test("broken wait delivers exactly one PlanCheck to flight's current live terminal", async () => {
		const { promise: gate, resolve: releaseChecker } = Promise.withResolvers<void>();
		const ctx = await setupFlight(async ({ resultFile, finish }) => {
			await gate;
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "All clear", items: [] }));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "a", kind: "build", goal: "First", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});

		const abort = new AbortController();
		const abortedEnd = api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, {
			result: "step a", item_answers: [],
		}, abort.signal).catch(() => null); // expected AbortError when client disconnects mid-check
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // waiting for live server to start checker
		abort.abort();
		await abortedEnd;

		// Move flight owl-1 to a new terminal t2 before the checker finishes (Point 7).
		const pilot2 = (await mintTokenFile(ctx.srv, {
			role: "pilot", tower_id: ctx.towerId, flight_id: "owl-1", terminal_key: "t2",
		})).token;
		expect((await api(ctx.srv, ctx.ctrl, "PUT", `/api/v1/towers/${ctx.towerId}/flights/owl-1`, {
			id: "owl-1", title: "owl-1", charter: "work",
			repo: { key: ctx.repo, label: "repo", main: ctx.repo, folder: null },
			effort: "med", terminal: "t2", launched: Date.now(),
			copy: { kind: "full", path: ctx.wt, branch: "wt/owl-1", base: "main" },
		})).status).toBe(200);

		releaseChecker();
		const deliv = await waitPendingDelivery(ctx.srv, pilot2, "t2", "plan_check");
		expect(deliv.sender).toBe("airport");
		expect((deliv.payload as Record<string, unknown>).step_id).toBe("a");
		expect((deliv.payload as Record<string, unknown>).outcome).toBe("completed");

		const t1List = (await api<Deliveries>(ctx.srv, ctx.pilot, "GET", "/api/v1/deliveries?terminal_key=t1&state=pending")).body.deliveries ?? [];
		expect(t1List.some(d => d.kind === "plan_check")).toBe(false);
		const t2List = (await api<Deliveries>(ctx.srv, pilot2, "GET", "/api/v1/deliveries?terminal_key=t2&state=pending")).body.deliveries ?? [];
		expect(t2List.filter(d => d.kind === "plan_check").length).toBe(1);
	});

	test("overlapping duplicate end calls start one checker and refuse the second with 409", async () => {
		const { promise: gate, resolve: releaseChecker } = Promise.withResolvers<void>();
		const ctx = await setupFlight(async ({ resultFile, finish }) => {
			await gate;
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "b", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b/start`, {});

		const firstEnd = api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b/end`, { result: "first", item_answers: [] });
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // hold checker open so calls genuinely overlap
		const secondEnd = await api<ErrBody>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b/end`, { result: "", item_answers: [] });
		expect(secondEnd.status).toBe(409);

		releaseChecker();
		const res1 = await firstEnd;
		expect(res1.status).toBe(200);
		expect(res1.body.outcome).toBe("completed");
		expect(ctx.herdr.runs.length).toBe(1);
	});

	test("server restart takes up a still-running checker and collects without double-starting", async () => {
		let finishPending!: (code: number) => void;
		let pendingResultFile = "";
		const ctx = await setupFlight(({ resultFile, finish }) => {
			pendingResultFile = resultFile;
			finishPending = finish;
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});

		const endP = api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "before restart", item_answers: [],
		}).catch(() => null); // expected disconnect when server stops mid-check
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // waiting for live server to start checker
		await Bun.sleep(50); // allow server to persist check terminal before stop

		await ctx.srv.stop();
		await endP;

		// Restart while checker is STILL LIVE, plus clear recorded terminal to prove label recovery (mutant killer 2).
		mutatePlanDoc(ctx.home, planId, doc => {
			const steps = doc.steps as Array<Record<string, unknown>>;
			const cs = steps[0]!.check_state as Record<string, unknown>;
			cs.terminal = null;
			cs.result_file = null;
		});

		const srv2 = await startServer(ctx.home, ctx.env);
		await ctx.herdr.standIn.waitConnected(2);
		await Bun.sleep(60); // let recovery take up the live checker by Herdr labels

		// Re-sent end after restart is refused 409 and never starts a second checker (Point 2 + 9).
		const retryEnd = await api<ErrBody>(srv2, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "", item_answers: [],
		});
		expect(retryEnd.status).toBe(409);

		fs.writeFileSync(pendingResultFile, JSON.stringify({ summary: "Finished after restart", items: [] }));
		finishPending(0);

		const deliv = await waitPendingDelivery(srv2, ctx.pilot, "t1", "plan_check");
		expect((deliv.payload as Record<string, unknown>).outcome).toBe("completed");
		expect(ctx.herdr.runs.length).toBe(1);
		const delivs = (await api<Deliveries>(srv2, ctx.pilot, "GET", "/api/v1/deliveries?terminal_key=t1&state=pending")).body.deliveries ?? [];
		expect(delivs.filter(d => d.kind === "plan_check").length).toBe(1);
		expect((await api<Plan>(srv2, ctx.pilot, "GET", "/api/v1/plans/by-flight/owl-1")).body.state).toBe("complete");
	});

	test("SSE client following from cursor receives delivery_created after plan_updated on broken wait", async () => {
		const { promise: gate, resolve: releaseChecker } = Promise.withResolvers<void>();
		const ctx = await setupFlight(async ({ resultFile, finish }) => {
			await gate;
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "Late pass", items: [] }));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: "owl-1", base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "a", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});

		const abort = new AbortController();
		const abortedEnd = api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, {
			result: "step a", item_answers: [],
		}, abort.signal).catch(() => null); // expected AbortError when client disconnects mid-check
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // waiting for live server to start checker
		abort.abort();
		await abortedEnd;

		// Open a live SSE stream as the pilot (cursor at current head) before releasing the checker.
		const sseCtrl = new AbortController();
		const sseRes = await fetch(`${ctx.srv.url}/api/v1/events`, {
			headers: { authorization: `Bearer ${ctx.pilot}` },
			signal: sseCtrl.signal,
		});
		expect(sseRes.status).toBe(200);
		const reader = sseRes.body!.getReader();
		const dec = new TextDecoder();
		let buf = "";
		const seen: Array<{ id: number; event: string }> = [];
		const readNext = async (timeoutMs: number): Promise<{ id: number; event: string } | null> => {
			const deadline = Date.now() + timeoutMs;
			while (Date.now() < deadline) {
				const idx = buf.indexOf("\n\n");
				if (idx !== -1) {
					const frame = buf.slice(0, idx);
					buf = buf.slice(idx + 2);
					let ev = "";
					let id = 0;
					for (const line of frame.split("\n")) {
						if (line.startsWith("event:")) ev = line.slice(6).trim();
						else if (line.startsWith("id:")) id = Number(line.slice(3).trim());
					}
					if (ev) return { id, event: ev };
					continue;
				}
				const rem = Math.max(10, deadline - Date.now());
				const chunk = await Promise.race([
					reader.read(),
					new Promise<null>(r => setTimeout(() => r(null), rem)),
				]);
				if (!chunk || chunk.done) return null;
				buf += dec.decode(chunk.value, { stream: true });
			}
			return null;
		};

		try {
			releaseChecker();
			const deadline = Date.now() + 4000;
			while (Date.now() < deadline && !seen.some(e => e.event === "delivery_created")) {
				const next = await readNext(Math.max(50, deadline - Date.now()));
				if (!next) break;
				seen.push(next);
			}
		} finally {
			sseCtrl.abort();
			reader.cancel().catch(() => {});
		}

		const planIdx = seen.findIndex(e => e.event === "plan_updated");
		const delivIdx = seen.findIndex(e => e.event === "delivery_created");
		expect(delivIdx).toBeGreaterThan(-1);
		if (planIdx !== -1) {
			expect(delivIdx).toBeGreaterThan(planIdx);
			expect(seen[delivIdx]!.id).toBeGreaterThan(seen[planIdx]!.id);
		}
	});
});
