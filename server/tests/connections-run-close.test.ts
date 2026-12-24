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
	return fetch(`${url}/api/v1/events${query}`, { headers: bearer(tok), signal: ac.signal });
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
	test("rejects session_key and human run_id with 400", async () => {
		const srv = await startServer(mkHome());
		for (const query of ["?session_key=t1/owl-1@p1", "?run_id=r1"]) {
			expect((await openSse(srv.url, srv.humanToken, query)).status, query).toBe(400);
		}
	});

	test("closes a pilot's run-bound SSE stream on flight restart and close", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-owl");
		const binDir = path.join(home, "bin");
		fs.mkdirSync(binDir, { recursive: true });
		fs.writeFileSync(path.join(binDir, "herdr-app"), "#!/bin/sh\nprintf '{}'\n", { mode: 0o755 });

		let seq = 1;
		const terms = new Map<string, StandInTerminal>([
			["p1", { address: "p1", state: "live", status: { app: "omp", state: "idle" }, labels: { "herdr.tab": "tab-1" }, argv: [], cwd: wt }],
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

		const flightRes = await fetch(`${srv.url}/api/v1/towers/${towerId}/flights`, {
			method: "POST",
			headers: jsonBearer(ctrl.token),
			body: JSON.stringify({
				callsign: "owl-1",
				title: "owl-1",
				charter: "work",
				repo: { key: repo, label: "repo", main: repo, folder: null },
				effort: "med",
				terminal: "p1",
				launched: Date.now(),
				copy: { kind: "full", path: wt, branch: "wt/owl-1", base: "main" },
			}),
		});
		expect(flightRes.status).toBe(201);
		const { id: flightId } = (await flightRes.json()) as { id: string };
		standIn.sendLabels("p1", { "herdr.tab": "tab-1", "airport.tower": towerId, "airport.flight": flightId });
		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: flightId });

		const postSess = (tok: string, body: Record<string, unknown>) =>
			fetch(`${srv.url}/api/v1/towers/${towerId}/sessions`, {
				method: "POST",
				headers: jsonBearer(tok),
				body: JSON.stringify(body),
			});

		// Register the first run against the main repo so restart need not wait for terminal death.
		expect((await postSess(pilot.token, { terminal: "p1", run_id: "run_1", worktree: repo })).status).toBe(201);
		const beforeRestart = await openSse(srv.url, pilot.token, "?run_id=run_1");
		expect(beforeRestart.status).toBe(200);
		await waitForCount(srv.url, srv.humanToken, towerId, 1);
		const restartRes = await fetch(`${srv.url}/api/v1/machine/towers/${towerId}/flights/${flightId}/start`, {
			method: "POST",
			headers: bearer(ctrl.token),
		});
		expect(restartRes.status).toBe(200);
		expect(await waitEof(beforeRestart)).toBe("eof");
		await waitForCount(srv.url, srv.humanToken, towerId, 0);

		// Flight close closes the restarted run's stream.
		const afterRestart = (await (await fetch(`${srv.url}/api/v1/towers/${towerId}/flights`, { headers: bearer(ctrl.token) })).json()) as {
			flights: Array<{ id: string; terminal: string }>;
		};
		const restartedTerm = afterRestart.flights.find(f => f.id === flightId)!.terminal;
		const restartedPilot = await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: flightId });
		expect((await postSess(restartedPilot.token, { terminal: restartedTerm, run_id: "run_2", worktree: wt })).status).toBe(201);
		const beforeClose = await openSse(srv.url, restartedPilot.token, "?run_id=run_2");
		expect(beforeClose.status).toBe(200);
		await waitForCount(srv.url, srv.humanToken, towerId, 1);
		const closeRes = await fetch(`${srv.url}/api/v1/machine/towers/${towerId}/flights/${flightId}/close`, {
			method: "POST",
			headers: bearer(ctrl.token),
		});
		expect(closeRes.status).toBe(200);
		expect(await waitEof(beforeClose)).toBe("eof");
		await waitForCount(srv.url, srv.humanToken, towerId, 0);
	});
});
