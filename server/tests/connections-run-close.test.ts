import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { startHerdrStandIn, type HerdrStandIn, type StandInTerminal } from "../../testing/herdr-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";
import { isolatedEnv, makeGitWorktree } from "./machine-start-flight-fixture.ts";

interface ConnectionRecord {
	connection_id: number;
	role: "human" | "controller" | "pilot";
	session_key: string | null;
}

const aborters: AbortController[] = [];
const standIns: HerdrStandIn[] = [];

afterEach(async () => {
	while (aborters.length) aborters.pop()!.abort();
	await cleanupTestServers();
	while (standIns.length) await standIns.pop()!.close();
});

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });
const jsonBearer = (tok: string) => ({ "content-type": "application/json", authorization: `Bearer ${tok}` });

async function openSse(url: string, tok: string, query = "") {
	const ac = new AbortController();
	aborters.push(ac);
	const res = await fetch(`${url}/api/v1/events${query}`, { headers: bearer(tok), signal: ac.signal });
	return { res, close: () => ac.abort() };
}

async function waitForCount(url: string, tok: string, towerId: string, expected: number, timeoutMs = 2000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const res = await fetch(`${url}/api/v1/towers/${towerId}/connections`, { headers: bearer(tok) });
		if (res.status === 200) {
			const body = (await res.json()) as { connections: ConnectionRecord[] };
			if (body.connections.length === expected) return body.connections;
		}
		await Bun.sleep(20); // Poll subprocess until async TCP disconnect drops the registry guard.
	}
	const last = (await (await fetch(`${url}/api/v1/towers/${towerId}/connections`, { headers: bearer(tok) })).json()) as {
		connections: ConnectionRecord[];
	};
	expect(last.connections.length).toBe(expected);
	return last.connections;
}

async function waitEof(res: Response, timeoutMs = 2000): Promise<"eof" | "timeout"> {
	const reader = res.body!.getReader();
	while (true) {
		const next = await Promise.race([
			reader.read(),
			Bun.sleep(timeoutMs).then(() => ({ done: false, value: undefined, timedOut: true })), // Guard against hung SSE stream from real subprocess.
		]);
		if ("timedOut" in next) return "timeout";
		if (next.done) return "eof";
	}
}

