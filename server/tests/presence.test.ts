import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type HerdrStandIn, startHerdrStandIn } from "../../testing/herdr-standin.ts";
import { testServerEnv } from "../../testing/server.ts";

interface SessionView {
	key: string;
	terminal: string;
	worktree: string | null;
	omp_session_id: string | null;
	run_id: string;
	presence: "live" | "ended";
	presence_changed_at: number | null;
	ended_reason: "process_gone" | null;
}

interface MintResp {
	token_id: string;
	token_file: string;
}

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];
const aborters: AbortController[] = [];
const standIns: HerdrStandIn[] = [];

afterEach(async () => {
	while (aborters.length) aborters.pop()!.abort();
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup.
		}
	}
	while (standIns.length) await standIns.pop()!.close();
	while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

function mkHome(prefix = "airport-pres-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

async function attachHerdr(home: string, ...terminals: string[]) {
	const standIn = await startHerdrStandIn(home, terminals.map(address => ({ address, state: "live" })));
	standIns.push(standIn);
	return standIn;
}

async function startServer(home: string, extraEnv: Record<string, string> = {}) {
	const urlFile = path.join(home, "server.url");
	try {
		fs.rmSync(urlFile, { force: true });
	} catch {
		// Ignore absent file.
	}
	const proc = Bun.spawn([BIN, "serve"], {
		env: testServerEnv(home, extraEnv),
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
						const humanToken = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, humanToken, home };
					}
				} catch {
					// Server not accepting yet.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20); // Poll subprocess startup until /health responds.
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });
const jsonBearer = (tok: string) => ({ "content-type": "application/json", authorization: `Bearer ${tok}` });

async function mkTower(url: string, tok: string, place = "t1") {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: jsonBearer(tok),
		body: JSON.stringify({ place_key: `/work/r-${place}` }),
	});
	expect(res.status).toBe(201);
	return (await res.json()) as { id: string };
}

async function mint(url: string, tok: string, body: Record<string, unknown>, seedFlight = true) {
	const { terminal_key, ...reqBody } = body;
	if (seedFlight && reqBody.role === "pilot" && typeof reqBody.tower_id === "string" && typeof reqBody.flight_id === "string") {
		const list = await fetch(`${url}/api/v1/towers/${reqBody.tower_id}/flights`, { headers: bearer(tok) });
		const listBody: { flights: Array<{ id: string; callsign: string }> } = list.status === 200 ? await list.json() : { flights: [] };
		const existing = listBody.flights.find((f) => f.callsign === reqBody.flight_id);
		const flightPayload = JSON.stringify({
			callsign: reqBody.flight_id, title: reqBody.flight_id, charter: "c", terminal: typeof terminal_key === "string" ? terminal_key : "p1", launched: 1000,
			repo: { key: `/work/r-${reqBody.tower_id}`, label: "r", main: `/work/p-${reqBody.tower_id}` },
			copy: { kind: "full", path: `/work/wt-${reqBody.flight_id}`, branch: `wt/${reqBody.flight_id}`, base: "main" },
		});
		const fl = existing
			? await fetch(`${url}/api/v1/towers/${reqBody.tower_id}/flights/${existing.id}`, { method: "PUT", headers: jsonBearer(tok), body: flightPayload })
			: await fetch(`${url}/api/v1/towers/${reqBody.tower_id}/flights`, { method: "POST", headers: jsonBearer(tok), body: flightPayload });
		expect(fl.status).toBe(existing ? 200 : 201);
		const flBody = (await fl.json()) as { id: string };
		reqBody.flight_id = flBody.id;
	}
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: jsonBearer(tok),
		body: JSON.stringify(reqBody),
	});
	expect(res.status).toBe(201);
	const data = (await res.json()) as MintResp;
	return { tokenId: data.token_id, raw: fs.readFileSync(data.token_file, "utf8").trim(), flightId: reqBody.flight_id };
}

async function registerSession(url: string, tok: string, towerId: string, body: Record<string, unknown>) {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
		method: "POST",
		headers: jsonBearer(tok),
		body: JSON.stringify(body),
	});
	return { status: res.status, body: (await res.json()) as SessionView & { error?: string; message?: string } };
}

