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

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

async function startServer() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-plans-access-"));
	temps.push(home);
	const urlFile = path.join(home, "server.url");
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
						return { url, human };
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
	return { nextEvent, close: () => ac.abort() };
}

async function postPlan(url: string, token: string, omp_session_id: string) {
	return fetch(`${url}/api/v1/plans`, {
		method: "POST",
		headers: { ...bearer(token), "content-type": "application/json" },
		body: JSON.stringify({
			omp_session_id,
			base: "main",
			objectives: ["Ship plans"],
			tickets: [10],
			steps: [
				{ id: "design", kind: "design", goal: "Design it", criteria: ["approved"] },
				{ id: "review", kind: "review", goal: "Review it", criteria: [] },
			],
		}),
	});
}

async function postAct(url: string, token: string, planId: number, req: PlanActRequest) {
	return fetch(`${url}/api/v1/plans/${planId}/act`, {
		method: "POST",
		headers: { ...bearer(token), "content-type": "application/json" },
		body: JSON.stringify(req),
	});
}

async function registerSession(
	url: string,
	human: string,
	tower: string,
	key: string,
	terminal: string,
	ompSessionId: string,
) {
	const reg = await fetch(`${url}/api/v1/towers/${tower}/sessions`, {
		method: "POST",
		headers: { ...bearer(human), "content-type": "application/json" },
		body: JSON.stringify({ key, terminal }),
	});
	expect(reg.status).toBe(201);
	const upd = await fetch(`${url}/api/v1/towers/${tower}/sessions/${encodeURIComponent(key)}`, {
		method: "PATCH",
		headers: { ...bearer(human), "content-type": "application/json" },
		body: JSON.stringify({ terminal, omp_session_id: ompSessionId }),
	});
	expect(upd.status).toBe(200);
}

async function setupWorld() {
	const { url, human } = await startServer();
	const towerIds: string[] = [];
	for (const slug of ["t1", "t2"]) {
		const res = await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: { ...bearer(human), "content-type": "application/json" },
			body: JSON.stringify({ place_key: `/work/r-${slug}`, place_path: `/work/r-${slug}` }),
		});
		expect(res.status).toBe(201);
		const { id } = (await res.json()) as { id: string };
		towerIds.push(id);
	}
	const [t1, t2] = towerIds as [string, string];
	const pilot1 = await mintRole(url, human, { role: "pilot", tower_id: t1, flight_id: "f1", terminal_key: "term-f1" });
	const pilot2 = await mintRole(url, human, { role: "pilot", tower_id: t1, flight_id: "f2", terminal_key: "term-f2" });
	const pilotNoFlightA = await mintRole(url, human, { role: "pilot", tower_id: t1, terminal_key: "term-nf-a" });
	const pilotNoFlightB = await mintRole(url, human, { role: "pilot", tower_id: t1, terminal_key: "term-nf-b" });
	const ctrl1 = await mintRole(url, human, { role: "controller", tower_id: t1, terminal_key: "term-c1" });
	const ctrl2 = await mintRole(url, human, { role: "controller", tower_id: t2, terminal_key: "term-c2" });
	const pilotOtherTower = await mintRole(url, human, { role: "pilot", tower_id: t2, flight_id: "f1", terminal_key: "term-t2-f1" });
	await registerSession(url, human, t1, `${t1}/f1@term-f1`, "term-f1", "sess-f1");
	await registerSession(url, human, t1, `${t1}/f2@term-f2`, "term-f2", "sess-f2");
	await registerSession(url, human, t1, `${t1}/nf@term-nf-a`, "term-nf-a", "sess-nf");
	await registerSession(url, human, t2, `${t2}/f1@term-t2-f1`, "term-t2-f1", "sess-t2-f1");
	return { url, human, t1, t2, pilot1, pilot2, pilotNoFlightA, pilotNoFlightB, ctrl1, ctrl2, pilotOtherTower };
}

