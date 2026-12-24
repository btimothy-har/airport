import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HerdrStandIn } from "../../testing/herdr-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";
import {
	cleanupStandIns, flightAgentId,
	hdrs,
	isolatedEnv,
	makeGitWorktree,
	post,
	putFlight,
	readJson,
	startStandIn,
	type StartFlightResponse,
} from "./machine-start-flight-fixture.ts";

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});

async function createTower(srv: { url: string }, token: string, body: Record<string, unknown>): Promise<string> {
	const res = await post(`${srv.url}/api/v1/towers`, token, body);
	expect(res.status).toBe(201);
	return (await readJson<{ id: string }>(res)).id;
}

describe("POST /api/v1/machine/towers/{tower_id}/flights/{flight_id}/start rollback and concurrency", () => {
	test("restarts an unplaced live session, and aborts before settle (dropping any remade copy) if ending it fails", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-unplaced");
		const goneWt = path.join(home, "gone-unplaced-wt");
		const standIn = await startStandIn(
			home,
			[],
			{ failKill: { terminal: "t2", kind: "unavailable" } },
		);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		const tw1 = await createTower(srv, human, { place_key: repo });
		standIn.standIn.setNextSnapshot([
			{ address: "t1", state: "live", labels: { "airport.tower": tw1, "airport.flight": "hawk-1" }, status: { app: "omp", state: "idle" } },
			{ address: "t2", state: "live", labels: { "airport.tower": tw1, "airport.flight": "owl-2" }, status: { app: "omp", state: "idle" } },
		]);
		standIn.standIn.dropClient();
		await standIn.standIn.waitConnected(2);
		const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);
		await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, human, { agent_id: await flightAgentId(srv, tw1, hawkId), terminal: "t1", run_id: "r1", worktree: repo });
		const owlId = await putFlight(srv, tw1, repo, "owl-2", "t2", goneWt);
		const owlTok = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: owlId })).token;
		const tk = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, title: "held", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, owlTok, { state: "claimed", text: "mine" });

		const okRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/start`, human);
		expect(okRes.status).toBe(200);
		expect((await readJson<StartFlightResponse>(okRes)).flight.terminal).toBe("tnew1");
		expect((await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, owlTok, { terminal: "t2", run_id: "r2", worktree: repo })).status).toBe(201);

		const wtRoot = path.join(home, ".airport", "wt", "repo");
		const beforeDirs = new Set(fs.readdirSync(wtRoot));
		const failRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${owlId}/start`, human);
		expect(failRes.status).toBe(502);
		const failBody = await readJson<{ error: string; message: string }>(failRes);
		expect(failBody.error).toBe("herdr_error");
		expect(failBody.message).toContain(`flight owl-2 (${owlId}): terminal t2 could not be ended`);
		expect((await readJson<{ ticket: { state: string } }>(await fetch(`${srv.url}/api/v1/tickets/${tk.id}`, { headers: hdrs(human) }))).ticket.state).toBe("claimed");
		expect(new Set(fs.readdirSync(wtRoot))).toEqual(beforeDirs);
		const flightsAfter = await readJson<{ flights: Array<{ id: string; callsign: string; terminal: string }> }>(await fetch(`${srv.url}/api/v1/towers/${tw1}/flights`, { headers: hdrs(human) }));
		expect(flightsAfter.flights.find(f => f.callsign === "owl-2")?.terminal).toBe("t2");
	}, 20_000);

	test("rolls back on launch failure (keeping existing copy, dropping remade copy, preserving back lines) and returns 409 on CAS conflict", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-roll");
		const goneWt = path.join(home, "gone-roll-wt");
		let srv!: RunningServer;
		let tw1!: string;
		let wrenId = "";
		const standIn = await startStandIn(
			home,
			[{ address: "t1", state: "finished" }, { address: "t2", state: "finished" }, { address: "t3", state: "finished" }],
			{
				failWaitExit: { terminal: "tnew1", exitCode: 1, tail: "crash in the worktree of ghost" },
				onRun: async (_params, address) => {
					if (address === "tnew2") {
						expect((await fetch(`${srv.url}/api/v1/towers/${tw1}/flights/${wrenId}`, {
							method: "PUT",
							headers: hdrs(srv.humanToken),
							body: JSON.stringify({
								callsign: "wren-3", title: "wren-3", charter: "work",
								repo: { key: repo, label: "repo", main: repo, folder: null },
								effort: "med", terminal: "t9", launched: Date.now() - 600_000,
								copy: { kind: "full", path: wt, branch: "wt/wren-3", base: "main" },
							}),
						})).status).toBe(200);
					}
				},
			},
		);
		srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		tw1 = await createTower(srv, human, { place_key: repo });
		const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);
		wrenId = await putFlight(srv, tw1, repo, "wren-3", "t3", wt);
		const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: hawkId })).token;
		const tk = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, title: "rel", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, pilot, { state: "claimed", text: "mine" });

		const exitRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/start`, human);
		expect(exitRes.status).toBe(502);
		const exitBody = await readJson<{ error: string; message: string }>(exitRes);
		expect(exitBody.error).toBe("launch_failed");
		expect(exitBody.message).toBe(`flight hawk-1 (${hawkId}) did not start (exit 1)\nBack in the queue: #${tk.id}`);
		expect(exitBody.message).not.toContain("crash in the worktree of ghost");
		expect(fs.existsSync(wt)).toBe(true);
		expect((await readJson<{ ticket: { state: string } }>(await fetch(`${srv.url}/api/v1/tickets/${tk.id}`, { headers: hdrs(human) }))).ticket.state).toBe("ready");
		const flightsRollback = await readJson<{ flights: Array<{ id: string; callsign: string; terminal: string }> }>(await fetch(`${srv.url}/api/v1/towers/${tw1}/flights`, { headers: hdrs(human) }));
		expect(flightsRollback.flights.find(f => f.callsign === "hawk-1")?.terminal).toBe("t1");

		const casRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${wrenId}/start`, human);
		expect(casRes.status).toBe(409);
		expect((await readJson<{ message: string }>(casRes)).message).toContain(`flight wren-3 (${wrenId}) was started by another command`);

		const home2 = mkHome();
		const { repo: repo2 } = makeGitWorktree(home2, "wt-base2");
		const standIn2 = await startStandIn(home2, [{ address: "t1", state: "finished" }], {
			failWaitExit: { terminal: "tnew1", exitCode: 1, tail: "boom" },
		});
		const srv2 = await startServer(home2, isolatedEnv(home2, { AIRPORT_HERDR_SOCKET: standIn2.sockPath }));
		await standIn2.waitConnected();
		const tw2 = await createTower(srv2, srv2.humanToken, { place_key: repo2 });
		const owlId = await putFlight(srv2, tw2, repo2, "owl-2", "t1", goneWt);
		const wtRoot2 = path.join(home2, ".airport", "wt", "repo");
		const before2 = new Set(fs.readdirSync(wtRoot2));
		const dropRes = await post(`${srv2.url}/api/v1/machine/towers/${tw2}/flights/${owlId}/start`, srv2.humanToken);
		expect(dropRes.status).toBe(502);
		expect(new Set(fs.readdirSync(wtRoot2))).toEqual(before2);
	}, 25_000);

	test("serializes concurrent starts for the same flight so one succeeds and the second is refused", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-conc");
		let standInRef!: HerdrStandIn;
		const standIn = await startStandIn(home, [{ address: "t1", state: "finished" }], {
			onRun: (params, address) => {
				standInRef.sendStarted(address, { app: "omp", state: "idle" }, Date.now(), params.labels as Record<string, string>);
			},
		});
		standInRef = standIn.standIn;
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		const tw1 = await createTower(srv, human, { place_key: repo });
		const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);

		const [a, b] = await Promise.all([
			post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/start`, human),
			post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/start`, human),
		]);
		const [okResp, conflictResp] = a.status === 200 ? [a, b] : [b, a];
		expect(okResp.status).toBe(200);
		expect(conflictResp.status).toBe(409);
		expect((await readJson<{ message: string }>(conflictResp)).message).toBe(`flight hawk-1 (${hawkId}) is already running as tnew1`);
		expect(standIn.calls.filter(c => c.method === "terminal.run")).toHaveLength(1);
	}, 15_000);

	test("nests under a live controller, ignores kill failure on finished terminals, keeps remade copy when still_running, and redacts post-wait worktree conflicts", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-parent");
		const standIn = await startStandIn(
			home,
			[
				{ address: "tctrl", state: "live", status: { app: "omp", state: "idle" } },
				{ address: "t1", state: "finished" },
			],
			{ failKill: { terminal: "t1", kind: "unavailable" } },
		);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		const tw1 = await createTower(srv, human, { place_key: repo });
		expect((await fetch(`${srv.url}/api/v1/towers/${tw1}`, {
			method: "PATCH",
			headers: hdrs(human),
			body: JSON.stringify({ controller: { terminal: "tctrl", tab: "tab1", since: Date.now(), launched: Date.now() } }),
		})).status).toBe(200);
		const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);
		standIn.standIn.setNextSnapshot([
			{ address: "tctrl", state: "live", labels: { "airport.tower": tw1, "airport.role": "controller" }, status: { app: "omp", state: "idle" } },
			{ address: "t1", state: "finished" },
		]);
		standIn.standIn.dropClient();
		await standIn.standIn.waitConnected(2);

		const okRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/start`, human);
		expect(okRes.status).toBe(200);
		const runCall = standIn.calls.find(c => c.method === "terminal.run");
		expect(runCall?.params?.parent).toBe("tctrl");

		const home2 = mkHome();
		const { repo: repo2 } = makeGitWorktree(home2, "wt-still");
		let srv2!: RunningServer;
		let tw2!: string;
		let owlId2 = "";
		const standIn2 = await startStandIn(home2, [{ address: "t1", state: "finished" }], {
			failEndAfterExit: ["tnew1"],
			onRun: async (_params, address) => {
				if (address === "tnew1") {
					expect((await fetch(`${srv2.url}/api/v1/towers/${tw2}/flights/${owlId2}`, {
						method: "PUT",
						headers: hdrs(srv2.humanToken),
						body: JSON.stringify({
							callsign: "owl-2", title: "owl-2", charter: "work",
							repo: { key: repo2, label: "repo", main: repo2, folder: null },
							effort: "med", terminal: "t9", launched: Date.now() - 600_000,
							copy: { kind: "full", path: path.join(home2, "gone-still"), branch: "wt/owl-2", base: "main" },
						}),
					})).status).toBe(200);
				}
			},
		});
		srv2 = await startServer(home2, isolatedEnv(home2, { AIRPORT_HERDR_SOCKET: standIn2.sockPath }));
		await standIn2.waitConnected();
		tw2 = await createTower(srv2, srv2.humanToken, { place_key: repo2 });
		owlId2 = await putFlight(srv2, tw2, repo2, "owl-2", "t1", path.join(home2, "gone-still"));
		const wtRoot2 = path.join(home2, ".airport", "wt", "repo");
		const before2 = new Set(fs.readdirSync(wtRoot2));
		const stillRes = await post(`${srv2.url}/api/v1/machine/towers/${tw2}/flights/${owlId2}/start`, srv2.humanToken);
		expect(stillRes.status).toBe(409);
		const stillBody = await readJson<{ message: string }>(stillRes);
		expect(stillBody.message).toContain("may still run");
		const after2 = fs.readdirSync(wtRoot2).filter(d => !before2.has(d));
		expect(after2).toHaveLength(1);

		const home3 = mkHome();
		const { repo: repo3, wt: wt3 } = makeGitWorktree(home3, "wt-post");
		const otherRepo = path.join(home3, "other-repo");
		fs.mkdirSync(otherRepo, { recursive: true });
		const sharedDir = path.join(home3, "shared-post");
		fs.mkdirSync(sharedDir, { recursive: true });
		const sharedLink = path.join(home3, "shared-post-link");
		fs.symlinkSync(sharedDir, sharedLink);
		let srv3!: RunningServer;
		let tw3a!: string, hawkId3 = "";
		let postedSession = false;
		const standIn3 = await startStandIn(
			home3,
			[],
			{
				onWait: async (address) => {
					if (!address.startsWith("tnew") || postedSession) return;
					postedSession = true;
					expect((await post(`${srv3.url}/api/v1/towers/${tw3a}/sessions`, srv3.humanToken, {
						agent_id: await flightAgentId(srv3, tw3a, hawkId3),
						terminal: address,
						run_id: "rnew",
						worktree: sharedDir,
					})).status).toBe(201);
				},
			},
		);
		srv3 = await startServer(home3, isolatedEnv(home3, { AIRPORT_HERDR_SOCKET: standIn3.sockPath }));
		await standIn3.waitConnected();
		const h3 = srv3.humanToken;
		tw3a = await createTower(srv3, h3, { place_key: repo3 });
		const tw3b = await createTower(srv3, h3, { place_key: otherRepo, label: "secret-tower" });
		standIn3.standIn.setNextSnapshot([
			{ address: "t1", state: "finished", labels: { "airport.tower": tw3a, "airport.flight": "hawk-1" } },
			{ address: "t2", state: "live", labels: { "airport.tower": tw3b, "airport.flight": "jay-2" }, status: { app: "omp", state: "idle" } },
		]);
		standIn3.standIn.dropClient();
		await standIn3.standIn.waitConnected(2);
		hawkId3 = await putFlight(srv3, tw3a, repo3, "hawk-1", "t1", wt3);
		const jayId3 = await putFlight(srv3, tw3b, otherRepo, "jay-2", "t2", sharedLink);
		expect((await post(`${srv3.url}/api/v1/towers/${tw3b}/sessions`, h3, { agent_id: await flightAgentId(srv3, tw3b, jayId3), terminal: "t2", run_id: "r2", worktree: sharedLink })).status).toBe(201);
		const ctrl3 = (await mintTokenFile(srv3, { role: "controller", tower_id: tw3a, flight_id: null })).token;
		const postWaitRes = await post(`${srv3.url}/api/v1/machine/towers/${tw3a}/flights/${hawkId3}/start`, ctrl3);
		expect(postWaitRes.status).toBe(409);
		const postWaitBody = await readJson<{ message: string }>(postWaitRes);
		expect(postWaitBody.message).toContain(`flight hawk-1 (${hawkId3}) did not start: it went back into`);
		expect(postWaitBody.message).toContain("a flight of another tower");
		expect(postWaitBody.message).not.toContain("secret-tower");
	}, 25_000);
});
