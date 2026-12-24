import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { mintTokenFile } from "../../testing/server.ts";
import {
	api,
	cleanupWiringTests,
	type Deliveries,
	type EndRes,
	type ErrBody,
	mutatePlanDoc,
	type Plan,
	setFlightFolderFlag,
	setupFlight,
	type StartRes,
	type TowerStatus,
} from "./plan-wiring-fixture.ts";

afterEach(cleanupWiringTests);

describe("flight-keyed plan filing, routes, and step kinds", () => {
	test("folder marker refuses filing; git flight completes happy path, redacts suggestion evidence, and passes read-only tools", async () => {
		const folderCtx = await setupFlight(() => {});
		setFlightFolderFlag(folderCtx.home, "owl-1");
		const badFile = await api(folderCtx.srv, folderCtx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: folderCtx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		});
		expect(badFile.status).toBe(400);

		const ctx = await setupFlight(({ resultFile, finish }) => {
			fs.writeFileSync(resultFile, JSON.stringify({
				summary: "One blocking, one suggestion",
				items: [
					{ kind: "blocking", title: "Fix edge case", evidence: "full blocking evidence" },
					{ kind: "suggestion", title: "Extract helper", evidence: "secret suggestion evidence" },
				],
			}));
			finish(0);
		});

		fs.writeFileSync(path.join(ctx.wt, "app.txt"), "hello\n");
		const filed = await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship feature"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build it", criteria: ["tests pass"] }],
		});
		expect(filed.status).toBe(201);
		const planId = filed.body.id;

		const statusRes = await api<TowerStatus>(ctx.srv, ctx.ctrl, "GET", `/api/v1/towers/${ctx.towerId}/status`);
		expect(statusRes.body.flights.find(f => f.callsign === "owl-1")?.plan).toMatchObject({
			id: planId, state: "active", active_step: "build",
		});
		expect((await api<Plan>(ctx.srv, ctx.ctrl, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`)).body.id).toBe(planId);

		const started = await api<StartRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		expect(started.status).toBe(200);
		expect(started.body.prompt.length).toBeGreaterThan(20);

		const ended = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "built it",
		});
		expect(ended.status).toBe(200);
		expect(ctx.herdr.runs.length).toBe(1);
		const tools = ctx.herdr.runs[0]!.tools.split(",");
		expect(tools).toEqual(["read", "grep", "glob", "bash"]);
		expect(tools).not.toContain("edit");
		expect(tools).not.toContain("write");
		expect(ended.body.outcome).toBe("held_for_pilot");
		expect(ended.body.blocking).toEqual([{ id: "B1", title: "Fix edge case", evidence: "full blocking evidence" }]);
		expect(ended.body.suggestions).toEqual([{ id: "S1", title: "Extract helper" }]);
		expect(JSON.stringify(ended.body)).not.toContain("secret suggestion evidence");

		const step = await api<Plan["steps"][number]>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/${planId}/steps/build`);
		expect(step.status).toBe(200);
		expect(step.body.items?.find(i => i.id === "S1")?.evidence).toBe("secret suggestion evidence");

		const pending = (await api<Deliveries>(ctx.srv, ctx.pilot, "GET", `/api/v1/deliveries?recipient_agent_id=${ctx.pilotAgentId}&state=pending`)).body.deliveries ?? [];
		expect(pending.some(d => d.kind === "plan_check")).toBe(false);
	});

	test("research step is not checked while design and spec steps are checked", async () => {
		const ctx = await setupFlight(({ resultFile, finish }) => {
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [], estimates: {} }));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [
				{ id: "r", kind: "research", goal: "Explore", criteria: [] },
				{ id: "d", kind: "design", goal: "Design", criteria: ["clear"] },
				{ id: "s", kind: "spec", goal: "Spec", criteria: ["complete"] },
			],
		})).body.id;

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/r/start`, {});
		const rEnd = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/r/end`, { result: "notes" });
		expect(rEnd.body.outcome).toBe("completed");
		expect(ctx.herdr.runs.length).toBe(0);

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/d/start`, {});
		const dEnd = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/d/end`, { result: "doc" });
		expect(dEnd.body.outcome).toBe("completed");
		expect(ctx.herdr.runs.length).toBe(1);

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/s/start`, {});
		const sEnd = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/s/end`, { result: "spec" });
		expect(sEnd.body.outcome).toBe("completed");
		expect(ctx.herdr.runs.length).toBe(2);
	});

	test("second build measures only its own 1-line diff after a 251-line first build", async () => {
		const ctx = await setupFlight(({ resultFile, finish }) => {
			fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [
				{ id: "b1", kind: "build", goal: "Big first", criteria: ["ok"], estimate_lines: 300 },
				{ id: "b2", kind: "build", goal: "Tiny second", criteria: ["ok"], estimate_lines: 50 },
			],
		})).body.id;

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b1/start`, {});
		fs.writeFileSync(path.join(ctx.wt, "first.txt"), Array.from({ length: 251 }, (_, i) => `l${i}`).join("\n") + "\n");
		const e1 = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b1/end`, { result: "first" });
		expect(e1.body.outcome).toBe("completed");
		expect(e1.body.plan.steps[0]!.patch?.added).toBe(251);

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b2/start`, {});
		fs.writeFileSync(path.join(ctx.wt, "second.txt"), "one line\n");
		const e2 = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/b2/end`, { result: "second" });
		expect(e2.body.outcome).toBe("completed");
		expect(e2.body.plan.steps[1]!.patch?.added).toBe(1);
		expect(e2.body.size_notice).toBeUndefined();
	});

	test("act amendments, role/scope refusals, unknown act op refusal, 409 on end while checking, and plain Stop answer", async () => {
		const ctx = await setupFlight(() => {});
		const jayFl = await api<{ id: string }>(ctx.srv, ctx.ctrl, "POST", `/api/v1/towers/${ctx.towerId}/flights`, {
			callsign: "jay-2", title: "jay-2", charter: "work",
			repo: { key: ctx.repo, label: "repo", main: ctx.repo, folder: null },
			effort: "med", terminal: "t2", launched: Date.now(),
			copy: { kind: "full", path: `${ctx.wt}-jay`, branch: "wt/jay-2", base: "main" },
		});
		expect(jayFl.status).toBe(201);
		const otherPilot = (await mintTokenFile(ctx.srv, {
			role: "pilot", tower_id: ctx.towerId, flight_id: jayFl.body.id,
		})).token;
		expect((await api(ctx.srv, ctx.ctrl, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "a", kind: "build", goal: "A", criteria: ["ok"] }],
		})).status).toBe(403);

		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [
				{ id: "a", kind: "build", goal: "A", criteria: ["ok"] },
				{ id: "b", kind: "build", goal: "B", criteria: ["ok"] },
			],
		})).body.id;
		expect((await api(ctx.srv, otherPilot, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`)).status).toBe(403);
		expect((await api(ctx.srv, ctx.ctrl, "POST", `/api/v1/plans/${planId}/steps/a/start`, {})).status).toBe(403);
		expect((await api(ctx.srv, ctx.ctrl, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "x" })).status).toBe(403);

		const added = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "add", step: { id: "c", kind: "build", goal: "C", criteria: ["ok"] }, after: "b", reason: "extra" },
		});
		expect(added.body.steps.map(s => s.id)).toEqual(["a", "b", "c"]);
		const moved = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "move", id: "c", after: "a", reason: "earlier" },
		});
		expect(moved.body.steps.map(s => s.id)).toEqual(["a", "c", "b"]);
		const dropped = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "drop", id: "c", reason: "not needed" },
		});
		expect(dropped.body.steps.find(s => s.id === "c")?.state).toBe("dropped");
		expect((await api(ctx.srv, ctx.ctrl, "POST", `/api/v1/plans/${planId}/act`, {
			by: "controller", act: { op: "drop", id: "b", reason: "nope" },
		})).status).toBe(403);
		expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "verdict", id: "a", n: 1, verdict: "pass", explanation: "hi", findings: [], checker: "me" },
		})).status).toBe(400);

		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/start`, {});
		const waitingEnd = api<ErrBody>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "x" });
		while (ctx.herdr.runs.length === 0) await Bun.sleep(15); // waiting for live server to start checker

		const dupEnd = await api<ErrBody>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/a/end`, { result: "more" });
		expect(dupEnd.status).toBe(409);
		expect(dupEnd.body.message).toContain("already running");
		expect(ctx.herdr.runs.length).toBe(1);

		const stopped = await api<Plan>(ctx.srv, ctx.srv.humanToken, "POST", `/api/v1/plans/${planId}/act`, {
			by: "person", act: { op: "stop", reason: "cancelled" },
		});
		expect(stopped.status).toBe(200);
		expect(stopped.body.state).toBe("ended");
		const endRes = await waitingEnd;
		expect(endRes.status).toBe(409);
		expect(endRes.body.message).toContain("stopped");
		expect(ctx.herdr.killed.length).toBe(1);
	});

	test("suggestions-only report returns await_pilot_answers and pruned start_tree falls back to base with a note", async () => {
		let checkerPrompt = "";
		const ctx = await setupFlight(({ resultFile, finish }) => {
			const promptFile = path.join(path.dirname(resultFile), "prompt.txt");
			if (fs.existsSync(promptFile)) checkerPrompt = fs.readFileSync(promptFile, "utf8");
			fs.writeFileSync(resultFile, JSON.stringify({
				summary: "Looks clean with one idea",
				items: [
					{ kind: "suggestion", title: "Consider helper", evidence: "private suggestion detail" },
				],
			}));
			finish(0);
		});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		fs.writeFileSync(path.join(ctx.wt, "fallback.txt"), "hello\n");
		mutatePlanDoc(ctx.home, planId, doc => {
			const steps = doc.steps as Array<Record<string, unknown>>;
			steps[0]!.start_tree = "0000000000000000000000000000000000000000";
		});
		const ended = await api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, {
			result: "built",
		});
		expect(ended.status).toBe(200);
		expect(ended.body.outcome).toBe("await_pilot_answers");
		expect(ended.body.blocking ?? []).toEqual([]);
		expect(ended.body.suggestions).toEqual([{ id: "S1", title: "Consider helper" }]);
		expect(ended.body.summary).toContain("step start tree was no longer available; measured change from plan base");
		expect(checkerPrompt).toContain("The step's own change (its start is no longer known: measured from the plan's base)");
	});

	test("held plan refuses amendments without mutating store or events, new plan after stop keeps holds, and act auth/cross-tower refusals", async () => {
		const ctx = await setupFlight(() => {});
		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [
				{ id: "a", kind: "build", goal: "A", criteria: ["ok"] },
				{ id: "b", kind: "build", goal: "B", criteria: ["ok"] },
			],
		})).body.id;

		// No token on /act is 401; another tower's pilot acting on /act is 403.
		const unauth = await fetch(`${ctx.srv.url}/api/v1/plans/${planId}/act`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ by: "pilot", act: { op: "drop", id: "b", reason: "nope" } }),
		});
		expect(unauth.status).toBe(401);
		const otherTower = (await api<{ id: string }>(ctx.srv, ctx.srv.humanToken, "POST", "/api/v1/towers", {
			place_key: `${ctx.repo}-other`, folder: `${ctx.repo}-other`,
		})).body.id;
		const otherFl = await api<{ id: string }>(ctx.srv, ctx.srv.humanToken, "POST", `/api/v1/towers/${otherTower}/flights`, {
			callsign: "owl-1", title: "owl-1", charter: "work",
			repo: { key: `${ctx.repo}-other`, label: "repo", main: `${ctx.repo}-other`, folder: null },
			effort: "med", terminal: "t9", launched: Date.now(),
			copy: { kind: "full", path: `${ctx.wt}-other`, branch: "wt/owl-1", base: "main" },
		});
		expect(otherFl.status).toBe(201);
		const otherTowerPilot = (await mintTokenFile(ctx.srv, {
			role: "pilot", tower_id: otherTower, flight_id: otherFl.body.id,
		})).token;
		expect((await api(ctx.srv, otherTowerPilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "drop", id: "b", reason: "cross-tower" },
		})).status).toBe(403);

		// Put plan on hold (holds = 1), then verify all 5 amendments are refused 409 with no stored or SSE change.
		const held = await api<Plan>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, {
			by: "pilot", act: { op: "objective", objectives: ["Smaller"], reason: "scope" },
		});
		expect(held.status).toBe(200);
		expect(held.body.state).toBe("held");
		expect(held.body.holds).toBe(1);

		const sseAbort = new AbortController();
		const sse = await fetch(`${ctx.srv.url}/api/v1/events`, {
			headers: { authorization: `Bearer ${ctx.ctrl}` },
			signal: sseAbort.signal,
		});
		expect(sse.status).toBe(200);
		const reader = sse.body!.getReader();
		const before = (await api<Plan>(ctx.srv, ctx.ctrl, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`)).body;
		for (const act of [
			{ op: "criteria", id: "b", criteria: ["x"], reason: "r" },
			{ op: "objective", objectives: ["y"], reason: "r" },
			{ op: "add", step: { id: "c", kind: "build", goal: "C", criteria: ["ok"] }, reason: "r" },
			{ op: "move", id: "b", after: "a", reason: "r" },
			{ op: "drop", id: "b", reason: "r" },
		]) {
			expect((await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/act`, { by: "pilot", act })).status).toBe(409);
		}
		const after = (await api<Plan>(ctx.srv, ctx.ctrl, "GET", `/api/v1/plans/by-flight/${ctx.flightId}`)).body;
		expect(after).toEqual(before);
		let sseText = "";
		const deadline = Date.now() + 150;
		while (Date.now() < deadline) {
			const chunk = await Promise.race([
				reader.read().then(r => (r.done ? null : new TextDecoder().decode(r.value))),
				new Promise<null>(r => setTimeout(() => r(null), Math.max(10, deadline - Date.now()))),
			]);
			if (chunk === null) break;
			sseText += chunk;
		}
		sseAbort.abort();
		reader.cancel().catch(() => {});
		expect(sseText).not.toContain("plan_updated");

		// Stop the plan, then file a new plan for the same flight -> carries forward holds = 1.
		expect((await api(ctx.srv, ctx.srv.humanToken, "POST", `/api/v1/plans/${planId}/act`, {
			by: "person", act: { op: "stop", reason: "restart fresh" },
		})).status).toBe(200);
		const second = await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Second try"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		});
		expect(second.status).toBe(201);
		expect(second.body.holds).toBe(1);
	});

	test("GET /api/v1/plans/{plan_id} and /steps/{step_id} enforce scope, redact check paths for pilot, and remove /items/{item_id}", async () => {
		let finishChecker!: () => void;
		const ctx = await setupFlight(({ resultFile, finish }) => {
			finishChecker = () => {
				fs.writeFileSync(resultFile, JSON.stringify({ summary: "ok", items: [] }));
				finish(0);
			};
		});
		const jayFl = await api<{ id: string }>(ctx.srv, ctx.ctrl, "POST", `/api/v1/towers/${ctx.towerId}/flights`, {
			callsign: "jay-2", title: "jay-2", charter: "work",
			repo: { key: ctx.repo, label: "repo", main: ctx.repo, folder: null },
			effort: "med", terminal: "t2", launched: Date.now(),
			copy: { kind: "full", path: `${ctx.wt}-jay`, branch: "wt/jay-2", base: "main" },
		});
		expect(jayFl.status).toBe(201);
		const otherTower = (await api<{ id: string }>(ctx.srv, ctx.srv.humanToken, "POST", "/api/v1/towers", {
			place_key: `${ctx.repo}-other`, folder: `${ctx.repo}-other`,
		})).body.id;
		const otherPilot = (await mintTokenFile(ctx.srv, {
			role: "pilot", tower_id: ctx.towerId, flight_id: jayFl.body.id,
		})).token;
		const otherCtrl = (await mintTokenFile(ctx.srv, {
			role: "controller", tower_id: otherTower, flight_id: null,
		})).token;

		const planId = (await api<Plan>(ctx.srv, ctx.pilot, "POST", "/api/v1/plans/flight", {
			flight_id: ctx.flightId, base: "main", objectives: ["Ship"], tickets: [],
			steps: [{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] }],
		})).body.id;
		await api(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/start`, {});
		const endP = api<EndRes>(ctx.srv, ctx.pilot, "POST", `/api/v1/plans/${planId}/steps/build/end`, { result: "done" });

		let ctrlPlan = await api<Plan>(ctx.srv, ctx.ctrl, "GET", `/api/v1/plans/${planId}`);
		while (!ctrlPlan.body.steps[0]?.check_state?.result_file) {
			await Bun.sleep(15); // waiting for live server to record checker state
			ctrlPlan = await api<Plan>(ctx.srv, ctx.ctrl, "GET", `/api/v1/plans/${planId}`);
		}

		for (const [label, tok] of [["human", ctx.srv.humanToken], ["controller", ctx.ctrl]] as const) {
			const planRes = await api<Plan>(ctx.srv, tok, "GET", `/api/v1/plans/${planId}`);
			expect(planRes.status, `${label} plan`).toBe(200);
			expect(planRes.body.steps[0]!.check_state?.result_file, `${label} plan result_file`).toContain("plan-checks");
			expect(planRes.body.steps[0]!.patch?.file, `${label} plan patch`).toContain("plan-checks");

			const stepRes = await api<Plan["steps"][number]>(ctx.srv, tok, "GET", `/api/v1/plans/${planId}/steps/build`);
			expect(stepRes.status, `${label} step`).toBe(200);
			expect(stepRes.body.id, `${label} step id`).toBe("build");
			expect(stepRes.body.check_state?.result_file, `${label} step result_file`).toContain("plan-checks");
			expect(stepRes.body.patch?.file, `${label} step patch`).toContain("plan-checks");
		}

		const pilotPlan = await api<Plan>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/${planId}`);
		expect(pilotPlan.status).toBe(200);
		expect(pilotPlan.body.steps[0]!.check_state?.result_file).toBeUndefined();
		expect(pilotPlan.body.steps[0]!.patch?.file).toBeUndefined();
		expect(JSON.stringify(pilotPlan.body)).not.toContain("plan-checks");

		const pilotStep = await api<Plan["steps"][number]>(ctx.srv, ctx.pilot, "GET", `/api/v1/plans/${planId}/steps/build`);
		expect(pilotStep.status).toBe(200);
		expect(pilotStep.body.check_state?.result_file).toBeUndefined();
		expect(pilotStep.body.patch?.file).toBeUndefined();
		expect(JSON.stringify(pilotStep.body)).not.toContain("plan-checks");

		for (const [label, tok] of [["other pilot", otherPilot], ["other controller", otherCtrl]] as const) {
			expect((await api(ctx.srv, tok, "GET", `/api/v1/plans/${planId}`)).status, `${label} plan`).toBe(403);
			expect((await api(ctx.srv, tok, "GET", `/api/v1/plans/${planId}/steps/build`)).status, `${label} step`).toBe(403);
		}
		expect((await api(ctx.srv, ctx.ctrl, "GET", "/api/v1/plans/999999")).status).toBe(404);
		expect((await api(ctx.srv, ctx.ctrl, "GET", `/api/v1/plans/${planId}/steps/nope`)).status).toBe(404);
		expect((await api(ctx.srv, ctx.ctrl, "GET", "/api/v1/plans/999999/steps/build")).status).toBe(404);

		const oldItemRoute = await fetch(`${ctx.srv.url}/api/v1/plans/${planId}/steps/build/items/B1`, {
			headers: { authorization: `Bearer ${ctx.pilot}` },
		});
		expect(oldItemRoute.status).toBe(404);

		finishChecker();
		expect((await endP).status).toBe(200);
	});
});