describe("events stream agent_id binding and run-close triggers", () => {
	test("rejects session_key across roles and human run_id with 400", async () => {
		const srv = await startServer(mkHome());
		const towerRes = await fetch(`${srv.url}/api/v1/towers`, {
			method: "POST",
			headers: jsonBearer(srv.humanToken),
			body: JSON.stringify({ place_key: "/work/r-bad-query" }),
		});
		expect(towerRes.status).toBe(201);
		const { id: towerId } = (await towerRes.json()) as { id: string };
		const flightRes = await fetch(`${srv.url}/api/v1/towers/${towerId}/flights`, {
			method: "POST",
			headers: jsonBearer(srv.humanToken),
			body: JSON.stringify({
				callsign: "owl-1",
				title: "owl-1",
				charter: "work",
				terminal: "p1",
				launched: 1000,
				repo: { key: "/work/r-bad-query", label: "repo", main: "/work/r-bad-query" },
				copy: { kind: "full", path: "/work/r-bad-query/wt", branch: "wt/owl-1", base: "main" },
			}),
		});
		expect(flightRes.status).toBe(201);
		const { id: flightId } = (await flightRes.json()) as { id: string };
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: towerId, flight_id: null });
		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: flightId });

		for (const [tok, qs] of [
			[srv.humanToken, `?session_key=${towerId}/owl-1@p1`],
			[ctrl.token, `?session_key=controller:${towerId}`],
			[ctrl.token, "?session_key=%20"],
			[pilot.token, `?session_key=${towerId}/owl-1@p1`],
			[srv.humanToken, "?run_id=r1"],
		] as const) {
			expect((await openSse(srv.url, tok, qs)).res.status, qs).toBe(400);
		}
	});

	test("closes pilot run-bound SSE streams on replacement, restart, close, and terminal reconcile", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-owl");
		const binDir = path.join(home, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		fs.writeFileSync(path.join(binDir, "herdr-app"), "#!/bin/sh\nprintf '{}'\n", { mode: 0o755 });

		let seq = 1;
		const terms = new Map<string, StandInTerminal>([
			["p1", { address: "p1", state: "live", status: { app: "omp", state: "idle" }, labels: { "herdr.tab": "tab-1" }, argv: [], cwd: wt }],
			["p2", { address: "p2", state: "live", status: { app: "omp", state: "idle" }, labels: { "herdr.tab": "tab-2" }, argv: [], cwd: wt }],
		]);
		let standIn!: HerdrStandIn;
		standIn = await startHerdrStandIn(home, Array.from(terms.values()), (req, reply, fail) => {
			const addr = typeof req.params?.terminal === "string" ? req.params.terminal : "";
			if (req.method === "terminal.run") {
				const address = `run${++seq}`;
				const labels = (req.params?.labels ?? {}) as Record<string, string>;
				const term: StandInTerminal = { address, state: "live", labels, argv: [], cwd: wt };
				terms.set(address, term);
				standIn.setNextSnapshot(Array.from(terms.values()));
				standIn.sendStarted(address, null, null, labels);
				reply(term);
			} else if (req.method === "terminal.get") {
				const cur = terms.get(addr);
				if (!cur) return fail("not_found", `${addr} not found`);
				reply(cur);
			} else if (req.method === "terminal.kill") {
				const cur = terms.get(addr);
				if (cur) cur.state = "finished";
				standIn.setNextSnapshot(Array.from(terms.values()));
				reply(cur ?? { address: addr, state: "finished", labels: {}, argv: [], cwd: wt });
			} else if (req.method === "terminal.wait") {
				const ended = terms.get(addr)?.state !== "live";
				reply({ terminal: addr, ended, reason: ended ? "exit" : "timeout", exit_code: ended ? 0 : null, signal: null, status: null, turn: 0 });
			} else if (req.method === "terminal.rm") {
				terms.delete(addr);
				standIn.setNextSnapshot(Array.from(terms.values()));
				standIn.sendRemoved(addr);
				reply({ removed: addr });
			} else {
				reply({});
			}
		});
		standIns.push(standIn);

		const srv = await startServer(home, {
			...isolatedEnv(home),
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			PATH: `${binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const towerRes = await fetch(`${srv.url}/api/v1/towers`, {
			method: "POST",
			headers: jsonBearer(srv.humanToken),
			body: JSON.stringify({ place_key: repo }),
		});
		expect(towerRes.status).toBe(201);
		const { id: towerId } = (await towerRes.json()) as { id: string };
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: towerId, flight_id: null });

		const createFlight = async (callsign: string, terminal: string, copyPath: string) => {
			const res = await fetch(`${srv.url}/api/v1/towers/${towerId}/flights`, {
				method: "POST",
				headers: jsonBearer(ctrl.token),
				body: JSON.stringify({
					callsign,
					title: callsign,
					charter: "work",
					repo: { key: repo, label: "repo", main: repo, folder: null },
					effort: "med",
					terminal,
					launched: Date.now(),
					copy: { kind: "full", path: copyPath, branch: `wt/${callsign}`, base: "main" },
				}),
			});
			expect(res.status).toBe(201);
			return (await res.json()) as { id: string; pilot_agent_id: string };
		};

		const f1 = await createFlight("owl-1", "p1", wt);
		standIn.sendLabels("p1", { "herdr.tab": "tab-1", "airport.tower": towerId, "airport.flight": "owl-1" });
		const pilot1 = await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: f1.id });

		const postSess = (tok: string, body: Record<string, unknown>) =>
			fetch(`${srv.url}/api/v1/towers/${towerId}/sessions`, {
				method: "POST",
				headers: jsonBearer(tok),
				body: JSON.stringify(body),
			});

		// 1. Replacement closes the superseded run's stream; stale run_id gets 409.
		expect((await postSess(pilot1.token, { terminal: "p1", run_id: "run_1", worktree: wt })).status).toBe(201);
		expect((await openSse(srv.url, pilot1.token, "?run_id=run_stale")).res.status).toBe(409);
		const stream1 = await openSse(srv.url, pilot1.token, "?run_id=run_1");
		expect(stream1.res.status).toBe(200);
		await waitForCount(srv.url, srv.humanToken, towerId, 1);

		// Register run_2 pointing at main repo so restart can supersede it without waiting on terminal death.
		expect((await postSess(pilot1.token, { terminal: "p1", run_id: "run_2", worktree: repo })).status).toBe(201);
		expect(await waitEof(stream1.res)).toBe("eof");
		await waitForCount(srv.url, srv.humanToken, towerId, 0);

		// 2. Flight restart closes the live run_2 stream.
		const stream2 = await openSse(srv.url, pilot1.token, "?run_id=run_2");
		expect(stream2.res.status).toBe(200);
		await waitForCount(srv.url, srv.humanToken, towerId, 1);
		const restartRes = await fetch(`${srv.url}/api/v1/machine/towers/${towerId}/flights/${f1.id}/start`, {
			method: "POST",
			headers: bearer(ctrl.token),
		});
		expect(restartRes.status).toBe(200);
		expect(await waitEof(stream2.res)).toBe("eof");
		await waitForCount(srv.url, srv.humanToken, towerId, 0);

		// 3. Flight close closes the restarted run's stream.
		const f1AfterRestart = (await (await fetch(`${srv.url}/api/v1/towers/${towerId}/flights`, { headers: bearer(ctrl.token) })).json()) as {
			flights: Array<{ id: string; terminal: string }>;
		};
		const restartedTerm = f1AfterRestart.flights.find(f => f.id === f1.id)!.terminal;
		const pilot1Restarted = await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: f1.id });
		expect((await postSess(pilot1Restarted.token, { terminal: restartedTerm, run_id: "run_3", worktree: wt })).status).toBe(201);
		const stream3 = await openSse(srv.url, pilot1Restarted.token, "?run_id=run_3");
		expect(stream3.res.status).toBe(200);
		await waitForCount(srv.url, srv.humanToken, towerId, 1);
		const closeRes = await fetch(`${srv.url}/api/v1/machine/towers/${towerId}/flights/${f1.id}/close`, {
			method: "POST",
			headers: bearer(ctrl.token),
		});
		expect(closeRes.status).toBe(200);
		expect(await waitEof(stream3.res)).toBe("eof");
		await waitForCount(srv.url, srv.humanToken, towerId, 0);

		// 4. Terminal reconcile closes the run-bound stream when Herdr reports the terminal finished.
		const wt2 = path.join(home, "wt-jay");
		const f2 = await createFlight("jay-2", "p2", wt2);
		const pilot2 = await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: f2.id });
		expect((await postSess(pilot2.token, { terminal: "p2", run_id: "run_4", worktree: wt2 })).status).toBe(201);
		const stream4 = await openSse(srv.url, pilot2.token, "?run_id=run_4");
		expect(stream4.res.status).toBe(200);
		await waitForCount(srv.url, srv.humanToken, towerId, 1);
		standIn.sendFinished("p2", "exited", 0);
		expect(await waitEof(stream4.res)).toBe("eof");
		await waitForCount(srv.url, srv.humanToken, towerId, 0);
	});
});