async function getSession(url: string, tok: string, towerId: string, key: string): Promise<SessionView | undefined> {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/sessions?prefix=${encodeURIComponent(key)}`, {
		headers: bearer(tok),
	});
	expect(res.status).toBe(200);
	const data = (await res.json()) as { sessions: SessionView[] };
	return data.sessions.filter((s) => s.key === key).at(-1);
}

async function waitForSession(
	url: string,
	tok: string,
	towerId: string,
	key: string,
	pred: (s: SessionView) => boolean,
	timeoutMs = 2000,
): Promise<SessionView> {
	const deadline = Date.now() + timeoutMs;
	let last: SessionView | undefined;
	while (Date.now() < deadline) {
		last = await getSession(url, tok, towerId, key);
		if (last && pred(last)) return last;
		await Bun.sleep(20); // Poll subprocess HTTP state until async presence transition completes.
	}
	throw new Error(`timed out waiting for session ${key}; last=${JSON.stringify(last)}`);
}

async function openSse(url: string, tok: string, query = "") {
	const ac = new AbortController();
	aborters.push(ac);
	const res = await fetch(`${url}/api/v1/events${query}`, { headers: bearer(tok), signal: ac.signal });
	return { res, close: () => ac.abort() };
}

async function waitEof(res: Response, timeoutMs = 1500) {
	const reader = res.body!.getReader();
	while (true) {
		const next = await Promise.race([
			reader.read(),
			Bun.sleep(timeoutMs).then(() => ({ done: false, value: undefined, timedOut: true })), // Guard against hung SSE stream.
		]);
		if ("timedOut" in next) return "timeout";
		if (next.done) return "eof";
	}
}

async function readNextSseJson(res: Response, timeoutMs = 1500): Promise<Record<string, unknown>> {
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const next = await Promise.race([
			reader.read(),
			Bun.sleep(Math.max(10, deadline - Date.now())).then(() => ({ done: true, value: undefined })),
		]);
		if (next.done || !next.value) break;
		buf += dec.decode(next.value, { stream: true });
		for (const block of buf.split("\n\n")) {
			const data = block.split("\n").find(l => l.startsWith("data:"))?.slice(5).trim();
			if (data) return JSON.parse(data) as Record<string, unknown>;
		}
	}
	throw new Error("timed out waiting for SSE JSON frame");
}

// Poll the server's disconnect signal so the state assertion runs after it handles the client abort.
async function waitForSseClose(home: string) {
	const deadline = Date.now() + 2000;
	while (Date.now() < deadline) {
		const closed = fs.readdirSync(home)
			.filter(name => /^requests\.log\.\d{4}-\d{2}-\d{2}$/.test(name))
			.some(name => fs.readFileSync(path.join(home, name), "utf8").includes(" sse_close path=/api/v1/events "));
		if (closed) return;
		await Bun.sleep(20);
	}
	throw new Error("server did not observe the SSE disconnect");
}

describe("server session presence", () => {
	test("sessions start live, survive SSE disconnect, and refuse stale or Herdr-ended runs", async () => {
		const home = mkHome();
		const standIn = await attachHerdr(home, "p1");
		const { url, humanToken } = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected();
		const { id: towerId } = await mkTower(url, humanToken);
		const ctrl = await mint(url, humanToken, { role: "controller", tower_id: towerId, terminal_key: `controller:${towerId}` });
		const pilot = await mint(url, humanToken, { role: "pilot", tower_id: towerId, flight_id: "f1", terminal_key: "p1" });
		const key = `${towerId}/f1@p1`;
		const query = `?tower_id=${towerId}&session_key=${encodeURIComponent(key)}`;
		const register = (run_id?: string) => registerSession(url, pilot.raw, towerId, { key, terminal: "p1", run_id });
		const stream = (run: string) => openSse(url, pilot.raw, `${query}&run_id=${run}`);

		const presenceSse = await openSse(url, ctrl.raw, `?tower_id=${towerId}&scope=session_presence_updated`);
		expect(presenceSse.res.status).toBe(200);
		const r1 = await register("r1");
		expect(r1.status).toBe(201);
		expect(r1.body).toMatchObject({ run_id: "r1", presence: "live" });
		const liveEv = await readNextSseJson(presenceSse.res);
		expect(liveEv).toMatchObject({
			type: "session_presence_updated",
			data: { session_key: key, run_id: "r1", presence: "live" },
		});
		presenceSse.close();
		const before = await getSession(url, ctrl.raw, towerId, key);
		expect(before).toMatchObject({ run_id: "r1", presence: "live" });
		const dropped = await stream("r1");
		expect(dropped.res.status).toBe(200);
		dropped.close();
		await waitForSseClose(home);
		expect(await getSession(url, ctrl.raw, towerId, key)).toEqual(before);

		expect((await openSse(url, ctrl.raw, query)).res.status).toBe(403);
		const old = await stream("r1");
		expect(old.res.status).toBe(200);
		const r2 = await register("r2");
		expect(r2.status).toBe(201);
		expect(r2.body).toMatchObject({ run_id: "r2", presence: "live" });
		expect(await waitEof(old.res)).toBe("eof");
		expect((await stream("r1")).res.status).toBe(409);

		const current = await stream("r2");
		expect(current.res.status).toBe(200);
		standIn.sendFinished("p1");
		const ended = await waitForSession(url, ctrl.raw, towerId, key, s => s.run_id === "r2" && s.presence === "ended");
		expect(ended).toMatchObject({ run_id: "r2", ended_reason: "process_gone" });
		expect(await waitEof(current.res)).toBe("eof");
		expect((await stream("r2")).res.status).toBe(409);
		expect((await register("r2")).status).toBe(409);
	});

	test("registering an ended session without a run ID starts a new run that forgetting the session closes", async () => {
		const home = mkHome();
		const standIn = await attachHerdr(home, "p1");
		const { url, humanToken } = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected();
		const { id: towerId } = await mkTower(url, humanToken);
		const pilot = await mint(url, humanToken, { role: "pilot", tower_id: towerId, flight_id: "f1", terminal_key: "p1" });
		const key = `${towerId}/f1@p1`;
		expect((await registerSession(url, pilot.raw, towerId, { key, terminal: "p1", run_id: "r1" })).status).toBe(201);
		const sameRun = await registerSession(url, pilot.raw, towerId, { key, terminal: "p1" });
		expect(sameRun.status).toBe(201);
		expect(sameRun.body.run_id).toBe("r1");
		standIn.sendFinished("p1");
		await waitForSession(url, humanToken, towerId, key, s => s.presence === "ended");
		standIn.setNextSnapshot([{ address: "p1", state: "live" }]);
		standIn.dropClient();
		await standIn.waitConnected(2);
		const fresh = await registerSession(url, pilot.raw, towerId, { key, terminal: "p1" });
		expect(fresh.status).toBe(201);
		expect(fresh.body).toMatchObject({ presence: "live", ended_reason: null });
		expect(fresh.body.run_id).toMatch(/^run_[0-9a-f]{16}$/);
		expect(fresh.body.run_id).not.toBe("r1");
		const sse = await openSse(url, pilot.raw, `?tower_id=${towerId}&run_id=${fresh.body.run_id}`);
		expect(sse.res.status).toBe(200);
		expect((await fetch(`${url}/api/v1/towers/${towerId}/sessions?prefix=${encodeURIComponent(`${towerId}/f1@`)}`, {
			method: "DELETE",
			headers: bearer(humanToken),
		})).status).toBe(405);
		standIn.sendFinished("p1");
		expect(await waitEof(sse.res)).toBe("eof");
	});

	test("exposes derived session presence on flights and towers and omits fields when absent", async () => {
		const home = mkHome("airport-views-");
		const { url, humanToken } = await startServer(home);
		const { id: towerId } = await mkTower(url, humanToken);
		const ctrl = await mint(url, humanToken, {
			role: "controller",
			tower_id: towerId,
			flight_id: null,
			terminal_key: `controller:${towerId}`,
		});
		const putRes = await fetch(`${url}/api/v1/towers/${towerId}/flights`, {
			method: "POST",
			headers: jsonBearer(ctrl.raw),
			body: JSON.stringify({
				callsign: "falcon-10",
				title: "Presence views",
				charter: "Test views",
				repo: { key: "/work/r-t1", label: "r", main: "/work/p-t1" },
				effort: "med",
				terminal: "p1",
				launched: 1000,
				copy: { kind: "full", path: "/work/wt-falcon", branch: "b1", base: "main" },
			}),
		});
		expect(putRes.status).toBe(201);
		const flightBefore = (await putRes.json()) as Record<string, unknown>;
		const pilot = await mint(url, humanToken, {
			role: "pilot",
			tower_id: towerId,
			flight_id: flightBefore.id,
		}, false);
		expect("presence" in flightBefore).toBe(false);
		const towerBefore = (await (await fetch(`${url}/api/v1/towers/${towerId}`, { headers: bearer(humanToken) })).json()) as Record<string, unknown>;
		expect("controller_presence" in towerBefore).toBe(false);
		expect((await registerSession(url, pilot.raw, towerId, { key: `${towerId}/falcon-10@p1`, terminal: "p1", run_id: "r1" })).status).toBe(201);
		const flightsAfter = (await (await fetch(`${url}/api/v1/towers/${towerId}/flights`, { headers: bearer(ctrl.raw) })).json()) as {
			flights: Array<{ presence?: string; run_id?: string }>;
		};
		expect(flightsAfter.flights[0]!.presence).toBe("live");
		expect(flightsAfter.flights[0]!.run_id).toBe("r1");

		expect((await registerSession(url, ctrl.raw, towerId, { key: `controller:${towerId}`, terminal: `controller:${towerId}`, run_id: "cr1" })).status).toBe(201);
		const towerAfter = (await (await fetch(`${url}/api/v1/towers/${towerId}`, { headers: bearer(humanToken) })).json()) as {
			controller_presence?: string;
		};
		expect(towerAfter.controller_presence).toBe("live");
	});

	test("refuses another flight holding the same working copy or omp_session_id, while allowing same flight and ended runs", async () => {
		const home = mkHome("airport-conflict-");
		const standIn = await attachHerdr(home, "p1", "p1b", "p2");
		const { url, humanToken } = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected();
		const { id: towerId } = await mkTower(url, humanToken);
		const { id: otherTowerId } = await mkTower(url, humanToken, "t2");
		const p1 = await mint(url, humanToken, { role: "pilot", tower_id: towerId, flight_id: "falcon-10", terminal_key: "p1" });
		const p2 = await mint(url, humanToken, { role: "pilot", tower_id: otherTowerId, flight_id: "heron-20", terminal_key: "p2" });

		expect(
			(await registerSession(url, p1.raw, towerId, { key: `${towerId}/falcon-10@p1`, terminal: "p1", run_id: "r1", worktree: "/work/wt-shared" })).status,
		).toBe(201);
		expect(
			(
				await fetch(`${url}/api/v1/towers/${towerId}/sessions/${encodeURIComponent(`${towerId}/falcon-10@p1`)}`, {
					method: "PATCH",
					headers: jsonBearer(p1.raw),
					body: JSON.stringify({ terminal: "p1", omp_session_id: "omp-10001" }),
				})
			).status,
		).toBe(200);

		// Cross-tower conflict names the flight without leaking the other tower's session key.
		const otherKey = `${otherTowerId}/heron-20@p2`;
		const conflictCases: [Record<string, unknown>, string][] = [
			[{ worktree: "/work/wt-shared" }, `working copy already held by flight falcon-10 (${p1.flightId})`],
			[{ omp_session_id: "omp-10001" }, `omp_session_id is already registered to flight falcon-10 (${p1.flightId})`],
		];
		for (const [extra, expectedMsg] of conflictCases) {
			const postRes = await registerSession(url, p2.raw, otherTowerId, { key: otherKey, terminal: "p2", run_id: "r2", ...extra });
			expect(postRes.status).toBe(409);
			expect(postRes.body.message).toBe(expectedMsg);
		}

		expect((await registerSession(url, p2.raw, otherTowerId, { key: otherKey, terminal: "p2", run_id: "r2" })).status).toBe(201);
		for (const [extra, expectedMsg] of conflictCases) {
			const patchRes = await fetch(`${url}/api/v1/towers/${otherTowerId}/sessions/${encodeURIComponent(otherKey)}`, {
				method: "PATCH",
				headers: jsonBearer(p2.raw),
				body: JSON.stringify({ terminal: "p2", ...extra }),
			});
			expect(patchRes.status).toBe(409);
			const patchBody = (await patchRes.json()) as { message?: string };
			expect(patchBody.message).toBe(expectedMsg);
		}
		// Same flight registering a new terminal in its own working copy and continuing its omp_session_id is allowed.
		const p1New = await mint(url, humanToken, { role: "pilot", tower_id: towerId, flight_id: "falcon-10", terminal_key: "p1b" });
		expect(
			(
				await registerSession(url, p1New.raw, towerId, {
					key: `${towerId}/falcon-10@p1b`,
					terminal: "p1b",
					run_id: "r1b",
					worktree: "/work/wt-shared",
					omp_session_id: "omp-10001",
				})
			).status,
		).toBe(201);

		// Ending falcon-10 releases BOTH its working copy and its omp_session_id so heron-20 can claim both.
		standIn.sendFinished("p1");
		standIn.sendFinished("p1b");
		await waitForSession(url, humanToken, towerId, `${towerId}/falcon-10@p1`, s => s.run_id === "r1" && s.presence === "ended");
		await waitForSession(url, humanToken, towerId, `${towerId}/falcon-10@p1b`, s => s.run_id === "r1b" && s.presence === "ended");
		const afterEnd = await fetch(`${url}/api/v1/towers/${otherTowerId}/sessions/${encodeURIComponent(`${otherTowerId}/heron-20@p2`)}`, {
			method: "PATCH",
			headers: jsonBearer(p2.raw),
			body: JSON.stringify({ terminal: "p2", worktree: "/work/wt-shared", omp_session_id: "omp-10001" }),
		});
		expect(afterEnd.status).toBe(200);
	});

	test("ended controller session reads as ended on tower view and status and leaves controller since unchanged on tower end", async () => {
		const home = mkHome("airport-ctrl-ended-");
		const standIn = await attachHerdr(home, "ctrl-1");
		const { url, humanToken } = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected();

		const createRes = await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: jsonBearer(humanToken),
			body: JSON.stringify({
				place_key: "/work/ctrl-ended",
				controller: { terminal: "ctrl-1", tab: "tab-1", since: 1000, launched: 1000 },
			}),
		});
		expect(createRes.status).toBe(201);
		const { id: towerId } = (await createRes.json()) as { id: string };

		const ctrl = await mint(url, humanToken, {
			role: "controller",
			tower_id: towerId,
			flight_id: null,
		});
		const regRes = await registerSession(url, ctrl.raw, towerId, {
			terminal: "ctrl-1",
			run_id: "run-ctrl-1",
		});
		expect(regRes.status).toBe(201);

		standIn.sendFinished("ctrl-1");
		await waitForSession(url, humanToken, towerId, `controller:${towerId}`, s => s.presence === "ended");

		const towerViewRes = await fetch(`${url}/api/v1/towers/${towerId}`, { headers: bearer(humanToken) });
		expect(towerViewRes.status).toBe(200);
		const towerView = (await towerViewRes.json()) as { controller_presence?: string };
		expect(towerView.controller_presence).toBe("ended");

		const statusRes = await fetch(`${url}/api/v1/towers/${towerId}/status`, { headers: bearer(humanToken) });
		expect(statusRes.status).toBe(200);
		const status = (await statusRes.json()) as { controller_presence?: string };
		expect(status.controller_presence).toBe("ended");

		const endRes = await fetch(`${url}/api/v1/towers/${towerId}/end`, {
			method: "POST",
			headers: bearer(humanToken),
		});
		expect(endRes.status).toBe(200);
		const agentsRes = await fetch(`${url}/api/v1/towers/${towerId}/agents`, { headers: bearer(humanToken) });
		expect(agentsRes.status).toBe(200);
		const agents = (await agentsRes.json()) as {
			agents: Array<{ kind: string; present: boolean; current_session_id: string | null; since: number }>;
		};
		const ctrlAgent = agents.agents.find(a => a.kind === "controller")!;
		expect(ctrlAgent.present).toBe(false);
		expect(ctrlAgent.current_session_id).toBeNull();
		expect(ctrlAgent.since).toBe(1000);
	});
});
