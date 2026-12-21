import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { testServerEnv } from "../../testing/server.ts";

type Plan = components["schemas"]["Plan"];
type ErrorResponse = components["schemas"]["ErrorResponse"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];
type NewPlanStep = components["schemas"]["NewPlanStep"];
type PlanActRequest = components["schemas"]["PlanActRequest"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];

afterEach(async () => {
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup: process may already have exited.
		}
	}
	while (temps.length) {
		fs.rmSync(temps.pop()!, { recursive: true, force: true });
	}
});

function mkHome(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-plans-gaps-"));
	temps.push(dir);
	return dir;
}

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

async function startServer(home: string) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
	const proc = Bun.spawn([BIN, "serve"], {
		env: testServerEnv(home),
		stdout: "pipe",
		stderr: "pipe",
	});
	procs.push(proc);
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				try {
					if ((await fetch(`${url}/api/v1/health`)).ok) {
						const human = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, human };
					}
				} catch {
					// Wait for socket and bootstrap token file.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20); // Poll subprocess startup until server.url and /health respond.
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

async function mintRole(url: string, human: string, body: Record<string, unknown>): Promise<string> {
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: { ...bearer(human), "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(201);
	const data = (await res.json()) as MintTokenResponse;
	return fs.readFileSync(data.token_file, "utf8").trim();
}

async function registerPilotSession(url: string, towerId: string, pilot: string, ompSessionId: string) {
	const key = `${towerId}/f1@term-f1`;
	const reg = await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
		method: "POST",
		headers: { ...bearer(pilot), "content-type": "application/json" },
		body: JSON.stringify({ key, terminal: "term-f1" }),
	});
	expect(reg.status).toBe(201);
	const upd = await fetch(`${url}/api/v1/towers/${towerId}/sessions/${encodeURIComponent(key)}`, {
		method: "PATCH",
		headers: { ...bearer(pilot), "content-type": "application/json" },
		body: JSON.stringify({ terminal: "term-f1", omp_session_id: ompSessionId }),
	});
	expect(upd.status).toBe(200);
}

async function setupWorld() {
	const { url, human } = await startServer(mkHome());
	const towerRes = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: { ...bearer(human), "content-type": "application/json" },
		body: JSON.stringify({ place_key: "/work/r-t1", place_path: "/work/r-t1" }),
	});
	expect(towerRes.status).toBe(201);
	const { id: t1 } = (await towerRes.json()) as { id: string };
	const pilot1 = await mintRole(url, human, { role: "pilot", tower_id: t1, flight_id: "f1", terminal_key: "term-f1" });
	const ctrl1 = await mintRole(url, human, { role: "controller", tower_id: t1, terminal_key: "term-c1" });
	await registerPilotSession(url, t1, pilot1, "sess-1");
	return { url, human, pilot1, ctrl1 };
}

const defaultSteps = (): NewPlanStep[] => [
	{ id: "design", kind: "design", goal: "Design it", criteria: ["design approved"] },
	{ id: "build", kind: "build", goal: "Build it", criteria: ["tests pass"] },
	{ id: "review", kind: "review", goal: "Review it", criteria: [] },
];

async function filePlan(url: string, token: string, overrides: Record<string, unknown> = {}): Promise<Plan> {
	const res = await fetch(`${url}/api/v1/plans`, {
		method: "POST",
		headers: { ...bearer(token), "content-type": "application/json" },
		body: JSON.stringify({
			omp_session_id: "sess-1",
			base: "main",
			objectives: ["Ship plans"],
			tickets: [10],
			steps: defaultSteps(),
			...overrides,
		}),
	});
	expect(res.status).toBe(201);
	return (await res.json()) as Plan;
}

async function postAct(url: string, token: string, planId: number, req: PlanActRequest) {
	return fetch(`${url}/api/v1/plans/${planId}/act`, {
		method: "POST",
		headers: { ...bearer(token), "content-type": "application/json" },
		body: JSON.stringify(req),
	});
}

async function actOk(url: string, token: string, planId: number, req: PlanActRequest): Promise<Plan> {
	const res = await postAct(url, token, planId, req);
	expect(res.status).toBe(200);
	return (await res.json()) as Plan;
}

async function getPlanById(url: string, token: string, planId: number): Promise<Plan> {
	const res = await fetch(`${url}/api/v1/plans/${planId}`, { headers: bearer(token) });
	expect(res.status).toBe(200);
	return (await res.json()) as Plan;
}

