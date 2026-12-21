import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";
import type { components } from "../../client/schema.d.ts";

type Plan = components["schemas"]["Plan"];
type ErrorResponse = components["schemas"]["ErrorResponse"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];
type ServerEvent = components["schemas"]["ServerEvent"];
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
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-plans-"));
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

async function openSse(url: string, headers: Record<string, string>) {
	const ac = new AbortController();
	const res = await fetch(url, { headers, signal: ac.signal });
	expect(res.status).toBe(200);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";

	async function nextEvent(timeoutMs = 1500): Promise<{ event?: string; data?: ServerEvent } | null> {
		const timer = setTimeout(() => ac.abort(), timeoutMs);
		try {
			while (true) {
				const sep = buf.indexOf("\n\n");
				if (sep !== -1) {
					const raw = buf.slice(0, sep);
					buf = buf.slice(sep + 2);
					if (!raw.trim() || raw.startsWith(":")) continue;
					let event: string | undefined;
					let data: ServerEvent | undefined;
					for (const line of raw.split("\n")) {
						if (line.startsWith("event:")) event = line.slice(6).trim();
						else if (line.startsWith("data:")) data = JSON.parse(line.slice(5).trim()) as ServerEvent;
					}
					return { event, data };
				}
				const { value, done } = await reader.read();
				if (done) return null;
				buf += dec.decode(value, { stream: true });
			}
		} catch (error) {
			if (ac.signal.aborted) return null;
			throw error;
		} finally {
			clearTimeout(timer);
		}
	}

	return {
		nextEvent,
		close: () => ac.abort(),
	};
}

const defaultSteps = (): NewPlanStep[] => [
	{ id: "design", kind: "design", goal: "Design it", criteria: ["design approved"] },
	{ id: "build", kind: "build", goal: "Build it", criteria: ["tests pass"] },
	{ id: "review", kind: "review", goal: "Review it", criteria: [] },
];