describe("flight plans access control and SSE visibility", () => {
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
		expect((await postPlan(url, ctrl1, "sess-ctrl")).status).toBe(403);

		const p1Res = await postPlan(url, pilot1, "sess-f1");
		expect(p1Res.status).toBe(201);
		const p1 = (await p1Res.json()) as Plan;

		// Cross-tower and cross-flight filing on pilot1's session return 403 without leaking p1.id.
		for (const [label, tok] of [
			["other tower pilot", pilotOtherTower],
			["other flight same tower", pilot2],
		] as const) {
			const res = await postPlan(url, tok, "sess-f1");
			expect(res.status, label).toBe(403);
			expect(((await res.json()) as ErrorResponse).message).toBe("pilots can only file a plan for their own session");
		}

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

		// Pilot without flight_id is isolated by terminal_key from another pilot without flight_id.
		const pNoFlight = (await (await postPlan(url, pilotNoFlightA, "sess-nf")).json()) as Plan;
		expect((await fetch(`${url}/api/v1/plans/${pNoFlight.id}`, { headers: bearer(pilotNoFlightA) })).status).toBe(200);
		expect((await fetch(`${url}/api/v1/plans/${pNoFlight.id}`, { headers: bearer(pilotNoFlightB) })).status).toBe(403);
		expect((await postAct(url, pilotNoFlightB, pNoFlight.id, { by: "pilot", act: { op: "start", id: "design" } })).status).toBe(403);

		// Human-created plan (tower_id NULL) is Human-only.
		const pHuman = (await (await postPlan(url, human, "sess-human")).json()) as Plan;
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
			["human starting step as pilot", human, { by: "pilot", act: { op: "start", id: "design" } }],
			["human starting step as person", human, { by: "person", act: { op: "start", id: "design" } }],
			["human answering as controller", human, { by: "controller", act: { op: "answer", action: "continue", words: "ok", holds: 1 } }],
			["other flight acting", pilot2, { by: "pilot", act: { op: "start", id: "design" } }],
			["other tower controller answering", ctrl2, { by: "controller", act: { op: "answer", action: "continue", words: "ok", holds: 1 } }],
			["other tower pilot acting", pilotOtherTower, { by: "pilot", act: { op: "start", id: "design" } }],
		];
		for (const [label, tok, req] of forbiddenActs) {
			expect((await postAct(url, tok, p1.id, req)).status, label).toBe(403);
		}
	});

	test("pilots can file a plan only for an omp_session_id owned by their own flight and terminal", async () => {
		const { url, human, t1, pilot1, pilot2, pilotNoFlightA, pilotNoFlightB, pilotOtherTower } = await setupWorld();
		// Rows whose tower and terminal match the caller, but whose session key names another flight or terminal.
		await registerSession(url, human, t1, `${t1}/f2@term-f1`, "term-f1", "sess-wrong-flight-key");
		await registerSession(url, human, t1, `${t1}/nf@term-other`, "term-nf-a", "sess-wrong-term-suffix");

		for (const [label, tok, sessionId] of [
			["same-tower other flight before plan exists", pilot2, "sess-f1"],
			["other-tower pilot before plan exists", pilotOtherTower, "sess-f1"],
			["unregistered omp_session_id", pilot1, "sess-unregistered"],
			["other-tower session by t1 pilot", pilot1, "sess-t2-f1"],
			["no-flight pilot squatting another terminal", pilotNoFlightB, "sess-nf"],
			["no-flight pilot squatting a flight's session", pilotNoFlightA, "sess-f1"],
			["same terminal but session key names another flight", pilot1, "sess-wrong-flight-key"],
			["no-flight pilot on row with mismatched key suffix", pilotNoFlightA, "sess-wrong-term-suffix"],
		] as const) {
			const res = await postPlan(url, tok, sessionId);
			expect(res.status, label).toBe(403);
			expect(((await res.json()) as ErrorResponse).message).toBe("pilots can only file a plan for their own session");
		}

		// Owning pilots succeed on their registered sessions; human succeeds without a session row.
		expect((await postPlan(url, pilot1, "sess-f1")).status).toBe(201);
		expect((await postPlan(url, pilotNoFlightA, "sess-nf")).status).toBe(201);
		expect((await postPlan(url, human, "sess-human-unregistered")).status).toBe(201);

		// When another scope (human) already holds an open plan on a pilot's own session, the pilot gets 409 without leaking the plan id.
		expect((await postPlan(url, human, "sess-f2")).status).toBe(201);
		const hiddenConflict = await postPlan(url, pilot2, "sess-f2");
		expect(hiddenConflict.status).toBe(409);
		expect(((await hiddenConflict.json()) as ErrorResponse).message).toBe("session already has an open flight plan");
	});

	test("a pilot cannot PATCH its own session to another flight's or tower's omp_session_id, and re-registering keeps the claim", async () => {
		const { url, human, t1, t2, pilot1, pilot2, pilotOtherTower } = await setupWorld();
		// Same-tower and other-tower pilots cannot steal pilot1's omp_session_id via PATCH, and filing stays 403.
		for (const [label, tok, tower, key, terminal] of [
			["same-tower other flight", pilot2, t1, `${t1}/f2@term-f2`, "term-f2"],
			["other-tower pilot", pilotOtherTower, t2, `${t2}/f1@term-t2-f1`, "term-t2-f1"],
		] as const) {
			const patch = await fetch(`${url}/api/v1/towers/${tower}/sessions/${encodeURIComponent(key)}`, {
				method: "PATCH",
				headers: { ...bearer(tok), "content-type": "application/json" },
				body: JSON.stringify({ terminal, omp_session_id: "sess-f1" }),
			});
			expect(patch.status, `PATCH: ${label}`).toBe(409);
			expect(((await patch.json()) as ErrorResponse).message).toContain("flight f1");
			const file = await postPlan(url, tok, "sess-f1");
			expect(file.status, `POST plan: ${label}`).toBe(403);
		}

		// Re-patching the same row with its own omp_session_id stays 200.
		const samePatch = await fetch(`${url}/api/v1/towers/${t1}/sessions/${encodeURIComponent(`${t1}/f1@term-f1`)}`, {
			method: "PATCH",
			headers: { ...bearer(pilot1), "content-type": "application/json" },
			body: JSON.stringify({ terminal: "term-f1", worktree: "/wt/f1", omp_session_id: "sess-f1" }),
		});
		expect(samePatch.status).toBe(200);

		// Re-registering pilot1's session preserves its omp_session_id and worktree rather than clearing them.
		const rereg = await fetch(`${url}/api/v1/towers/${t1}/sessions`, {
			method: "POST",
			headers: { ...bearer(pilot1), "content-type": "application/json" },
			body: JSON.stringify({ key: `${t1}/f1@term-f1`, terminal: "term-f1" }),
		});
		expect(rereg.status).toBe(201);
		expect(await rereg.json()).toMatchObject({
			key: `${t1}/f1@term-f1`,
			terminal: "term-f1",
			worktree: "/wt/f1",
			omp_session_id: "sess-f1",
		});

		// After re-register, pilot2 still gets 409 on PATCH and 403 on POST /plans, while pilot1 can file.
		const afterRereg = await fetch(`${url}/api/v1/towers/${t1}/sessions/${encodeURIComponent(`${t1}/f2@term-f2`)}`, {
			method: "PATCH",
			headers: { ...bearer(pilot2), "content-type": "application/json" },
			body: JSON.stringify({ terminal: "term-f2", omp_session_id: "sess-f1" }),
		});
		expect(afterRereg.status).toBe(409);
		expect((await postPlan(url, pilot2, "sess-f1")).status).toBe(403);

		// A restarted flight (`--continue`) in a new terminal transfers its own omp_session_id off its old terminal row and can file.
		const pilot1Restarted = await mintRole(url, human, { role: "pilot", tower_id: t1, flight_id: "f1", terminal_key: "term-f1b" });
		await registerSession(url, pilot1Restarted, t1, `${t1}/f1@term-f1b`, "term-f1b", "sess-f1");
		const listed = (await (await fetch(`${url}/api/v1/towers/${t1}/sessions?prefix=${encodeURIComponent(`${t1}/f1@`)}`, { headers: bearer(human) })).json()) as {
			sessions: { key: string; omp_session_id: string | null }[];
		};
		expect(listed.sessions.find(s => s.key === `${t1}/f1@term-f1`)?.omp_session_id).toBeNull();
		expect(listed.sessions.find(s => s.key === `${t1}/f1@term-f1b`)?.omp_session_id).toBe("sess-f1");
		expect((await postPlan(url, pilot1Restarted, "sess-f1")).status).toBe(201);
	});
	test("plan_updated SSE events reach human and same-tower controller, never another tower", async () => {
		const { url, human, t1, pilot1, ctrl1, ctrl2 } = await setupWorld();
		const sseHuman = await openSse(`${url}/api/v1/events`, bearer(human));
		const sseCtrl1 = await openSse(`${url}/api/v1/events`, bearer(ctrl1));
		const sseCtrl2 = await openSse(`${url}/api/v1/events`, bearer(ctrl2));
		try {
			const res = await postPlan(url, pilot1, "sess-f1");
			expect(res.status).toBe(201);
			const plan = (await res.json()) as Plan;
			const hEv = await sseHuman.nextEvent();
			const c1Ev = await sseCtrl1.nextEvent();
			const c2Ev = await sseCtrl2.nextEvent(250);

			expect(hEv?.event).toBe("plan_updated");
			expect(hEv?.data?.tower_id).toBe(t1);
			expect(hEv?.data?.data).toEqual({ plan_id: plan.id, omp_session_id: "sess-f1", state: "active", holds: 0 });
			expect(c1Ev?.event).toBe("plan_updated");
			expect(c1Ev?.data?.tower_id).toBe(t1);
			expect(c1Ev?.data?.data).toEqual({ plan_id: plan.id, omp_session_id: "sess-f1", state: "active", holds: 0 });
			expect(c2Ev).toBeNull();
		} finally {
			sseHuman.close();
			sseCtrl1.close();
			sseCtrl2.close();
		}
	});
});