describe("flight plans store and rule gap coverage", () => {
	test("duplicate and competing answers to the same hold apply once and reject the second with 409 leaving plan and log unchanged", async () => {
		const { url, pilot1, ctrl1 } = await setupWorld();
		const filed = await filePlan(url, pilot1);
		const held = await actOk(url, pilot1, filed.id, {
			by: "pilot",
			act: { op: "objective", objectives: ["Updated goal"], reason: "scope narrowed" },
		});
		expect(held.state).toBe("held");
		expect(held.holds).toBe(1);

		const [r1, r2] = await Promise.all([
			postAct(url, ctrl1, filed.id, {
				by: "controller",
				act: { op: "answer", action: "approve", words: "approved first", holds: 1 },
			}),
			postAct(url, ctrl1, filed.id, {
				by: "controller",
				act: { op: "answer", action: "refuse", words: "refused second", holds: 1 },
			}),
		]);
		expect([r1.status, r2.status].sort()).toEqual([200, 409]);

		const winnerRes = r1.status === 200 ? r1 : r2;
		const loserRes = r1.status === 409 ? r1 : r2;
		const winnerPlan = (await winnerRes.json()) as Plan;
		const loserErr = (await loserRes.json()) as ErrorResponse;
		expect(loserErr.error).toBe("conflict");
		expect(loserErr.message).toBe("the plan is not held");

		const duplicateRes = await postAct(url, ctrl1, filed.id, {
			by: "controller",
			act: { op: "answer", action: "approve", words: "late duplicate", holds: 1 },
		});
		expect(duplicateRes.status).toBe(409);
		expect(((await duplicateRes.json()) as ErrorResponse).message).toBe("the plan is not held");

		const reread = await getPlanById(url, pilot1, filed.id);
		expect(reread).toEqual(winnerPlan);
		const answerEntries = reread.log.filter(e => e.what === "approved" || e.what === "refused");
		expect(answerEntries).toHaveLength(1);
	});

	test("whole filed document readback by session preserves objectives, tickets, base, planned steps, and log[0]", async () => {
		const { url, pilot1 } = await setupWorld();
		const filed = await filePlan(url, pilot1, {
			base: "release/v2",
			objectives: ["  Deliver the first objective\nsecond line  ", "Deliver the second objective"],
			tickets: [7, 12],
			steps: [
				{ id: "spec", kind: "spec", goal: "Write contract", criteria: ["contract reviewed"] },
				{ id: "build", kind: "build", goal: "Implement contract", criteria: ["unit tests pass"] },
				{ id: "review", kind: "review", goal: "Final check", criteria: [] },
			],
		});

		const res = await fetch(`${url}/api/v1/plans/by-session/sess-1`, { headers: bearer(pilot1) });
		expect(res.status).toBe(200);
		const doc = (await res.json()) as Plan;

		expect(doc.id).toBe(filed.id);
		expect(doc.omp_session_id).toBe("sess-1");
		expect(doc.state).toBe("active");
		expect(doc.base).toBe("release/v2");
		expect(doc.objectives).toEqual(["  Deliver the first objective\nsecond line  ", "Deliver the second objective"]);
		expect(doc.tickets).toEqual([7, 12]);
		expect(doc.holds).toBe(0);
		expect(doc.hold).toBeNull();
		expect(doc.closed).toBeNull();
		expect(doc.ended).toBeNull();

		expect(doc.steps.map(s => s.id)).toEqual(["spec", "build", "review"]);
		for (const step of doc.steps) {
			expect(step.state).toBe("planned");
			expect(step.fails).toBe(0);
			expect(step.checks).toEqual([]);
			expect(step.started).toBeNull();
			expect(step.finished).toBeNull();
			expect(step.result).toBeNull();
			expect(step.dropped).toBeNull();
		}

		expect(doc.log).toHaveLength(1);
		expect(doc.log[0]).toEqual({
			seq: 1,
			at: filed.filed,
			who: "pilot",
			what: "filed",
			step: null,
			text: "Deliver the first objective",
		});
		expect(doc.log[0].at).toBeGreaterThan(0);
	});

	test("spec step opens a check on end, planned last-step drop completes the plan, and move/add with no open step default to front of planned steps", async () => {
		const { url, pilot1 } = await setupWorld();
		const plan = await filePlan(url, pilot1, {
			steps: [
				{ id: "spec", kind: "spec", goal: "Write spec", criteria: ["spec verified"] },
				{ id: "build-a", kind: "build", goal: "First build", criteria: ["a passes"] },
				{ id: "build-b", kind: "build", goal: "Second build", criteria: ["b passes"] },
				{ id: "review-1", kind: "review", goal: "Primary review", criteria: [] },
				{ id: "review-2", kind: "review", goal: "Follow-up review", criteria: [] },
			],
		});

		// spec step kind opens a check when ended.
		await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "spec" } });
		const checking = await actOk(url, pilot1, plan.id, {
			by: "pilot",
			act: { op: "end", id: "spec", result: "spec written", commits: [] },
		});
		expect(checking.steps[0].state).toBe("checking");
		expect(checking.steps[0].checks).toHaveLength(1);
		expect(checking.steps[0].checks[0].n).toBe(1);
		expect(checking.steps[0].checks[0].verdict).toBeNull();

		const afterSpecPass = await actOk(url, pilot1, plan.id, {
			by: "checker",
			act: {
				op: "verdict",
				id: "spec",
				n: 1,
				verdict: "pass",
				explanation: "spec matches requirements",
				findings: [],
				corrections: [],
				commands: [],
				checker: "c1",
			},
		});
		expect(afterSpecPass.steps[0].state).toBe("completed");

		// With no open step (spec is completed), move and add without `after` default to front of planned steps.
		const moved = await actOk(url, pilot1, plan.id, {
			by: "pilot",
			act: { op: "move", id: "build-b", reason: "run second build first" },
		});
		expect(moved.steps.map(s => s.id)).toEqual(["spec", "build-b", "build-a", "review-1", "review-2"]);

		const added = await actOk(url, pilot1, plan.id, {
			by: "pilot",
			act: {
				op: "add",
				step: { id: "research", kind: "research", goal: "Check edge cases", criteria: [] },
				reason: "investigate before build",
			},
		});
		expect(added.steps.map(s => s.id)).toEqual(["spec", "research", "build-b", "build-a", "review-1", "review-2"]);

		// Drop middle planned steps, complete review-1, then drop the remaining planned last step review-2 -> plan completes.
		for (const id of ["research", "build-b", "build-a"]) {
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "drop", id, reason: "not needed" } });
		}
		await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "review-1" } });
		const beforeLastDrop = await actOk(url, pilot1, plan.id, {
			by: "pilot",
			act: { op: "end", id: "review-1", result: "reviewed", commits: [] },
		});
		expect(beforeLastDrop.state).toBe("active");

		const completed = await actOk(url, pilot1, plan.id, {
			by: "pilot",
			act: { op: "drop", id: "review-2", reason: "covered in primary review" },
		});
		expect(completed.state).toBe("complete");
		expect(completed.closed).toBeGreaterThan(0);
		expect(completed.steps.find(s => s.id === "review-2")?.state).toBe("dropped");
		expect(completed.log.at(-1)?.what).toBe("completed");
	});

	test("guardrails keep dropped IDs reserved, enforce open floor on dropped anchors, and reject invalid drops, criteria, and ended acts", async () => {
		const { url, human, pilot1 } = await setupWorld();
		const plan = await filePlan(url, pilot1, {
			steps: [
				{ id: "research", kind: "research", goal: "Explore", criteria: [] },
				{ id: "extra", kind: "build", goal: "Optional build", criteria: ["extra passes"] },
				{ id: "build", kind: "build", goal: "Core build", criteria: ["core passes"] },
				{ id: "review-1", kind: "review", goal: "First review", criteria: [] },
				{ id: "review-2", kind: "review", goal: "Second review", criteria: [] },
			],
		});

		// Complete research so we have a completed step for criteria checks.
		await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "research" } });
		await actOk(url, pilot1, plan.id, {
			by: "pilot",
			act: { op: "end", id: "research", result: "done", commits: [] },
		});

		// Drop planned step `extra`: its ID stays reserved against reuse.
		await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "drop", id: "extra", reason: "folded into core" } });
		const reuseId = await postAct(url, pilot1, plan.id, {
			by: "pilot",
			act: {
				op: "add",
				step: { id: "extra", kind: "build", goal: "Reused id", criteria: ["x"] },
				after: "build",
				reason: "try reusing dropped id",
			},
		});
		expect(reuseId.status).toBe(409);
		expect(((await reuseId.json()) as ErrorResponse).message).toContain('step id "extra" repeats');

		// Emptying criteria on a planned checked step is refused with 400; criteria on completed or dropped steps is refused with 409.
		for (const emptyCriteria of [[], ["   \t\n  "]]) {
			const emptyRes = await postAct(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "criteria", id: "build", criteria: emptyCriteria, reason: "clear criteria" },
			});
			expect(emptyRes.status).toBe(400);
			expect(((await emptyRes.json()) as ErrorResponse).message).toContain("is checked: it keeps at least one criterion");
		}

		const critCompleted = await postAct(url, pilot1, plan.id, {
			by: "pilot",
			act: { op: "criteria", id: "research", criteria: ["new"], reason: "too late" },
		});
		expect(critCompleted.status).toBe(409);
		expect(((await critCompleted.json()) as ErrorResponse).message).toContain("is completed and stays in the plan");

		const critDropped = await postAct(url, pilot1, plan.id, {
			by: "pilot",
			act: { op: "criteria", id: "extra", criteria: ["new"], reason: "already dropped" },
		});
		expect(critDropped.status).toBe(409);
		expect(((await critDropped.json()) as ErrorResponse).message).toContain("is dropped already");

		// Open `build` (index 2): adding after dropped anchor `extra` (index 1, below open floor) is refused with 409.
		await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "build" } });
		const belowFloor = await postAct(url, pilot1, plan.id, {
			by: "pilot",
			act: {
				op: "add",
				step: { id: "build-late", kind: "build", goal: "Late", criteria: ["ok"] },
				after: "extra",
				reason: "try below open floor",
			},
		});
		expect(belowFloor.status).toBe(409);
		expect(((await belowFloor.json()) as ErrorResponse).message).toContain("goes after build or later");

		// Drop trailing `review-2`; trailing dropped review does NOT satisfy ends-in-review for dropping `review-1` or adding after `review-1`.
		await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "drop", id: "review-2", reason: "redundant" } });
		const dropPenultimateReview = await postAct(url, pilot1, plan.id, {
			by: "pilot",
			act: { op: "drop", id: "review-1", reason: "try relying on dropped review-2" },
		});
		expect(dropPenultimateReview.status).toBe(409);
		expect(((await dropPenultimateReview.json()) as ErrorResponse).message).toContain("a plan ends with a review");

		const addBeforeDroppedReview = await postAct(url, pilot1, plan.id, {
			by: "pilot",
			act: {
				op: "add",
				step: { id: "build-tail", kind: "build", goal: "Tail build", criteria: ["ok"] },
				after: "review-1",
				reason: "try hiding behind dropped review-2",
			},
		});
		expect(addBeforeDroppedReview.status).toBe(409);
		expect(((await addBeforeDroppedReview.json()) as ErrorResponse).message).toContain("a plan ends with a review");

		// Complete `build` and start `review-1` (open last review): cannot open a drop request.
		await actOk(url, pilot1, plan.id, {
			by: "pilot",
			act: { op: "end", id: "build", result: "built", commits: ["c1"] },
		});
		await actOk(url, pilot1, plan.id, {
			by: "checker",
			act: {
				op: "verdict",
				id: "build",
				n: 1,
				verdict: "pass",
				explanation: "ok",
				findings: [],
				corrections: [],
				commands: [],
				checker: "c1",
			},
		});
		await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "review-1" } });

		const dropOpenLastReview = await postAct(url, pilot1, plan.id, {
			by: "pilot",
			act: { op: "drop", id: "review-1", reason: "skip last review" },
		});
		expect(dropOpenLastReview.status).toBe(409);
		expect(((await dropOpenLastReview.json()) as ErrorResponse).message).toContain("a plan ends with a review");
		expect((await getPlanById(url, pilot1, plan.id)).state).toBe("active");

		// Stopping the plan records the stop reason and subsequent acts fail with 409 including that reason.
		await actOk(url, human, plan.id, {
			by: "person",
			act: { op: "stop", reason: "superseded by new direction" },
		});
		const afterStop = await postAct(url, pilot1, plan.id, {
			by: "pilot",
			act: { op: "end", id: "review-1", result: "done", commits: [] },
		});
		expect(afterStop.status).toBe(409);
		const stopErr = (await afterStop.json()) as ErrorResponse;
		expect(stopErr.message).toContain("person");
		expect(stopErr.message).toContain("superseded by new direction");
	});

	test("cannot request dropping the final open step when all other steps are dropped", async () => {
		const { url, pilot1 } = await setupWorld();
		const plan = await filePlan(url, pilot1, {
			steps: [
				{ id: "research", kind: "research", goal: "Explore", criteria: [] },
				{ id: "review", kind: "review", goal: "Review", criteria: [] },
			],
		});

		await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "drop", id: "research", reason: "not needed" } });
		await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "review" } });

		const dropFinal = await postAct(url, pilot1, plan.id, {
			by: "pilot",
			act: { op: "drop", id: "review", reason: "nothing left" },
		});
		expect(dropFinal.status).toBe(409);
		expect(((await dropFinal.json()) as ErrorResponse).message).toContain(
			"the plan needs a step left: a person stops a plan with /flightplan stop",
		);
		const reread = await getPlanById(url, pilot1, plan.id);
		expect(reread.state).toBe("active");
		expect(reread.hold).toBeNull();
	});
});