async function postPlan(url: string, token: string, overrides: Record<string, unknown> = {}) {
	return fetch(`${url}/api/v1/plans`, {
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
}

async function filePlan(url: string, token: string, overrides: Record<string, unknown> = {}): Promise<Plan> {
	const res = await postPlan(url, token, overrides);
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
	const pilot2 = await mintRole(url, human, { role: "pilot", tower_id: t1, flight_id: "f2", terminal_key: "term-f2" });
	const pilotNoFlightA = await mintRole(url, human, { role: "pilot", tower_id: t1, terminal_key: "term-nf-a" });
	const pilotNoFlightB = await mintRole(url, human, { role: "pilot", tower_id: t1, terminal_key: "term-nf-b" });
	const ctrl1 = await mintRole(url, human, { role: "controller", tower_id: t1, terminal_key: "term-c1" });
	const ctrl2 = await mintRole(url, human, { role: "controller", tower_id: "t2", terminal_key: "term-c2" });
	const pilotOtherTower = await mintRole(url, human, { role: "pilot", tower_id: "t2", flight_id: "f1", terminal_key: "term-t2-f1" });
	await registerPilotSession(url, t1, pilot1, "sess-1");
	return { url, t1, human, pilot1, pilot2, pilotNoFlightA, pilotNoFlightB, ctrl1, ctrl2, pilotOtherTower };
}

async function driveToFailedHold(url: string, pilot: string, planId: number, stepId = "design"): Promise<Plan> {
	await actOk(url, pilot, planId, { by: "pilot", act: { op: "start", id: stepId } });
	await actOk(url, pilot, planId, { by: "pilot", act: { op: "end", id: stepId, result: "try 1", commits: [] } });
	await actOk(url, pilot, planId, {
		by: "checker",
		act: {
			op: "verdict",
			id: stepId,
			n: 1,
			verdict: "fail",
			explanation: "fail 1",
			findings: [{ priority: "P1", title: "gap", evidence: "missing" }],
			corrections: [],
			commands: [],
			checker: "c1",
		},
	});
	await actOk(url, pilot, planId, { by: "pilot", act: { op: "end", id: stepId, result: "try 2", commits: [], answers: [{ disposition: "fixed" }] } });
	return actOk(url, pilot, planId, {
		by: "checker",
		act: {
			op: "verdict",
			id: stepId,
			n: 2,
			verdict: "fail",
			explanation: "fail 2",
			findings: [{ priority: "P1", title: "gap 2", evidence: "still missing" }],
			corrections: [],
			commands: [],
			checker: "c2",
		},
	});
}

function assertPlanInvariants(plan: Plan) {
	expect(plan.state === "held").toBe(plan.hold !== null && plan.hold !== undefined);
	if (plan.state === "complete") {
		expect(plan.ended).toBeNull();
		for (const s of plan.steps) expect(["completed", "dropped"]).toContain(s.state);
	}
	if (plan.state === "active") {
		for (const s of plan.steps) expect(s.fails).toBeLessThan(s.holds_at);
	}
	for (const s of plan.steps) expect(s.holds_at).toBeGreaterThanOrEqual(2);
}

describe("flight plans HTTP API", () => {
	describe("core invariants", () => {
		test("at most one active or held plan per session, and filing succeeds after stop with monotonic holds", async () => {
			const { url, human, pilot1, ctrl1 } = await setupWorld();
			const first = await filePlan(url, pilot1);
			expect(first.state).toBe("active");
			expect(first.holds).toBe(0);

			// Filing a second plan while active is refused with 409 naming the open plan.
			const dupActive = await postPlan(url, pilot1);
			expect(dupActive.status).toBe(409);
			expect(((await dupActive.json()) as ErrorResponse).message).toContain(`flight plan ${first.id} is open`);

			// Held plan also blocks filing and raises holds to 1.
			const held = await driveToFailedHold(url, pilot1, first.id);
			expect(held.state).toBe("held");
			expect(held.holds).toBe(1);
			expect(held.hold).toMatchObject({ reason: "failed", step: "design", text: "failed checks included a failing command, a P0/P1 finding, or no findings", value: null });
			expect(typeof held.hold?.since).toBe("number");
			expect(held.log.at(-1)).toMatchObject({ who: "checker", what: "held", step: "design", text: "fail 2" });
			const dupHeld = await postPlan(url, pilot1);
			expect(dupHeld.status).toBe(409);

			// Person stops plan; filing a new plan for the same session starts with holds = 1.
			const stopped = await actOk(url, human, first.id, { by: "person", act: { op: "stop", reason: "restart" } });
			expect(stopped.state).toBe("ended");
			expect(typeof stopped.closed).toBe("number");
			expect(stopped.ended).toEqual({ by: "person", reason: "restart" });
			expect(stopped.hold).toBeNull();
			expect(stopped.log.at(-1)).toMatchObject({ who: "person", what: "stopped", step: null, text: "restart" });
			const actEnded = await postAct(url, pilot1, first.id, { by: "pilot", act: { op: "start", id: "design" } });
			expect(actEnded.status).toBe(409);
			expect(((await actEnded.json()) as ErrorResponse).message).toContain("the plan was ended by person");
			const second = await filePlan(url, pilot1);
			expect(second.holds).toBe(1);

			// Holding the second plan produces holds = 2; a late answer for hold 1 is refused.
			const held2 = await driveToFailedHold(url, pilot1, second.id);
			expect(held2.holds).toBe(2);
			const stale = await postAct(url, ctrl1, second.id, {
				by: "controller",
				act: { op: "answer", action: "continue", words: "late", holds: 1 },
			});
			expect(stale.status).toBe(409);
			expect(((await stale.json()) as ErrorResponse).message).toContain("the hold changed");

			const resumed = await actOk(url, ctrl1, second.id, {
				by: "controller",
				act: { op: "answer", action: "continue", words: "try once more", holds: 2 },
			});
			expect(resumed.state).toBe("active");
			expect(resumed.hold).toBeNull();
			expect(resumed.steps[0]!.holds_at).toBe(3);
			assertPlanInvariants(resumed);
		});

		test("a held plan refuses every act except answer and stop, leaving stored state and SSE stream unchanged", async () => {
			const { url, human, pilot1 } = await setupWorld();
			const plan = await filePlan(url, pilot1);
			await driveToFailedHold(url, pilot1, plan.id);
			const before = (await (await fetch(`${url}/api/v1/plans/${plan.id}`, { headers: bearer(pilot1) })).json()) as Plan;
			const sse = await openSse(`${url}/api/v1/events`, bearer(human));
			try {
				const refusedActs: PlanActRequest[] = [
					{ by: "pilot", act: { op: "start", id: "design" } },
					{ by: "pilot", act: { op: "end", id: "design", result: "done", commits: [] } },
					{ by: "pilot", act: { op: "add", step: { id: "extra", kind: "research", goal: "x", criteria: [] }, reason: "r" } },
					{ by: "pilot", act: { op: "move", id: "build", reason: "r" } },
					{ by: "pilot", act: { op: "drop", id: "build", reason: "r" } },
					{ by: "pilot", act: { op: "criteria", id: "build", criteria: ["a"], reason: "r" } },
					{ by: "pilot", act: { op: "objective", objectives: ["new"], reason: "r" } },
					{ by: "checker", act: { op: "verdict", id: "design", n: 2, verdict: "pass", explanation: "ok", checker: "c" } },
				];
				for (const req of refusedActs) {
					const res = await postAct(url, pilot1, plan.id, req);
					expect(res.status, `op ${req.act.op}`).toBe(409);
				}
				const after = (await (await fetch(`${url}/api/v1/plans/${plan.id}`, { headers: bearer(pilot1) })).json()) as Plan;
				expect(after).toEqual(before);
				expect(await sse.nextEvent(250)).toBeNull();
			} finally {
				sse.close();
			}
		});

		test("invariants hold across multi-step orders spanning two plans of a session", async () => {
			const { url, human, pilot1, ctrl1 } = await setupWorld();
			// Plan 1: build fails twice -> held(1) -> continue -> drop ask -> held(2) -> refuse -> drop ask -> held(3) -> approve -> review -> complete
			const p1 = await filePlan(url, pilot1, {
				steps: [
					{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] },
					{ id: "review", kind: "review", goal: "Review", criteria: [] },
				],
			});
			assertPlanInvariants(p1);
			let cur = await actOk(url, pilot1, p1.id, { by: "pilot", act: { op: "start", id: "build", base_commit: "aaa111" } });
			assertPlanInvariants(cur);
			cur = await actOk(url, pilot1, p1.id, { by: "pilot", act: { op: "end", id: "build", result: "r1", commits: ["c1"] } });
			expect(cur.steps[0]!.checks[0]).toMatchObject({ n: 1, commits: ["c1"], verdict: null, findings: [], corrections: [], commands: [] });
			cur = await actOk(url, pilot1, p1.id, {
				by: "checker",
				act: { op: "verdict", id: "build", n: 1, verdict: "fail", explanation: "p2", findings: [{ priority: "P2", title: "nit", evidence: "x" }], commands: [{ command: "cargo test", exit_code: 0 }], checker: "v" },
			});
			expect(cur.steps[0]!.fails).toBe(0);
			assertPlanInvariants(cur);
			for (let n = 2; n <= 3; n++) {
				cur = await actOk(url, pilot1, p1.id, { by: "pilot", act: { op: "end", id: "build", result: `r${n}`, commits: [`c${n}`], answers: [{ disposition: "fixed" }] } });
				cur = await actOk(url, pilot1, p1.id, {
					by: "checker",
					act: { op: "verdict", id: "build", n, verdict: "fail", explanation: "broken", findings: [{ priority: "P1", title: "bug", evidence: "x" }], checker: "v" },
				});
				assertPlanInvariants(cur);
			}
			expect(cur.state).toBe("held");
			expect(cur.holds).toBe(1);
			cur = await actOk(url, ctrl1, p1.id, { by: "controller", act: { op: "answer", action: "continue", words: "go", holds: 1 } });
			expect(cur.steps[0]!.holds_at).toBe(3);
			assertPlanInvariants(cur);
			cur = await actOk(url, pilot1, p1.id, { by: "pilot", act: { op: "drop", id: "build", reason: "superseded" } });
			expect(cur.holds).toBe(2);
			cur = await actOk(url, ctrl1, p1.id, { by: "controller", act: { op: "answer", action: "refuse", words: "keep", holds: 2 } });
			assertPlanInvariants(cur);
			cur = await actOk(url, pilot1, p1.id, { by: "pilot", act: { op: "drop", id: "build", reason: "really drop" } });
			expect(cur.holds).toBe(3);
			cur = await actOk(url, ctrl1, p1.id, { by: "controller", act: { op: "answer", action: "approve", words: "", holds: 3 } });
			expect(cur.steps[0]!.state).toBe("dropped");
			assertPlanInvariants(cur);
			cur = await actOk(url, pilot1, p1.id, { by: "pilot", act: { op: "start", id: "review" } });
			cur = await actOk(url, pilot1, p1.id, { by: "pilot", act: { op: "end", id: "review", result: "lgtm" } });
			expect(cur.state).toBe("complete");
			assertPlanInvariants(cur);

			// Plan 2 starts with holds = 3 and can be stopped.
			const p2 = await filePlan(url, pilot1);
			expect(p2.holds).toBe(3);
			assertPlanInvariants(p2);
			const ended = await actOk(url, human, p2.id, { by: "person", act: { op: "stop", reason: "done" } });
			expect(ended.state).toBe("ended");
			assertPlanInvariants(ended);
		});
	});

	describe("filing, reading, and validation", () => {
		test("filing trims blank objectives/criteria, accepts empty base, and sets headline in log[0]", async () => {
			const { url, pilot1 } = await setupWorld();
			const plan = await filePlan(url, pilot1, {
				base: "",
				objectives: ["Ship   the\tfeature\nsecond line", "   "],
				steps: [
					{ id: "build", kind: "build", goal: "Build", criteria: ["passes", "  "] },
					{ id: "review", kind: "review", goal: "Review", criteria: [] },
				],
			});
			expect(plan.base).toBe("");
			expect(plan.objectives).toEqual(["Ship   the\tfeature\nsecond line"]);
			expect(plan.steps[0]!.criteria).toEqual(["passes"]);
			expect(plan.steps[0]!.holds_at).toBe(2);
			expect(plan.steps[0]!.base_commit_at_start).toBeNull();
			expect(plan.log).toHaveLength(1);
			expect(plan.log[0]).toMatchObject({ seq: 1, who: "pilot", what: "filed", step: null, text: "Ship the feature" });
		});

		test.each([
			["blank omp_session_id", { omp_session_id: "   " }],
			["empty objectives", { objectives: [] }],
			["all-blank objectives", { objectives: [" ", "\t"] }],
			["fewer than two steps", { steps: [{ id: "review", kind: "review", goal: "r", criteria: [] }] }],
			["does not end with review", { steps: [{ id: "design", kind: "design", goal: "d", criteria: ["c"] }, { id: "build", kind: "build", goal: "b", criteria: ["c"] }] }],
			["duplicate step id", { steps: [{ id: "x", kind: "build", goal: "b", criteria: ["c"] }, { id: "x", kind: "review", goal: "r", criteria: [] }] }],
			["invalid step id with uppercase", { steps: [{ id: "Build", kind: "build", goal: "b", criteria: ["c"] }, { id: "review", kind: "review", goal: "r", criteria: [] }] }],
			["invalid step id starting with hyphen", { steps: [{ id: "-b", kind: "build", goal: "b", criteria: ["c"] }, { id: "review", kind: "review", goal: "r", criteria: [] }] }],
			["blank step goal", { steps: [{ id: "build", kind: "build", goal: "   ", criteria: ["c"] }, { id: "review", kind: "review", goal: "r", criteria: [] }] }],
			["objective over 4000 chars", { objectives: ["a".repeat(4001)] }],
			["criterion over 4000 chars", { steps: [{ id: "build", kind: "build", goal: "b", criteria: ["a".repeat(4001)] }, { id: "review", kind: "review", goal: "r", criteria: [] }] }],
			["step id over 4000 chars", { steps: [{ id: "a".repeat(4001), kind: "build", goal: "b", criteria: ["c"] }, { id: "review", kind: "review", goal: "r", criteria: [] }] }],
		])("filing rejects %s with 400", async (_label, overrides) => {
			const { url, pilot1 } = await setupWorld();
			const res = await postPlan(url, pilot1, overrides);
			expect(res.status).toBe(400);
		});

		test("human may file with explicit id >= 1; id <= 0 returns 400; duplicate id returns 409; pilot explicit id returns 403", async () => {
			const { url, human, pilot1 } = await setupWorld();
			const created = await filePlan(url, human, { id: 42, omp_session_id: "imp-1" });
			expect(created.id).toBe(42);

			expect((await postPlan(url, human, { id: 0, omp_session_id: "imp-2" })).status).toBe(400);
			expect((await postPlan(url, human, { id: -5, omp_session_id: "imp-3" })).status).toBe(400);
			expect((await postPlan(url, human, { id: Number.MAX_SAFE_INTEGER + 1, omp_session_id: "imp-big" })).status).toBe(400);
			expect((await postPlan(url, human, { id: 42, omp_session_id: "imp-4" })).status).toBe(409);
			expect((await postPlan(url, pilot1, { id: 99, omp_session_id: "imp-5" })).status).toBe(403);
		});

		test("get by id and get by session return open else newest and 404 when absent", async () => {
			const { url, human, pilot1 } = await setupWorld();
			expect((await fetch(`${url}/api/v1/plans/999`, { headers: bearer(pilot1) })).status).toBe(404);
			expect((await fetch(`${url}/api/v1/plans/by-session/missing`, { headers: bearer(pilot1) })).status).toBe(404);
			expect((await postAct(url, pilot1, 999, { by: "pilot", act: { op: "start", id: "build" } })).status).toBe(404);

			const p1 = await filePlan(url, pilot1);
			await actOk(url, human, p1.id, { by: "person", act: { op: "stop", reason: "old" } });
			const p2 = await filePlan(url, pilot1);

			const byId = await fetch(`${url}/api/v1/plans/${p1.id}`, { headers: bearer(pilot1) });
			expect(byId.status).toBe(200);
			expect(((await byId.json()) as Plan).id).toBe(p1.id);

			const bySessOpen = await fetch(`${url}/api/v1/plans/by-session/sess-1`, { headers: bearer(pilot1) });
			expect(bySessOpen.status).toBe(200);
			expect(((await bySessOpen.json()) as Plan).id).toBe(p2.id);

			await actOk(url, human, p2.id, { by: "person", act: { op: "stop", reason: "also done" } });
			const bySessNewest = await fetch(`${url}/api/v1/plans/by-session/sess-1`, { headers: bearer(pilot1) });
			expect(bySessNewest.status).toBe(200);
			expect(((await bySessNewest.json()) as Plan).id).toBe(p2.id);
		});
	});

	describe("fault fixes: blank optionals, base_commit_at_start, and verdict try consumption", () => {
		test("blank optional fields are treated as omitted and do not refuse valid steps", async () => {
			const { url, pilot1 } = await setupWorld();
			const plan = await filePlan(url, pilot1);

			// Blank spec and base_commit on design step are ignored instead of refusing.
			let cur = await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "start", id: "design", spec: "   ", base_commit: "  " },
			});
			expect(cur.steps[0]!.spec).toBeNull();
			expect(cur.steps[0]!.base_commit_at_start).toBeNull();

			// Blank after on add places right after the open step (design).
			cur = await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "add", step: { id: "notes", kind: "research", goal: "Notes", criteria: [] }, after: "   ", reason: "extra" },
			});
			expect(cur.steps.map(s => s.id)).toEqual(["design", "notes", "build", "review"]);

			// Blank after on move places right after the open step (design).
			cur = await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "move", id: "build", after: "", reason: "build before notes" },
			});
			expect(cur.steps.map(s => s.id)).toEqual(["design", "build", "notes", "review"]);

			// Blank commits on design end are filtered out as empty.
			cur = await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "end", id: "design", result: "designed", commits: ["", "   "] },
			});
			expect(cur.steps[0]!.checks[0]!.commits).toEqual([]);

			// Blank checker on verdict becomes null; blank corrections are filtered.
			cur = await actOk(url, pilot1, plan.id, {
				by: "checker",
				act: { op: "verdict", id: "design", n: 1, verdict: "pass", explanation: "ok", corrections: ["fix typo", "  "], checker: "   " },
			});
			expect(cur.steps[0]!.checks[0]!.checker).toBeNull();
			expect(cur.steps[0]!.checks[0]!.corrections).toEqual(["fix typo"]);

			// Blank base_commit on build start becomes null; blank commits on build end are filtered to empty (400).
			cur = await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "build", base_commit: "   " } });
			expect(cur.steps[1]!.base_commit_at_start).toBeNull();
			const badBuildEnd = await postAct(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "end", id: "build", result: "built", commits: ["  "] },
			});
			expect(badBuildEnd.status).toBe(400);
		});

		test("starting a build step records base_commit_at_start and idempotent re-start writes nothing and emits no event", async () => {
			const { url, human, pilot1 } = await setupWorld();
			const sse = await openSse(`${url}/api/v1/events`, bearer(human));
			try {
				const plan = await filePlan(url, pilot1, {
					steps: [
						{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] },
						{ id: "review", kind: "review", goal: "Review", criteria: [] },
					],
				});
				const ev1 = await sse.nextEvent();
				expect(ev1?.event).toBe("plan_updated");

				const started = await actOk(url, pilot1, plan.id, {
					by: "pilot",
					act: { op: "start", id: "build", spec: "spec.md", base_commit: "deadbeef123" },
				});
				expect(started.steps[0]!.state).toBe("open");
				expect(typeof started.steps[0]!.started).toBe("number");
				expect(started.steps[0]!.base_commit_at_start).toBe("deadbeef123");
				expect(started.steps[0]!.spec).toBe("spec.md");
				expect(started.log.at(-1)).toMatchObject({ who: "pilot", what: "started", step: "build", text: "spec.md" });
				const ev2 = await sse.nextEvent();
				expect(ev2?.event).toBe("plan_updated");
				expect(ev2?.data?.data).toEqual({ plan_id: plan.id, omp_session_id: "sess-1", state: "active", holds: 0 });
				// Idempotent re-start preserves original fields and emits no SSE event.
				const restarted = await actOk(url, pilot1, plan.id, {
					by: "pilot",
					act: { op: "start", id: "build", spec: "other.md", base_commit: "other" },
				});
				expect(restarted.steps[0]!.started).toBe(started.steps[0]!.started);
				expect(restarted.steps[0]!.spec).toBe("spec.md");
				expect(restarted.steps[0]!.base_commit_at_start).toBe("deadbeef123");
				expect(restarted.log).toHaveLength(started.log.length);
				const noEv = await sse.nextEvent(250);
				expect(noEv).toBeNull();
			} finally {
				sse.close();
			}
		});

		test("first review P2/P3-only fail reopens without consuming a try, and later review P2/P3-only fail completes as pass", async () => {
			const { url, pilot1 } = await setupWorld();
			const plan = await filePlan(url, pilot1);
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design" } });
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "attempt 1" } });
			const firstFail = await actOk(url, pilot1, plan.id, {
				by: "checker",
				act: {
					op: "verdict",
					id: "design",
					n: 1,
					verdict: "fail",
					explanation: "minor nits",
					findings: [{ priority: "P2", title: "tidy name", evidence: "a.rs:1" }],
					commands: [],
					checker: "c1",
				},
			});
			expect(firstFail.state).toBe("active");
			expect(firstFail.holds).toBe(0);
			expect(firstFail.steps[0]!.state).toBe("open");
			expect(firstFail.steps[0]!.fails).toBe(0);
			expect(firstFail.steps[0]!.checks[0]!.verdict).toBe("fail");
			expect(firstFail.log.at(-1)).toMatchObject({ who: "checker", what: "failed", step: "design", text: "minor nits" });

			await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "end", id: "design", result: "attempt 2", answers: [{ disposition: "declined", reason: "out of scope" }] },
			});
			const secondCheck = await actOk(url, pilot1, plan.id, {
				by: "checker",
				act: {
					op: "verdict",
					id: "design",
					n: 2,
					verdict: "fail",
					explanation: "still minor nit",
					findings: [{ priority: "P3", title: "minor nit", evidence: "a.rs:9" }],
					commands: [{ command: "cargo test", exit_code: 0 }],
					checker: "c2",
				},
			});
			expect(secondCheck.state).toBe("active");
			expect(secondCheck.holds).toBe(0);
			expect(secondCheck.steps[0]!.state).toBe("completed");
			expect(typeof secondCheck.steps[0]!.finished).toBe("number");
			expect(secondCheck.steps[0]!.fails).toBe(0);
			const chk2 = secondCheck.steps[0]!.checks[1]!;
			expect(chk2.verdict).toBe("pass");
			expect(chk2.findings).toEqual([{ priority: "P3", title: "minor nit", evidence: "a.rs:9" }]);
			expect(secondCheck.log.at(-1)).toMatchObject({ who: "checker", what: "passed", step: "design", text: "still minor nit" });
		});

		test.each([
			["non-zero command exit code with only P3 finding", [{ priority: "P3" as const, title: "nit", evidence: "e" }], [{ command: "cargo test", exit_code: 1 }]],
			["P0 finding with exit-0 command", [{ priority: "P0" as const, title: "crash", evidence: "e" }], [{ command: "cargo test", exit_code: 0 }]],
			["P1 finding with no commands", [{ priority: "P1" as const, title: "bug", evidence: "e" }], []],
			["empty findings with exit-0 command", [], [{ command: "cargo test", exit_code: 0 }]],
			["bare fail with empty findings and empty commands", [], []],
		])("blocking fail consumes a try: %s", async (_label, findings, commands) => {
			const { url, pilot1 } = await setupWorld();
			const plan = await filePlan(url, pilot1);
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design" } });
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "r1" } });
			const after = await actOk(url, pilot1, plan.id, {
				by: "checker",
				act: { op: "verdict", id: "design", n: 1, verdict: "fail", explanation: "failed", findings, commands, checker: "c1" },
			});
			expect(after.steps[0]!.fails).toBe(1);
			expect(after.steps[0]!.state).toBe("open");
			expect(after.state).toBe("active");
			expect(after.steps[0]!.checks[0]!.verdict).toBe("fail");
			expect(after.log.at(-1)).toMatchObject({ who: "checker", what: "failed", step: "design", text: "failed" });
		});
	});

	describe("step lifecycle, edits, answers, and refusals", () => {
		test("re-ending a checking step appends check n+1 without incrementing fails, and verdict accepts >4000 chars", async () => {
			const { url, pilot1 } = await setupWorld();
			const plan = await filePlan(url, pilot1);
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design" } });
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "first" } });
			const reended = await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "retry" } });
			expect(reended.steps[0]!.checks).toHaveLength(2);
			expect(reended.steps[0]!.fails).toBe(0);

			// Stale check n=1 is refused with 409.
			const staleVerdict = await postAct(url, pilot1, plan.id, {
				by: "checker",
				act: { op: "verdict", id: "design", n: 1, verdict: "pass", explanation: "stale", checker: "c1" },
			});
			expect(staleVerdict.status).toBe(409);

			// Verdict over 4000 chars is never refused for length; commands and passed log are recorded.
			const passed = await actOk(url, pilot1, plan.id, {
				by: "checker",
				act: {
					op: "verdict",
					id: "design",
					n: 2,
					verdict: "pass",
					explanation: "x".repeat(5000),
					commands: [{ command: "cargo test", exit_code: 0 }],
					checker: "c2",
				},
			});
			expect(passed.steps[0]!.state).toBe("completed");
			expect(typeof passed.steps[0]!.finished).toBe("number");
			expect(passed.steps[0]!.checks[1]!.commands).toEqual([{ command: "cargo test", exit_code: 0 }]);
			expect(passed.log.at(-1)).toMatchObject({ who: "checker", what: "passed", step: "design" });
		});

		test("every accepted plan action leaves the expected state, log entry, and stored fields", async () => {
			const { url, t1, pilot1, ctrl1, human } = await setupWorld();
			const p = await filePlan(url, pilot1);

			const rows: [string, string, PlanActRequest, (after: Plan) => void][] = [
				[
					"criteria on planned step",
					pilot1,
					{ by: "pilot", act: { op: "criteria", id: "design", criteria: ["new crit"], reason: "sharper" } },
					a => {
						expect(a.state).toBe("active");
						expect(a.steps[0]!.criteria).toEqual(["new crit"]);
						expect(a.log.at(-1)).toMatchObject({ who: "pilot", what: "changed", step: "design", text: "sharper" });
					},
				],
				[
					"add planned step",
					pilot1,
					{ by: "pilot", act: { op: "add", step: { id: "spike", kind: "research", goal: "Spike", criteria: [] }, after: "design", reason: "investigate" } },
					a => {
						expect(a.steps.map(s => s.id)).toEqual(["design", "spike", "build", "review"]);
						expect(a.steps[1]).toMatchObject({ id: "spike", state: "planned", holds_at: 2, fails: 0 });
						expect(a.log.at(-1)).toMatchObject({ who: "pilot", what: "added", step: "spike", text: "investigate" });
					},
				],
				[
					"move planned step backward",
					pilot1,
					{ by: "pilot", act: { op: "move", id: "build", after: "design", reason: "build first" } },
					a => {
						expect(a.steps.map(s => s.id)).toEqual(["design", "build", "spike", "review"]);
						expect(a.log.at(-1)).toMatchObject({ who: "pilot", what: "moved", step: "build", text: "build first" });
					},
				],
				[
					"move planned step forward",
					pilot1,
					{ by: "pilot", act: { op: "move", id: "build", after: "spike", reason: "spike first" } },
					a => {
						expect(a.steps.map(s => s.id)).toEqual(["design", "spike", "build", "review"]);
						expect(a.log.at(-1)).toMatchObject({ who: "pilot", what: "moved", step: "build", text: "spike first" });
					},
				],
				[
					"move build back before spike",
					pilot1,
					{ by: "pilot", act: { op: "move", id: "build", after: "design", reason: "restore order" } },
					a => expect(a.steps.map(s => s.id)).toEqual(["design", "build", "spike", "review"]),
				],
				[
					"drop planned step",
					pilot1,
					{ by: "pilot", act: { op: "drop", id: "spike", reason: "not needed" } },
					a => {
						expect(a.steps[2]!.state).toBe("dropped");
						expect(a.steps[2]!.dropped).toBe("not needed");
						expect(typeof a.steps[2]!.finished).toBe("number");
						expect(a.log.at(-1)).toMatchObject({ who: "pilot", what: "dropped", step: "spike", text: "not needed" });
					},
				],
				[
					"start checked step",
					pilot1,
					{ by: "pilot", act: { op: "start", id: "design" } },
					a => {
						expect(a.steps[0]!.state).toBe("open");
						expect(typeof a.steps[0]!.started).toBe("number");
						expect(a.log.at(-1)).toMatchObject({ who: "pilot", what: "started", step: "design", text: "" });
					},
				],
				[
					"ask criteria on open step",
					pilot1,
					{ by: "pilot", act: { op: "criteria", id: "design", criteria: ["rejected"], reason: "try" } },
					a => {
						expect(a.state).toBe("held");
						expect(a.holds).toBe(1);
						expect(a.hold).toMatchObject({ reason: "criteria", step: "design", text: "try", value: ["rejected"] });
						expect(a.log.at(-1)).toMatchObject({ who: "pilot", what: "asked", step: "design", text: "try" });
					},
				],
				[
					"refuse criteria ask",
					ctrl1,
					{ by: "controller", act: { op: "answer", action: "refuse", words: "keep old", holds: 1 } },
					a => {
						expect(a.state).toBe("active");
						expect(a.hold).toBeNull();
						expect(a.steps[0]!.criteria).toEqual(["new crit"]);
						expect(a.log.at(-1)).toMatchObject({ who: "controller", what: "refused", step: "design", text: "keep old" });
					},
				],
				[
					"ask criteria again and approve",
					pilot1,
					{ by: "pilot", act: { op: "criteria", id: "design", criteria: ["c2"], reason: "refine" } },
					a => {
						expect(a.holds).toBe(2);
						expect(a.hold).toMatchObject({ reason: "criteria", step: "design", text: "refine", value: ["c2"] });
					},
				],
				[
					"approve criteria ask",
					ctrl1,
					{ by: "controller", act: { op: "answer", action: "approve", words: "", holds: 2 } },
					a => {
						expect(a.state).toBe("active");
						expect(a.hold).toBeNull();
						expect(a.steps[0]!.criteria).toEqual(["c2"]);
						expect(a.log.at(-1)).toMatchObject({ who: "controller", what: "approved", step: "design", text: "" });
					},
				],
				[
					"ask objective",
					pilot1,
					{ by: "pilot", act: { op: "objective", objectives: ["Rejected scope"], reason: "try obj" } },
					a => {
						expect(a.state).toBe("held");
						expect(a.holds).toBe(3);
						expect(a.hold).toMatchObject({ reason: "objective", step: null, text: "try obj", value: ["Rejected scope"] });
						expect(a.log.at(-1)).toMatchObject({ who: "pilot", what: "asked", step: null, text: "try obj" });
					},
				],
				[
					"refuse objective ask",
					human,
					{ by: "person", act: { op: "answer", action: "refuse", words: "stay broad", holds: 3 } },
					a => {
						expect(a.state).toBe("active");
						expect(a.objectives).toEqual(["Ship plans"]);
						expect(a.log.at(-1)).toMatchObject({ who: "person", what: "refused", step: null, text: "stay broad" });
					},
				],
				[
					"ask objective again",
					pilot1,
					{ by: "pilot", act: { op: "objective", objectives: ["Narrower scope"], reason: "descope" } },
					a => {
						expect(a.holds).toBe(4);
						expect(a.hold).toMatchObject({ reason: "objective", step: null, text: "descope", value: ["Narrower scope"] });
					},
				],
				[
					"approve objective ask",
					human,
					{ by: "person", act: { op: "answer", action: "approve", words: "ok", holds: 4 } },
					a => {
						expect(a.state).toBe("active");
						expect(a.objectives).toEqual(["Narrower scope"]);
						expect(a.log.at(-1)).toMatchObject({ who: "person", what: "approved", step: null, text: "ok" });
					},
				],
				[
					"ask drop on open step",
					pilot1,
					{ by: "pilot", act: { op: "drop", id: "design", reason: "wrong path" } },
					a => {
						expect(a.state).toBe("held");
						expect(a.holds).toBe(5);
						expect(a.hold).toMatchObject({ reason: "drop", step: "design", text: "wrong path", value: null });
						expect(a.log.at(-1)).toMatchObject({ who: "pilot", what: "asked", step: "design", text: "wrong path" });
					},
				],
				[
					"approve drop on open step",
					ctrl1,
					{ by: "controller", act: { op: "answer", action: "approve", words: "agreed", holds: 5 } },
					a => {
						expect(a.state).toBe("active");
						expect(a.hold).toBeNull();
						expect(a.steps[0]!.state).toBe("dropped");
						expect(a.steps[0]!.dropped).toBe("wrong path");
						expect(typeof a.steps[0]!.finished).toBe("number");
						expect(a.log.at(-1)).toMatchObject({ who: "controller", what: "approved", step: "design", text: "agreed" });
					},
				],
				[
					"start build with spec and base_commit",
					pilot1,
					{ by: "pilot", act: { op: "start", id: "build", spec: "s.md", base_commit: "abc123" } },
					a => {
						expect(a.steps[1]).toMatchObject({ state: "open", spec: "s.md", base_commit_at_start: "abc123" });
						expect(a.log.at(-1)).toMatchObject({ who: "pilot", what: "started", step: "build", text: "s.md" });
					},
				],
				[
					"end build -> checking",
					pilot1,
					{ by: "pilot", act: { op: "end", id: "build", result: "built", commits: ["sha1"] } },
					a => {
						expect(a.steps[1]!.state).toBe("checking");
						expect(a.steps[1]!.result).toBe("built");
						expect(a.steps[1]!.checks[0]).toMatchObject({ n: 1, commits: ["sha1"], verdict: null });
						expect(a.log.at(-1)).toMatchObject({ who: "pilot", what: "checking", step: "build", text: "built" });
					},
				],
				[
					"verdict blocking fail #1",
					pilot1,
					{ by: "checker", act: { op: "verdict", id: "build", n: 1, verdict: "fail", explanation: "f1", findings: [{ priority: "P1", title: "b", evidence: "e" }], checker: "c1" } },
					a => {
						expect(a.state).toBe("active");
						expect(a.steps[1]).toMatchObject({ state: "open", fails: 1, holds_at: 2 });
						expect(a.log.at(-1)).toMatchObject({ who: "checker", what: "failed", step: "build", text: "f1" });
					},
				],
				[
					"end build #2",
					pilot1,
					{ by: "pilot", act: { op: "end", id: "build", result: "built 2", commits: ["sha2"], answers: [{ disposition: "fixed" }] } },
					a => expect(a.steps[1]!.checks).toHaveLength(2),
				],
				[
					"verdict blocking fail #2 -> held",
					pilot1,
					{ by: "checker", act: { op: "verdict", id: "build", n: 2, verdict: "fail", explanation: "f2", findings: [{ priority: "P1", title: "b2", evidence: "e" }], checker: "c2" } },
					a => {
						expect(a.state).toBe("held");
						expect(a.holds).toBe(6);
						expect(a.hold).toMatchObject({ reason: "failed", step: "build", text: "failed checks included a failing command, a P0/P1 finding, or no findings", value: null });
						expect(a.log.at(-1)).toMatchObject({ who: "checker", what: "held", step: "build", text: "f2" });
					},
				],
				[
					"answer continue",
					ctrl1,
					{ by: "controller", act: { op: "answer", action: "continue", words: "one more", holds: 6 } },
					a => {
						expect(a.state).toBe("active");
						expect(a.hold).toBeNull();
						expect(a.steps[1]!.holds_at).toBe(3);
						expect(a.log.at(-1)).toMatchObject({ who: "controller", what: "continued", step: "build", text: "one more" });
					},
				],
				[
					"end build #3 and pass",
					pilot1,
					{ by: "pilot", act: { op: "end", id: "build", result: "built 3", commits: ["sha3"], answers: [{ disposition: "fixed" }] } },
					a => expect(a.steps[1]!.checks).toHaveLength(3),
				],
				[
					"verdict pass",
					pilot1,
					{ by: "checker", act: { op: "verdict", id: "build", n: 3, verdict: "pass", explanation: "good", commands: [{ command: "cargo test", exit_code: 0 }], checker: "c3" } },
					a => {
						expect(a.steps[1]!.state).toBe("completed");
						expect(typeof a.steps[1]!.finished).toBe("number");
						expect(a.steps[1]!.checks[2]).toMatchObject({ verdict: "pass", checker: "c3" });
						expect(a.log.at(-1)).toMatchObject({ who: "checker", what: "passed", step: "build", text: "good" });
					},
				],
				[
					"start review",
					pilot1,
					{ by: "pilot", act: { op: "start", id: "review" } },
					a => expect(a.steps[3]!.state).toBe("open"),
				],
				[
					"end review completes step and plan",
					pilot1,
					{ by: "pilot", act: { op: "end", id: "review", result: "reviewed" } },
					a => {
						expect(a.state).toBe("complete");
						expect(typeof a.closed).toBe("number");
						expect(typeof a.steps[3]!.finished).toBe("number");
						expect(a.log.at(-2)).toMatchObject({ who: "pilot", what: "completed", step: "review", text: "reviewed" });
						expect(a.log.at(-1)).toMatchObject({ who: "pilot", what: "completed", step: null, text: "" });
					},
				],
			];

			for (const [label, tok, req, check] of rows) {
				const res = await postAct(url, tok, p.id, req);
				expect(res.status, label).toBe(200);
				check((await res.json()) as Plan);
			}

			// Approving a drop ask that leaves every step done completes the plan with a "completed" log.
			await registerPilotSession(url, t1, pilot1, "sess-drop-complete");
			const pDropComplete = await filePlan(url, pilot1, {
				omp_session_id: "sess-drop-complete",
				steps: [
					{ id: "review", kind: "review", goal: "R", criteria: [] },
					{ id: "review-2", kind: "review", goal: "R2", criteria: [] },
				],
			});
			await actOk(url, pilot1, pDropComplete.id, { by: "pilot", act: { op: "start", id: "review" } });
			await actOk(url, pilot1, pDropComplete.id, { by: "pilot", act: { op: "end", id: "review", result: "done" } });
			await actOk(url, pilot1, pDropComplete.id, { by: "pilot", act: { op: "start", id: "review-2" } });
			await actOk(url, pilot1, pDropComplete.id, { by: "pilot", act: { op: "drop", id: "review-2", reason: "redundant" } });
			const doneByDrop = await actOk(url, ctrl1, pDropComplete.id, { by: "controller", act: { op: "answer", action: "approve", words: "ok", holds: 1 } });
			expect(doneByDrop.state).toBe("complete");
			expect(typeof doneByDrop.closed).toBe("number");
			expect(doneByDrop.steps[1]!.dropped).toBe("redundant");
			expect(doneByDrop.log.at(-2)).toMatchObject({ who: "controller", what: "approved", step: "review-2", text: "ok" });
			expect(doneByDrop.log.at(-1)).toMatchObject({ who: "controller", what: "completed", step: null, text: "" });
		});

		test("every refused plan act returns the exact 400/409 status and leaves the stored plan unchanged", async () => {
			const { url, t1, pilot1, ctrl1, human } = await setupWorld();
			const assertRefused = async (planId: number, tok: string, req: PlanActRequest, status: number, label: string, msgFragment?: string) => {
				const before = (await (await fetch(`${url}/api/v1/plans/${planId}`, { headers: bearer(pilot1) })).json()) as Plan;
				const res = await postAct(url, tok, planId, req);
				expect(res.status, label).toBe(status);
				if (msgFragment) expect(((await res.json()) as ErrorResponse).message, label).toContain(msgFragment);
				const after = (await (await fetch(`${url}/api/v1/plans/${planId}`, { headers: bearer(pilot1) })).json()) as Plan;
				expect(after, `${label} mutated plan`).toEqual(before);
			};

			// Plan A: planned/dropped/completed/open/checking refusals
			await registerPilotSession(url, t1, pilot1, "sess-ref-a");
			const pA = await filePlan(url, pilot1, {
				omp_session_id: "sess-ref-a",
				steps: [
					{ id: "research", kind: "research", goal: "R", criteria: [] },
					{ id: "design", kind: "design", goal: "D", criteria: [] },
					{ id: "build", kind: "build", goal: "B", criteria: ["ok"] },
					{ id: "review", kind: "review", goal: "Rev", criteria: [] },
				],
			});
			// Drop step 0 first so starting a dropped step is unconfounded by earlier unfinished steps.
			await actOk(url, pilot1, pA.id, { by: "pilot", act: { op: "drop", id: "research", reason: "skip" } });
			const preStartRows: [string, string, PlanActRequest, number, string?][] = [
				["start dropped step 0", pilot1, { by: "pilot", act: { op: "start", id: "research" } }, 409, "dropped already"],
				["start checked step with 0 criteria", pilot1, { by: "pilot", act: { op: "start", id: "design" } }, 409, "needs a criterion"],
				["start step behind unfinished step", pilot1, { by: "pilot", act: { op: "start", id: "build" } }, 409, "steps before it"],
				["start unknown step", pilot1, { by: "pilot", act: { op: "start", id: "ghost" } }, 400, "not in the plan"],
				["end planned step", pilot1, { by: "pilot", act: { op: "end", id: "design", result: "r" } }, 409, "not started"],
				["answer non-held plan", ctrl1, { by: "controller", act: { op: "answer", action: "continue", words: "no", holds: 0 } }, 409, "not held"],
				["stop with blank reason", human, { by: "person", act: { op: "stop", reason: "   " } }, 400, "stop needs a reason"],
				["move step after last review breaks ends-in-review", pilot1, { by: "pilot", act: { op: "move", id: "build", after: "review", reason: "r" } }, 409, "ends with a review"],
				["drop only review breaks ends-in-review", pilot1, { by: "pilot", act: { op: "drop", id: "review", reason: "r" } }, 409, "ends with a review"],
				["add non-review after last review", pilot1, { by: "pilot", act: { op: "add", step: { id: "late", kind: "build", goal: "g", criteria: ["ok"] }, after: "review", reason: "r" } }, 409, "ends with a review"],
			];
			for (const [label, tok, req, status, frag] of preStartRows) {
				await assertRefused(pA.id, tok, req, status, label, frag);
			}

			await actOk(url, pilot1, pA.id, { by: "pilot", act: { op: "criteria", id: "design", criteria: ["ok"], reason: "set" } });
			await assertRefused(pA.id, pilot1, { by: "pilot", act: { op: "start", id: "design", spec: "s.md" } }, 400, "spec on non-build");
			await actOk(url, pilot1, pA.id, { by: "pilot", act: { op: "start", id: "design" } });
			await actOk(url, pilot1, pA.id, { by: "pilot", act: { op: "end", id: "design", result: "d" } });
			await actOk(url, pilot1, pA.id, { by: "checker", act: { op: "verdict", id: "design", n: 1, verdict: "pass", explanation: "ok", checker: "c" } });
			await actOk(url, pilot1, pA.id, { by: "pilot", act: { op: "start", id: "build" } });

			const openRows: [string, string, PlanActRequest, number, string?][] = [
				["start completed step", pilot1, { by: "pilot", act: { op: "start", id: "design" } }, 409, "completed"],
				["verdict on non-checking step", pilot1, { by: "checker", act: { op: "verdict", id: "build", n: 1, verdict: "pass", explanation: "x", checker: "c" } }, 409, "not being checked"],
				["verdict on unknown step", pilot1, { by: "checker", act: { op: "verdict", id: "ghost", n: 1, verdict: "pass", explanation: "x", checker: "c" } }, 409, "not being checked"],
				["end blank result", pilot1, { by: "pilot", act: { op: "end", id: "build", result: "  ", commits: ["a"] } }, 400],
				["end over 4000 chars", pilot1, { by: "pilot", act: { op: "end", id: "build", result: "x".repeat(4001), commits: ["a"] } }, 400],
				["add blank reason", pilot1, { by: "pilot", act: { op: "add", step: { id: "x", kind: "research", goal: "g", criteria: [] }, reason: " " } }, 400],
				["move blank reason", pilot1, { by: "pilot", act: { op: "move", id: "review", reason: "" } }, 400],
				["drop blank reason", pilot1, { by: "pilot", act: { op: "drop", id: "build", reason: "  " } }, 400],
				["criteria blank reason", pilot1, { by: "pilot", act: { op: "criteria", id: "build", criteria: ["a"], reason: "" } }, 400],
				["objective blank reason", pilot1, { by: "pilot", act: { op: "objective", objectives: ["a"], reason: " " } }, 400],
				["add duplicate id", pilot1, { by: "pilot", act: { op: "add", step: { id: "build", kind: "research", goal: "g", criteria: [] }, reason: "r" } }, 409],
				["add invalid id", pilot1, { by: "pilot", act: { op: "add", step: { id: "Bad", kind: "research", goal: "g", criteria: [] }, reason: "r" } }, 400],
				["add blank goal", pilot1, { by: "pilot", act: { op: "add", step: { id: "x", kind: "research", goal: "  ", criteria: [] }, reason: "r" } }, 400],
				["add unknown after", pilot1, { by: "pilot", act: { op: "add", step: { id: "x", kind: "research", goal: "g", criteria: [] }, after: "ghost", reason: "r" } }, 400],
				["add before open floor", pilot1, { by: "pilot", act: { op: "add", step: { id: "x", kind: "research", goal: "g", criteria: [] }, after: "design", reason: "r" } }, 409],
				["move open step", pilot1, { by: "pilot", act: { op: "move", id: "build", reason: "r" } }, 409],
				["move completed step", pilot1, { by: "pilot", act: { op: "move", id: "design", reason: "r" } }, 409],
				["move dropped step", pilot1, { by: "pilot", act: { op: "move", id: "research", reason: "r" } }, 409],
				["move unknown step", pilot1, { by: "pilot", act: { op: "move", id: "ghost", reason: "r" } }, 400],
				["move unknown after", pilot1, { by: "pilot", act: { op: "move", id: "review", after: "ghost", reason: "r" } }, 400],
				["move before open floor", pilot1, { by: "pilot", act: { op: "move", id: "review", after: "design", reason: "r" } }, 409, "goes after build or later"],
				["drop completed step", pilot1, { by: "pilot", act: { op: "drop", id: "design", reason: "r" } }, 409],
				["drop dropped step", pilot1, { by: "pilot", act: { op: "drop", id: "research", reason: "r" } }, 409],
				["empty criteria on checked step", pilot1, { by: "pilot", act: { op: "criteria", id: "build", criteria: ["  "], reason: "r" } }, 400],
				["empty objectives", pilot1, { by: "pilot", act: { op: "objective", objectives: [" "], reason: "r" } }, 400],
			];
			for (const [label, tok, req, status, frag] of openRows) {
				await assertRefused(pA.id, tok, req, status, label, frag);
			}

			// Checking-state refusals: start + all 5 edits -> 409.
			await actOk(url, pilot1, pA.id, { by: "pilot", act: { op: "end", id: "build", result: "ready", commits: ["sha1"] } });
			for (const req of [
				{ by: "pilot", act: { op: "start", id: "build" } },
				{ by: "pilot", act: { op: "add", step: { id: "x", kind: "research", goal: "g", criteria: [] }, reason: "r" } },
				{ by: "pilot", act: { op: "move", id: "review", reason: "r" } },
				{ by: "pilot", act: { op: "drop", id: "build", reason: "r" } },
				{ by: "pilot", act: { op: "criteria", id: "build", criteria: ["a"], reason: "r" } },
				{ by: "pilot", act: { op: "objective", objectives: ["a"], reason: "r" } },
			] as PlanActRequest[]) {
				await assertRefused(pA.id, pilot1, req, 409, `checking ${req.act.op}`, "is being checked");
			}

			// Commits on non-build/review step -> 400; drop of last non-dropped step -> 409; complete plan -> 409.
			await registerPilotSession(url, t1, pilot1, "sess-ref-b");
			const pB = await filePlan(url, pilot1, {
				omp_session_id: "sess-ref-b",
				steps: [
					{ id: "research", kind: "research", goal: "R", criteria: [] },
					{ id: "review", kind: "review", goal: "Rev", criteria: [] },
				],
			});
			await actOk(url, pilot1, pB.id, { by: "pilot", act: { op: "start", id: "research" } });
			await assertRefused(pB.id, pilot1, { by: "pilot", act: { op: "end", id: "research", result: "ok", commits: ["abc"] } }, 400, "commits on research");
			await actOk(url, pilot1, pB.id, { by: "pilot", act: { op: "drop", id: "research", reason: "skip" } });
			await assertRefused(pB.id, ctrl1, { by: "controller", act: { op: "answer", action: "continue", words: "no", holds: 1 } }, 409, "continue on drop ask");
			await actOk(url, ctrl1, pB.id, { by: "controller", act: { op: "answer", action: "approve", words: "ok", holds: 1 } });
			await assertRefused(pB.id, pilot1, { by: "pilot", act: { op: "drop", id: "review", reason: "none left" } }, 409, "drop last non-dropped step", "needs a step left");
			await actOk(url, pilot1, pB.id, { by: "pilot", act: { op: "start", id: "review" } });
			await actOk(url, pilot1, pB.id, { by: "pilot", act: { op: "end", id: "review", result: "ok" } });
			await assertRefused(pB.id, human, { by: "person", act: { op: "stop", reason: "late" } }, 409, "stop on complete plan");

			// Wrong answer actions on criteria/objective asks and failed holds -> 409.
			await registerPilotSession(url, t1, pilot1, "sess-ref-c");
			const pC = await filePlan(url, pilot1, { omp_session_id: "sess-ref-c" });
			await actOk(url, pilot1, pC.id, { by: "pilot", act: { op: "objective", objectives: ["New"], reason: "r" } });
			await assertRefused(pC.id, ctrl1, { by: "controller", act: { op: "answer", action: "continue", words: "no", holds: 1 } }, 409, "continue on objective ask");
			await actOk(url, ctrl1, pC.id, { by: "controller", act: { op: "answer", action: "refuse", words: "no", holds: 1 } });
			await actOk(url, pilot1, pC.id, { by: "pilot", act: { op: "start", id: "design" } });
			await actOk(url, pilot1, pC.id, { by: "pilot", act: { op: "criteria", id: "design", criteria: ["c2"], reason: "r" } });
			await assertRefused(pC.id, ctrl1, { by: "controller", act: { op: "answer", action: "continue", words: "no", holds: 2 } }, 409, "continue on criteria ask");
			await actOk(url, ctrl1, pC.id, { by: "controller", act: { op: "answer", action: "refuse", words: "no", holds: 2 } });
			await driveToFailedHold(url, pilot1, pC.id);
			await assertRefused(pC.id, ctrl1, { by: "controller", act: { op: "answer", action: "approve", words: "ok", holds: 3 } }, 409, "approve on failed hold");
			await assertRefused(pC.id, ctrl1, { by: "controller", act: { op: "answer", action: "refuse", words: "no", holds: 3 } }, 409, "refuse on failed hold");
		});

		test("pilot answers every finding on end, with validation, normalization, re-end preservation, and verdict stripping", async () => {
			const { url, t1, pilot1 } = await setupWorld();
			await registerPilotSession(url, t1, pilot1, "sess-answers");
			const plan = await filePlan(url, pilot1, {
				omp_session_id: "sess-answers",
				steps: [
					{ id: "build", kind: "build", goal: "Build", criteria: ["ok"] },
					{ id: "review", kind: "review", goal: "Review", criteria: [] },
				],
			});
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "build" } });

			// Unexpected answers before any failed check -> 400.
			const unexpected = await postAct(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "end", id: "build", result: "r1", commits: ["c1"], answers: [{ disposition: "fixed" }] },
			});
			expect(unexpected.status).toBe(400);
			expect(((await unexpected.json()) as ErrorResponse).message).toBe("answers are only given after a failed check with findings");

			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "build", result: "r1", commits: ["c1"] } });
			// Checker-supplied answer on Verdict is stripped.
			const v1 = await actOk(url, pilot1, plan.id, {
				by: "checker",
				act: {
					op: "verdict",
					id: "build",
					n: 1,
					verdict: "fail",
					explanation: "two findings",
					findings: [
						{ priority: "P2", title: "bug", evidence: "a:1", answer: { disposition: "fixed" } },
						{ priority: "P2", title: "style", evidence: "a:2" },
					],
					checker: "c1",
				},
			});
			expect(v1.steps[0]!.checks[0]!.findings[0]).toEqual({ priority: "P2", title: "bug", evidence: "a:1" });

			// Missing/mismatched count -> 400.
			for (const bad of [[], [{ disposition: "fixed" }], [{ disposition: "fixed" }, { disposition: "fixed" }, { disposition: "fixed" }]]) {
				const res = await postAct(url, pilot1, plan.id, {
					by: "pilot",
					act: { op: "end", id: "build", result: "r2", commits: ["c2"], answers: bad as never },
				});
				expect(res.status).toBe(400);
				expect(((await res.json()) as ErrorResponse).message).toBe(`end needs 2 answers for the findings of check 1 (got ${bad.length}); pass answers: [{disposition: "fixed" | "declined", reason?}] in order (declined needs a reason)`);
			}

			// Declined without non-blank reason -> 400; over-length reason -> 400.
			for (const reason of [undefined, "   "]) {
				const res = await postAct(url, pilot1, plan.id, {
					by: "pilot",
					act: { op: "end", id: "build", result: "r2", commits: ["c2"], answers: [{ disposition: "declined", reason }, { disposition: "fixed" }] },
				});
				expect(res.status).toBe(400);
				expect(((await res.json()) as ErrorResponse).message).toBe("declined finding 1 needs a reason");
			}
			const tooLong = await postAct(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "end", id: "build", result: "r2", commits: ["c2"], answers: [{ disposition: "fixed" }, { disposition: "declined", reason: "x".repeat(4001) }] },
			});
			expect(tooLong.status).toBe(400);
			expect(((await tooLong.json()) as ErrorResponse).message).toBe("reason is 4001 characters; keep it to 4000 or fewer");

			// Valid answers: fixed blank reason normalized to omitted; declined trimmed.
			const end2 = await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: {
					op: "end",
					id: "build",
					result: "r2",
					commits: ["c2"],
					answers: [
						{ disposition: "fixed", reason: "   " },
						{ disposition: "declined", reason: "  out of scope  " },
					],
				},
			});
			expect(end2.steps[0]!.checks[0]!.findings[0]!.answer).toEqual({ disposition: "fixed" });
			expect(end2.steps[0]!.checks[0]!.findings[1]!.answer).toEqual({ disposition: "declined", reason: "out of scope" });

			// Re-end while checking: empty answers preserves; non-empty replaces.
			const reEndKeep = await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "end", id: "build", result: "r2b", commits: ["c2b"] },
			});
			expect(reEndKeep.steps[0]!.checks).toHaveLength(3);
			expect(reEndKeep.steps[0]!.checks[0]!.findings[1]!.answer).toEqual({ disposition: "declined", reason: "out of scope" });

			const reEndReplace = await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: {
					op: "end",
					id: "build",
					result: "r2c",
					commits: ["c2c"],
					answers: [
						{ disposition: "fixed", reason: "  renamed helper  " },
						{ disposition: "declined", reason: "reverted" },
					],
				},
			});
			expect(reEndReplace.steps[0]!.checks[0]!.findings[0]!.answer).toEqual({ disposition: "fixed", reason: "renamed helper" });
			expect(reEndReplace.steps[0]!.checks[0]!.findings[1]!.answer).toEqual({ disposition: "declined", reason: "reverted" });

			// A subsequent failed check with empty findings binds answers to that last failed check (no answers expected, earlier answers preserved).
			await actOk(url, pilot1, plan.id, {
				by: "checker",
				act: { op: "verdict", id: "build", n: 4, verdict: "fail", explanation: "cmd failed", findings: [], commands: [{ command: "cargo test", exit_code: 1 }], checker: "c4" },
			});
			const unexpectedAfterEmpty = await postAct(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "end", id: "build", result: "r3", commits: ["c3"], answers: [{ disposition: "fixed" }] },
			});
			expect(unexpectedAfterEmpty.status).toBe(400);
			expect(((await unexpectedAfterEmpty.json()) as ErrorResponse).message).toBe("answers are only given after a failed check with findings");
			const afterEmpty = await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "end", id: "build", result: "r3", commits: ["c3"] },
			});
			expect(afterEmpty.steps[0]!.checks[0]!.findings[0]!.answer).toEqual({ disposition: "fixed", reason: "renamed helper" });
		});

		test.each([
			["P1 finding", [{ priority: "P1" as const, title: "unmade fix", evidence: "a:1" }], []],
			["P0 finding", [{ priority: "P0" as const, title: "crash", evidence: "a:2" }], [{ command: "cargo test", exit_code: 0 }]],
			["failing command with P2 finding", [{ priority: "P2" as const, title: "nit", evidence: "a:3" }], [{ command: "cargo test", exit_code: 1 }]],
			["empty findings", [], [{ command: "cargo test", exit_code: 0 }]],
		])("later review fails and holds at holds_at on %s", async (_label, findings, commands) => {
			const { url, pilot1 } = await setupWorld();
			const plan = await filePlan(url, pilot1);
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design" } });
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "r1" } });
			// First review fails with P1 -> fails = 1.
			await actOk(url, pilot1, plan.id, {
				by: "checker",
				act: { op: "verdict", id: "design", n: 1, verdict: "fail", explanation: "f1", findings: [{ priority: "P1", title: "gap", evidence: "e" }], checker: "c1" },
			});
			await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "end", id: "design", result: "r2", answers: [{ disposition: "fixed" }] },
			});
			const held = await actOk(url, pilot1, plan.id, {
				by: "checker",
				act: { op: "verdict", id: "design", n: 2, verdict: "fail", explanation: "f2", findings, commands, checker: "c2" },
			});
			expect(held.state).toBe("held");
			expect(held.holds).toBe(1);
			expect(held.steps[0]!.state).toBe("open");
			expect(held.steps[0]!.fails).toBe(2);
			expect(held.hold).toMatchObject({ reason: "failed", step: "design", text: "failed checks included a failing command, a P0/P1 finding, or no findings", value: null });
			expect(held.log.at(-1)).toMatchObject({ who: "checker", what: "held", step: "design", text: "f2" });
		});

		test("re-ending a step before its first verdict still treats the first verdicted check as a first review", async () => {
			const { url, pilot1 } = await setupWorld();
			const plan = await filePlan(url, pilot1);
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design" } });
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "r1" } });
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "r1b" } });
			const firstVerdict = await actOk(url, pilot1, plan.id, {
				by: "checker",
				act: { op: "verdict", id: "design", n: 2, verdict: "fail", explanation: "nit", findings: [{ priority: "P2", title: "style", evidence: "a:1" }], checker: "c2" },
			});
			expect(firstVerdict.steps[0]!.state).toBe("open");
			expect(firstVerdict.steps[0]!.fails).toBe(0);
			expect(firstVerdict.steps[0]!.checks[1]!.verdict).toBe("fail");
		});

		test("answers on a first open check while checking are refused with 400", async () => {
			const { url, pilot1 } = await setupWorld();
			const plan = await filePlan(url, pilot1);
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design" } });
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "r1" } });
			const res = await postAct(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "end", id: "design", result: "r1b", answers: [{ disposition: "fixed" }] },
			});
			expect(res.status).toBe(400);
			expect(((await res.json()) as ErrorResponse).message).toBe("answers are only given after a failed check with findings");
		});

		test("after a continue, a later P2/P3-only fail completes the step as pass", async () => {
			const { url, pilot1, ctrl1 } = await setupWorld();
			const plan = await filePlan(url, pilot1);
			await driveToFailedHold(url, pilot1, plan.id);
			await actOk(url, ctrl1, plan.id, { by: "controller", act: { op: "answer", action: "continue", words: "one more", holds: 1 } });
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "try 3", answers: [{ disposition: "fixed" }] } });
			const after = await actOk(url, pilot1, plan.id, {
				by: "checker",
				act: { op: "verdict", id: "design", n: 3, verdict: "fail", explanation: "style nit", findings: [{ priority: "P2", title: "nit", evidence: "a:1" }], checker: "c3" },
			});
			expect(after.state).toBe("active");
			expect(after.steps[0]!.state).toBe("completed");
			expect(after.steps[0]!.checks[2]!.verdict).toBe("pass");
		});
	});

});
