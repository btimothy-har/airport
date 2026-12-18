import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";

type Plan = components["schemas"]["Plan"];
type ErrorResponse = components["schemas"]["ErrorResponse"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];
type ServerEvent = components["schemas"]["ServerEvent"];
type NewPlanStep = components["schemas"]["NewPlanStep"];
type PlanActRequest = components["schemas"]["PlanActRequest"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../target/debug/airport");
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
		env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_BIND: "127.0.0.1:0" },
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

async function setupWorld() {
	const { url, human } = await startServer(mkHome());
	const pilot1 = await mintRole(url, human, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "term-f1" });
	const pilot2 = await mintRole(url, human, { role: "pilot", tower_id: "t1", flight_id: "f2", terminal_key: "term-f2" });
	const pilotNoFlightA = await mintRole(url, human, { role: "pilot", tower_id: "t1", terminal_key: "term-nf-a" });
	const pilotNoFlightB = await mintRole(url, human, { role: "pilot", tower_id: "t1", terminal_key: "term-nf-b" });
	const ctrl1 = await mintRole(url, human, { role: "controller", tower_id: "t1", terminal_key: "term-c1" });
	const ctrl2 = await mintRole(url, human, { role: "controller", tower_id: "t2", terminal_key: "term-c2" });
	const pilotOtherTower = await mintRole(url, human, { role: "pilot", tower_id: "t2", flight_id: "f1", terminal_key: "term-t2-f1" });
	return { url, human, pilot1, pilot2, pilotNoFlightA, pilotNoFlightB, ctrl1, ctrl2, pilotOtherTower };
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
	await actOk(url, pilot, planId, { by: "pilot", act: { op: "end", id: stepId, result: "try 2", commits: [] } });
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
			expect(held.hold).toMatchObject({ reason: "failed", step: "design", text: "", value: null });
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
			expect((await postAct(url, pilot1, first.id, { by: "pilot", act: { op: "start", id: "design" } })).status).toBe(409);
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
				cur = await actOk(url, pilot1, p1.id, { by: "pilot", act: { op: "end", id: "build", result: `r${n}`, commits: [`c${n}`] } });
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

			// Blank commits on build end are filtered to empty and refused with 400.
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "build" } });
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

		test("non-blocking P2/P3 fails with passing commands reopen without consuming tries", async () => {
			const { url, pilot1 } = await setupWorld();
			const plan = await filePlan(url, pilot1);
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design" } });

			for (let n = 1; n <= 3; n++) {
				await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: `attempt ${n}` } });
				const after = await actOk(url, pilot1, plan.id, {
					by: "checker",
					act: {
						op: "verdict",
						id: "design",
						n,
						verdict: "fail",
						explanation: "minor nits",
						findings: [{ priority: n === 1 ? "P2" : "P3", title: "nit", evidence: "style" }],
						commands: n === 3 ? [] : [{ command: "cargo test", exit_code: 0 }],
						checker: "c1",
					},
				});
				expect(after.state).toBe("active");
				expect(after.holds).toBe(0);
				expect(after.steps[0]!.state).toBe("open");
				expect(after.steps[0]!.fails).toBe(0);
				expect(after.steps[0]!.checks[n - 1]!.commands).toEqual(n === 3 ? [] : [{ command: "cargo test", exit_code: 0 }]);
			}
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

		test("edits (add, move, drop, criteria, objective) and answers enforce state rules and ends-in-review", async () => {
			const { url, pilot1, ctrl1, human } = await setupWorld();
			const plan = await filePlan(url, pilot1);

			// Answering a non-held plan is refused with 409.
			expect((await postAct(url, ctrl1, plan.id, { by: "controller", act: { op: "answer", action: "continue", words: "no", holds: 0 } })).status).toBe(409);

			// Planned criteria change, add, and move apply immediately and record log entries.
			let cur = await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "criteria", id: "design", criteria: ["new crit"], reason: "sharper" },
			});
			expect(cur.steps[0]!.criteria).toEqual(["new crit"]);
			expect(cur.log.at(-1)).toMatchObject({ what: "changed", step: "design", text: "sharper" });

			cur = await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "add", step: { id: "spike", kind: "research", goal: "Spike", criteria: [] }, after: "design", reason: "investigate" },
			});
			expect(cur.steps.map(s => s.id)).toEqual(["design", "spike", "build", "review"]);
			expect(cur.log.at(-1)).toMatchObject({ what: "added", step: "spike", text: "investigate" });

			cur = await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "move", id: "build", after: "design", reason: "build first" },
			});
			expect(cur.steps.map(s => s.id)).toEqual(["design", "build", "spike", "review"]);
			expect(cur.log.at(-1)).toMatchObject({ what: "moved", step: "build", text: "build first" });

			// Open criteria change holds; refuse leaves criteria unchanged, approve replaces them.
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design" } });
			cur = await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "criteria", id: "design", criteria: ["rejected"], reason: "try" },
			});
			expect(cur.state).toBe("held");
			expect(cur.hold?.reason).toBe("criteria");
			expect((await postAct(url, ctrl1, plan.id, { by: "controller", act: { op: "answer", action: "continue", words: "no", holds: 1 } })).status).toBe(409);
			cur = await actOk(url, ctrl1, plan.id, { by: "controller", act: { op: "answer", action: "refuse", words: "keep", holds: 1 } });
			expect(cur.steps[0]!.criteria).toEqual(["new crit"]);

			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "criteria", id: "design", criteria: ["c2"], reason: "refine" } });
			cur = await actOk(url, ctrl1, plan.id, { by: "controller", act: { op: "answer", action: "approve", words: "", holds: 2 } });
			expect(cur.steps[0]!.criteria).toEqual(["c2"]);

			// Objective change holds; refuse leaves objectives unchanged, approve replaces them.
			cur = await actOk(url, pilot1, plan.id, {
				by: "pilot",
				act: { op: "objective", objectives: ["Rejected scope"], reason: "try" },
			});
			expect(cur.hold?.reason).toBe("objective");
			cur = await actOk(url, human, plan.id, { by: "person", act: { op: "answer", action: "refuse", words: "no", holds: 3 } });
			expect(cur.objectives).toEqual(["Ship plans"]);

			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "objective", objectives: ["Narrower scope"], reason: "descope" } });
			cur = await actOk(url, human, plan.id, { by: "person", act: { op: "answer", action: "approve", words: "ok", holds: 4 } });
			expect(cur.objectives).toEqual(["Narrower scope"]);

			// Open drop holds with log "asked" and refuses continue; planned drop applies with log "dropped".
			cur = await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "drop", id: "design", reason: "wrong path" } });
			expect(cur.hold?.reason).toBe("drop");
			expect(cur.log.at(-1)).toMatchObject({ what: "asked", step: "design", text: "wrong path" });
			expect((await postAct(url, ctrl1, plan.id, { by: "controller", act: { op: "answer", action: "continue", words: "no", holds: 5 } })).status).toBe(409);
			await actOk(url, ctrl1, plan.id, { by: "controller", act: { op: "answer", action: "refuse", words: "keep", holds: 5 } });

			expect((await postAct(url, pilot1, plan.id, { by: "pilot", act: { op: "drop", id: "review", reason: "skip" } })).status).toBe(409);
			cur = await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "drop", id: "spike", reason: "not needed" } });
			expect(cur.steps[2]!.state).toBe("dropped");
			expect(cur.log.at(-1)).toMatchObject({ what: "dropped", step: "spike", text: "not needed" });

			expect(
				(
					await postAct(url, pilot1, plan.id, {
						by: "pilot",
						act: { op: "add", step: { id: "late", kind: "build", goal: "late", criteria: ["ok"] }, after: "review", reason: "r" },
					})
				).status,
			).toBe(409);

			// Approving or refusing a failed hold is refused with 409.
			const p2 = await filePlan(url, pilot1, { omp_session_id: "sess-2" });
			await driveToFailedHold(url, pilot1, p2.id);
			expect((await postAct(url, ctrl1, p2.id, { by: "controller", act: { op: "answer", action: "approve", words: "ok", holds: 1 } })).status).toBe(409);
			expect((await postAct(url, ctrl1, p2.id, { by: "controller", act: { op: "answer", action: "refuse", words: "no", holds: 1 } })).status).toBe(409);
		});

		test("edit refusals return 400 for invalid inputs and 409 for state, floor, and checking conflicts", async () => {
			const { url, pilot1 } = await setupWorld();
			const plan = await filePlan(url, pilot1, {
				steps: [
					{ id: "research", kind: "research", goal: "R", criteria: [] },
					{ id: "design", kind: "design", goal: "D", criteria: ["ok"] },
					{ id: "build", kind: "build", goal: "B", criteria: ["ok"] },
					{ id: "review", kind: "review", goal: "Rev", criteria: [] },
				],
			});
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "research" } });
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "research", result: "done" } });
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "drop", id: "build", reason: "skip" } });
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design" } });

			const cases: [string, PlanActRequest, number][] = [
				["add with blank reason", { by: "pilot", act: { op: "add", step: { id: "x", kind: "research", goal: "g", criteria: [] }, reason: " " } }, 400],
				["move with blank reason", { by: "pilot", act: { op: "move", id: "review", reason: "" } }, 400],
				["drop with blank reason", { by: "pilot", act: { op: "drop", id: "design", reason: "  " } }, 400],
				["criteria with blank reason", { by: "pilot", act: { op: "criteria", id: "design", criteria: ["a"], reason: "" } }, 400],
				["objective with blank reason", { by: "pilot", act: { op: "objective", objectives: ["a"], reason: " " } }, 400],
				["add duplicate id", { by: "pilot", act: { op: "add", step: { id: "design", kind: "research", goal: "g", criteria: [] }, reason: "r" } }, 409],
				["add invalid id", { by: "pilot", act: { op: "add", step: { id: "Bad", kind: "research", goal: "g", criteria: [] }, reason: "r" } }, 400],
				["add blank goal", { by: "pilot", act: { op: "add", step: { id: "x", kind: "research", goal: "  ", criteria: [] }, reason: "r" } }, 400],
				["add unknown after", { by: "pilot", act: { op: "add", step: { id: "x", kind: "research", goal: "g", criteria: [] }, after: "ghost", reason: "r" } }, 400],
				["add before open floor", { by: "pilot", act: { op: "add", step: { id: "x", kind: "research", goal: "g", criteria: [] }, after: "research", reason: "r" } }, 409],
				["move open step", { by: "pilot", act: { op: "move", id: "design", reason: "r" } }, 409],
				["move completed step", { by: "pilot", act: { op: "move", id: "research", reason: "r" } }, 409],
				["move dropped step", { by: "pilot", act: { op: "move", id: "build", reason: "r" } }, 409],
				["move unknown step", { by: "pilot", act: { op: "move", id: "ghost", reason: "r" } }, 400],
				["move unknown after", { by: "pilot", act: { op: "move", id: "review", after: "ghost", reason: "r" } }, 400],
				["move before open floor", { by: "pilot", act: { op: "move", id: "review", after: "research", reason: "r" } }, 409],
				["drop completed step", { by: "pilot", act: { op: "drop", id: "research", reason: "r" } }, 409],
				["drop dropped step", { by: "pilot", act: { op: "drop", id: "build", reason: "r" } }, 409],
				["empty criteria on checked step", { by: "pilot", act: { op: "criteria", id: "design", criteria: ["  "], reason: "r" } }, 400],
				["empty objectives", { by: "pilot", act: { op: "objective", objectives: [" "], reason: "r" } }, 400],
			];
			for (const [label, req, status] of cases) {
				expect((await postAct(url, pilot1, plan.id, req)).status, label).toBe(status);
			}

			// While a step is checking, every edit is refused with 409.
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "ready" } });
			for (const req of [
				{ by: "pilot", act: { op: "add", step: { id: "x", kind: "research", goal: "g", criteria: [] }, reason: "r" } },
				{ by: "pilot", act: { op: "move", id: "review", reason: "r" } },
				{ by: "pilot", act: { op: "drop", id: "design", reason: "r" } },
				{ by: "pilot", act: { op: "criteria", id: "design", criteria: ["a"], reason: "r" } },
				{ by: "pilot", act: { op: "objective", objectives: ["a"], reason: "r" } },
			] as PlanActRequest[]) {
				expect((await postAct(url, pilot1, plan.id, req)).status, `checking ${req.act.op}`).toBe(409);
			}
		});

		test("terminal states (complete, ended) refuse every act with 409, and stop rejects blank reason with 400", async () => {
			const { url, human, pilot1 } = await setupWorld();
			const plan = await filePlan(url, pilot1, {
				steps: [
					{ id: "research", kind: "research", goal: "Check", criteria: [] },
					{ id: "review", kind: "review", goal: "Review", criteria: [] },
				],
			});
			expect((await postAct(url, human, plan.id, { by: "person", act: { op: "stop", reason: "   " } })).status).toBe(400);

			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "research" } });
			const rDone = await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "research", result: "done" } });
			expect(typeof rDone.steps[0]!.finished).toBe("number");
			expect(rDone.log.at(-1)).toMatchObject({ who: "pilot", what: "completed", step: "research", text: "done" });
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "review" } });
			const completed = await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "review", result: "ok" } });
			expect(completed.state).toBe("complete");
			expect(typeof completed.closed).toBe("number");
			expect(completed.log.at(-1)).toMatchObject({ who: "pilot", what: "completed", step: null, text: "" });
			expect((await postAct(url, human, plan.id, { by: "person", act: { op: "stop", reason: "late" } })).status).toBe(409);
		});

		test("start and end validation refusals return exact 400/409 statuses", async () => {
			const { url, pilot1 } = await setupWorld();
			const plan = await filePlan(url, pilot1, {
				steps: [
					{ id: "design", kind: "design", goal: "D", criteria: [] },
					{ id: "build", kind: "build", goal: "B", criteria: ["ok"] },
					{ id: "review", kind: "review", goal: "R", criteria: [] },
				],
			});
			// Checked step with 0 criteria cannot start (409).
			expect((await postAct(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design" } })).status).toBe(409);
			// Step behind unfinished step cannot start (409).
			expect((await postAct(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "build" } })).status).toBe(409);
			// Unknown step id -> 400.
			expect((await postAct(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "ghost" } })).status).toBe(400);
			// Spec on non-build -> 400.
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "criteria", id: "design", criteria: ["ok"], reason: "set" } });
			expect((await postAct(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design", spec: "s.md" } })).status).toBe(400);
			// End planned step -> 409.
			expect((await postAct(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "r" } })).status).toBe(409);
			// End with blank result or commits on design -> 400.
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design" } });
			// Verdict on non-checking step -> 409.
			expect((await postAct(url, pilot1, plan.id, { by: "checker", act: { op: "verdict", id: "design", n: 1, verdict: "pass", explanation: "x", checker: "c" } })).status).toBe(409);
			expect((await postAct(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "  " } })).status).toBe(400);
			expect((await postAct(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "ok", commits: ["abc"] } })).status).toBe(400);
			expect((await postAct(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "x".repeat(4001) } })).status).toBe(400);
			// Start on checking, completed, and dropped steps -> 409.
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "drop", id: "build", reason: "skip" } });
			expect((await postAct(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "build" } })).status).toBe(409);
			await actOk(url, pilot1, plan.id, { by: "pilot", act: { op: "end", id: "design", result: "ok" } });
			expect((await postAct(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design" } })).status).toBe(409);
			await actOk(url, pilot1, plan.id, { by: "checker", act: { op: "verdict", id: "design", n: 1, verdict: "pass", explanation: "ok", checker: "c" } });
			expect((await postAct(url, pilot1, plan.id, { by: "pilot", act: { op: "start", id: "design" } })).status).toBe(409);
		});
	});

	describe("role, actor, tower, flight isolation, and SSE visibility", () => {
		test("unauthenticated requests return 401 on every plan endpoint", async () => {
			const { url } = await setupWorld();
			expect((await fetch(`${url}/api/v1/plans`, { method: "POST" })).status).toBe(401);
			expect((await fetch(`${url}/api/v1/plans/1`)).status).toBe(401);
			expect((await fetch(`${url}/api/v1/plans/by-session/s1`)).status).toBe(401);
			expect((await fetch(`${url}/api/v1/plans/1/act`, { method: "POST" })).status).toBe(401);
		});

		test("enforces role, actor, tower, flight, and terminal isolation on all endpoints", async () => {
			const { url, human, pilot1, pilot2, pilotNoFlightA, pilotNoFlightB, ctrl1, ctrl2, pilotOtherTower } = await setupWorld();

			// Controller cannot file a plan.
			expect((await postPlan(url, ctrl1)).status).toBe(403);

			const p1 = await filePlan(url, pilot1, { omp_session_id: "sess-f1" });

			// Cross-tower filing on the same session returns 409 without leaking p1.id.
			const crossFile = await postPlan(url, pilotOtherTower, { omp_session_id: "sess-f1" });
			expect(crossFile.status).toBe(409);
			const crossMsg = ((await crossFile.json()) as ErrorResponse).message;
			expect(crossMsg).not.toContain(String(p1.id));

			// Read matrix on p1 (owned by t1/f1):
			for (const [label, tok, expected] of [
				["human", human, 200],
				["same-tower controller", ctrl1, 200],
				["owning pilot", pilot1, 200],
				["other flight same tower", pilot2, 403],
				["no-flight pilot same tower", pilotNoFlightA, 403],
				["other tower controller", ctrl2, 403],
				["other tower pilot", pilotOtherTower, 403],
			] as const) {
				expect((await fetch(`${url}/api/v1/plans/${p1.id}`, { headers: bearer(tok) })).status, `GET id: ${label}`).toBe(expected);
				expect((await fetch(`${url}/api/v1/plans/by-session/sess-f1`, { headers: bearer(tok) })).status, `GET by-session: ${label}`).toBe(expected);
			}

			// Pilot without flight_id is still isolated by terminal_key from another pilot without flight_id.
			const pNoFlight = await filePlan(url, pilotNoFlightA, { omp_session_id: "sess-nf" });
			expect((await fetch(`${url}/api/v1/plans/${pNoFlight.id}`, { headers: bearer(pilotNoFlightA) })).status).toBe(200);
			expect((await fetch(`${url}/api/v1/plans/${pNoFlight.id}`, { headers: bearer(pilotNoFlightB) })).status).toBe(403);
			expect((await postAct(url, pilotNoFlightB, pNoFlight.id, { by: "pilot", act: { op: "start", id: "design" } })).status).toBe(403);

			// Human-created plan (tower_id NULL) is Human-only.
			const pHuman = await filePlan(url, human, { omp_session_id: "sess-human" });
			expect((await fetch(`${url}/api/v1/plans/${pHuman.id}`, { headers: bearer(human) })).status).toBe(200);
			expect((await fetch(`${url}/api/v1/plans/${pHuman.id}`, { headers: bearer(ctrl1) })).status).toBe(403);
			expect((await fetch(`${url}/api/v1/plans/${pHuman.id}`, { headers: bearer(pilot1) })).status).toBe(403);

			// Actor/act spoofing and cross-scope acts return 403.
			const forbiddenActs: [string, string, PlanActRequest][] = [
				["pilot sending verdict as pilot", pilot1, { by: "pilot", act: { op: "verdict", id: "design", n: 1, verdict: "pass", explanation: "x", checker: "c" } }],
				["pilot sending start as checker", pilot1, { by: "checker", act: { op: "start", id: "design" } }],
				["pilot answering hold", pilot1, { by: "pilot", act: { op: "answer", action: "continue", words: "ok", holds: 1 } }],
				["pilot stopping plan", pilot1, { by: "person", act: { op: "stop", reason: "no" } }],
				["controller starting step", ctrl1, { by: "controller", act: { op: "start", id: "design" } }],
				["controller stopping plan", ctrl1, { by: "controller", act: { op: "stop", reason: "no" } }],
				["controller answering as person", ctrl1, { by: "person", act: { op: "answer", action: "continue", words: "ok", holds: 1 } }],
				["human starting step", human, { by: "pilot", act: { op: "start", id: "design" } }],
				["human answering as controller", human, { by: "controller", act: { op: "answer", action: "continue", words: "ok", holds: 1 } }],
				["other flight acting", pilot2, { by: "pilot", act: { op: "start", id: "design" } }],
				["other tower controller answering", ctrl2, { by: "controller", act: { op: "answer", action: "continue", words: "ok", holds: 1 } }],
				["other tower pilot acting", pilotOtherTower, { by: "pilot", act: { op: "start", id: "design" } }],
			];
			for (const [label, tok, req] of forbiddenActs) {
				expect((await postAct(url, tok, p1.id, req)).status, label).toBe(403);
			}
		});

		test("plan_updated SSE events reach human and same-tower controller, never another tower", async () => {
			const { url, human, pilot1, ctrl1, ctrl2 } = await setupWorld();
			const sseHuman = await openSse(`${url}/api/v1/events`, bearer(human));
			const sseCtrl1 = await openSse(`${url}/api/v1/events`, bearer(ctrl1));
			const sseCtrl2 = await openSse(`${url}/api/v1/events`, bearer(ctrl2));
			try {
				const plan = await filePlan(url, pilot1, { omp_session_id: "sess-sse" });
				const hEv = await sseHuman.nextEvent();
				const c1Ev = await sseCtrl1.nextEvent();
				const c2Ev = await sseCtrl2.nextEvent(250);

				expect(hEv?.event).toBe("plan_updated");
				expect(hEv?.data?.tower_id).toBe("t1");
				expect(hEv?.data?.data).toEqual({ plan_id: plan.id, omp_session_id: "sess-sse", state: "active", holds: 0 });
				expect(c1Ev?.event).toBe("plan_updated");
				expect(c1Ev?.data?.tower_id).toBe("t1");
				expect(c1Ev?.data?.data).toEqual({ plan_id: plan.id, omp_session_id: "sess-sse", state: "active", holds: 0 });
				expect(c2Ev).toBeNull();
			} finally {
				sseHuman.close();
				sseCtrl1.close();
				sseCtrl2.close();
			}
		});
	});
});
