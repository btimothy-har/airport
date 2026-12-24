import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { cleanupTestServers, mintTokenFile, mkHome, type RunningServer, startServer } from "../../testing/server.ts";
import {
	cleanupStandIns,
	flightAgentId,
	hdrs,
	isolatedEnv,
	makeGitWorktree,
	post,
	putFlight,
	readJson,
	runGit,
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

describe("POST /api/v1/machine/towers/{tower_id}/flights/{flight_id}/start", () => {
	test("enforces auth, preconditions, 503 when disconnected, and refuses running or starting flights", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-pre");
		const srv = await startServer(home, isolatedEnv(home));
		const human = srv.humanToken;
		const tw1 = await createTower(srv, human, { place_key: repo });
		const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);
		const pilotTok = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: hawkId })).token;
		const otherRepo = fs.mkdtempSync(path.join(home, "other-"));
		const twOther = await createTower(srv, human, { place_key: otherRepo });
		const otherCtrl = (await mintTokenFile(srv, { role: "controller", tower_id: twOther, flight_id: null })).token;

		const url = `${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/start`;
		expect((await fetch(url, { method: "POST" })).status).toBe(401);
		expect((await post(url, pilotTok)).status).toBe(403);
		expect((await post(url, otherCtrl)).status).toBe(403);
		const disc = await post(url, human);
		expect(disc.status).toBe(503);
		expect((await readJson<{ error: string }>(disc)).error).toBe("herdr_unavailable");
		expect((await readJson<{ flights: Array<{ id: string; callsign: string; terminal: string }> }>(await fetch(`${srv.url}/api/v1/towers/${tw1}/flights`, { headers: hdrs(human) }))).flights).toEqual([
			expect.objectContaining({ callsign: "hawk-1", terminal: "t1" }),
		]);
		expect(fs.existsSync(wt)).toBe(true);

		const home2 = mkHome();
		const { repo: repo2, wt: wt2 } = makeGitWorktree(home2, "wt-run");
		const standIn = await startStandIn(home2, []);
		const srv2 = await startServer(home2, isolatedEnv(home2, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const h2 = srv2.humanToken;
		const tw2a = await createTower(srv2, h2, { place_key: repo2 });
		const endedPlace = fs.mkdtempSync(path.join(home2, "ended-"));
		const tw2b = await createTower(srv2, h2, { place_key: endedPlace });
		standIn.standIn.setNextSnapshot([
			{ address: "t1", state: "live", labels: { "airport.tower": tw2a, "airport.flight": "hawk-1" }, status: { app: "omp", state: "idle" } },
			{ address: "t2", state: "live", labels: { "airport.tower": tw2a, "airport.flight": "owl-2" }, status: null },
			{ address: "t3", state: "live", labels: { "airport.tower": tw2a, "airport.flight": "jay-3" }, status: { app: "omp", state: "idle" } },
		]);
		standIn.standIn.dropClient();
		await standIn.standIn.waitConnected(2);
		expect((await post(`${srv2.url}/api/v1/towers/${tw2b}/end`, h2, {})).status).toBe(200);

		expect((await post(`${srv2.url}/api/v1/machine/towers/${tw2a}/flights/hawk-1/start`, h2)).status).toBe(400);
		const missTower = await post(`${srv2.url}/api/v1/machine/towers/missing/flights/${hawkId}/start`, h2);
		expect(missTower.status).toBe(404);
		expect((await readJson<{ message: string }>(missTower)).message).toBe("tower 'missing' not found");
		const missFlight = await post(`${srv2.url}/api/v1/machine/towers/${tw2a}/flights/fl_0000000000000000/start`, h2);
		expect(missFlight.status).toBe(404);
		expect((await readJson<{ message: string }>(missFlight)).message).toBe("no flight fl_0000000000000000");
		const ended = await post(`${srv2.url}/api/v1/machine/towers/${tw2b}/flights/${hawkId}/start`, h2);
		expect(ended.status).toBe(409);
		expect((await readJson<{ message: string }>(ended)).message).toBe(`tower '${tw2b}' has ended`);

		const hawkId2a = await putFlight(srv2, tw2a, repo2, "hawk-1", "t1", wt2);
		await post(`${srv2.url}/api/v1/towers/${tw2a}/sessions`, h2, {
			agent_id: await flightAgentId(srv2, tw2a, hawkId2a),
			terminal: "t1",
			run_id: "r1",
			worktree: wt2,
		});
		const owlId2a = await putFlight(srv2, tw2a, repo2, "owl-2", "t2", wt2, { launched: Date.now() });
		const jayId2a = await putFlight(srv2, tw2a, repo2, "jay-3", "t3", wt2);
		expect(
			(
				await post(`${srv2.url}/api/v1/towers/${tw2a}/sessions`, h2, {
					agent_id: await flightAgentId(srv2, tw2a, jayId2a),
					terminal: "t3",
					run_id: "r3",
				})
			).status,
		).toBe(201);

		for (const [flightId, callsign, term] of [[hawkId2a, "hawk-1", "t1"], [owlId2a, "owl-2", "t2"], [jayId2a, "jay-3", "t3"]] as const) {
			const res = await post(`${srv2.url}/api/v1/machine/towers/${tw2a}/flights/${flightId}/start`, h2);
			expect(res.status).toBe(409);
			expect((await readJson<{ message: string }>(res)).message).toBe(`flight ${callsign} (${flightId}) is already running as ${term}`);
		}
		expect(standIn.calls).toEqual([]);
	}, 15_000);

	test("continues existing copy under SettlingGuard, releases claimed and blocked tickets only for the ended session, and reports assigned tickets", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-cont");
		const otherRepo = path.join(home, "other-repo");
		fs.mkdirSync(otherRepo, { recursive: true });

		const standIn = await startStandIn(
			home,
			[{ address: "t1", state: "finished" }],
			{ emitEndedOnKill: true },
		);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		const tw1 = await createTower(srv, human, { place_key: repo });
		const tw2 = await createTower(srv, human, { place_key: otherRepo });
		const hawkId1 = await putFlight(srv, tw1, repo, "hawk-1", "t0", wt);
		const hawkId2 = await putFlight(srv, tw2, otherRepo, "hawk-1", "t1", wt);
		const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: tw1, flight_id: null })).token;
		const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: hawkId1 })).token;
		const otherTowerPilot = (await mintTokenFile(srv, { role: "pilot", tower_id: tw2, flight_id: hawkId2 })).token;

		const earlierHeld = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, title: "earlier", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${earlierHeld.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${earlierHeld.id}/updates`, pilot, { state: "claimed", text: "earlier" });

		expect((await fetch(`${srv.url}/api/v1/towers/${tw1}/flights/${hawkId1}`, {
			method: "PUT",
			headers: hdrs(human),
			body: JSON.stringify({
				callsign: "hawk-1", title: "hawk-1", charter: "work",
				repo: { key: repo, label: "repo", main: repo, folder: null },
				effort: "med", terminal: "t1", launched: Date.now() - 600_000,
				copy: { kind: "full", path: wt, branch: "wt/hawk-1", base: "main" },
			}),
		})).status).toBe(200);
		await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, pilot, { terminal: "t1", run_id: "r1", worktree: wt });

		const held = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, title: "held", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${held.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${held.id}/updates`, pilot, { state: "claimed", text: "mine" });

		const blocked = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, title: "blocked", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${blocked.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${blocked.id}/updates`, pilot, { state: "claimed", text: "mine" });
		await post(`${srv.url}/api/v1/tickets/${blocked.id}/updates`, pilot, { state: "blocked", text: "waiting" });

		const otherHeld = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: otherRepo, title: "other", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${otherHeld.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${otherHeld.id}/updates`, otherTowerPilot, { state: "claimed", text: "other" });

		const assigned = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, title: "assigned", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${assigned.id}/updates`, human, { state: "ready", text: "go" });
		expect((await fetch(`${srv.url}/api/v1/tickets/${assigned.id}/assignment`, { method: "PUT", headers: hdrs(ctrl), body: JSON.stringify({ flight_id: hawkId1 }) })).status).toBe(200);

		const res = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId1}/start`, ctrl);
		expect(res.status).toBe(200);
		const body = await readJson<StartFlightResponse>(res);
		expect(body.remade_copy).toBe(false);
		expect(body.released_tickets).toEqual([held.id, blocked.id]);
		expect(body.unclaimed_assigned_tickets).toEqual([assigned.id]);
		expect(body.flight.terminal).toBe("tnew1");
		expect(body.flight.copy.path).toBe(wt);
		expect(body.text).toContain(`started hawk-1 (${hawkId1}) again as tnew1 in ${wt}`);
		expect(body.text).toContain(`Back in the queue: #${held.id}, #${blocked.id}`);
		expect(body.text).toContain(`Assigned to its earlier session and not claimed: #${assigned.id}: assign them again`);

		const runCall = standIn.calls.find(c => c.method === "terminal.run");
		expect(((runCall?.params?.argv as string[] | undefined) ?? []).join(" ")).toContain("--continue");

		for (const id of [held.id, blocked.id]) {
			const view = await readJson<{ ticket: { state: string }; updates: Array<{ text: string }> }>(
				await fetch(`${srv.url}/api/v1/tickets/${id}`, { headers: hdrs(human) }),
			);
			expect(view.ticket.state).toBe("ready");
			expect(view.updates.at(-1)?.text).toBe("the flight was started again");
		}
		const earlierView = await readJson<{ ticket: { state: string } }>(
			await fetch(`${srv.url}/api/v1/tickets/${earlierHeld.id}`, { headers: hdrs(human) }),
		);
		expect(earlierView.ticket.state).toBe("ready");
		for (const id of [otherHeld.id]) {
			const view = await readJson<{ ticket: { state: string } }>(
				await fetch(`${srv.url}/api/v1/tickets/${id}`, { headers: hdrs(human) }),
			);
			expect(view.ticket.state).toBe("claimed");
		}

		const sessions = await readJson<{ sessions: Array<{ key: string; presence: string }> }>(
			await fetch(`${srv.url}/api/v1/towers/${tw1}/sessions`, { headers: hdrs(human) }),
		);
		expect(sessions.sessions.find(s => s.key === `${tw1}/hawk-1@t1`)?.presence).toBe("ended");
	}, 20_000);

	test("remakes a missing copy from the default branch before teardown and leaves old state untouched when copy creation fails", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-gone");
		fs.rmSync(wt, { recursive: true, force: true });
		const customWtRoot = path.join(home, "custom-wts");
		fs.mkdirSync(customWtRoot, { recursive: true });

		const standIn = await startStandIn(home, [{ address: "t1", state: "finished" }]);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		const tw1 = await createTower(srv, human, { place_key: repo });
		expect((await fetch(`${srv.url}/api/v1/places`, {
			method: "PUT",
			headers: hdrs(human),
			body: JSON.stringify({ folder: repo, worktree_folder: customWtRoot, extra_paths: [] }),
		})).status).toBe(200);
		const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);

		const res = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/start`, human);
		expect(res.status).toBe(200);
		const body = await readJson<StartFlightResponse>(res);
		expect(body.remade_copy).toBe(true);
		expect(body.flight.copy.path).not.toBe(wt);
		expect(body.flight.copy.path.startsWith(fs.realpathSync(customWtRoot))).toBe(true);
		expect(fs.existsSync(path.join(body.flight.copy.path, ".git"))).toBe(true);
		expect(body.flight.copy.branch.startsWith("wt/")).toBe(true);
		expect(body.flight.copy.base).toBe("refs/heads/main");
		expect(runGit(body.flight.copy.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(body.flight.copy.branch);
		expect(body.text).toContain(`Its working copy ${wt} was gone: made ${body.flight.copy.path}; the branches stay in the repository`);
		const runCall = standIn.calls.find(c => c.method === "terminal.run");
		expect(((runCall?.params?.argv as string[] | undefined) ?? []).join(" ")).not.toContain("--continue");

		const brokenRepo = path.join(home, "not-a-repo");
		fs.mkdirSync(brokenRepo, { recursive: true });
		const wrenId = await putFlight(srv, tw1, brokenRepo, "wren-2", "t2", path.join(home, "missing-wt"));
		const wrenTok = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: wrenId })).token;
		const tk = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, title: "keep", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, wrenTok, { state: "claimed", text: "mine" });

		const callsBefore = standIn.calls.length;
		const failRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${wrenId}/start`, human);
		expect(failRes.status).toBe(502);
		expect((await readJson<{ error: string }>(failRes)).error).toBe("worktree_failed");
		expect(standIn.calls.length).toBe(callsBefore);
		expect((await readJson<{ ticket: { state: string } }>(await fetch(`${srv.url}/api/v1/tickets/${tk.id}`, { headers: hdrs(human) }))).ticket.state).toBe("claimed");
	}, 20_000);

	test("refuses a shared worktree before teardown with exact same-tower words and redacts other-tower names for controller callers", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-shared");
		const repoOther = path.join(home, "other-repo");
		fs.mkdirSync(repoOther, { recursive: true });
		const standIn = await startStandIn(home, []);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		const tw1 = await createTower(srv, human, { place_key: repo });
		const tw2 = await createTower(srv, human, { place_key: repoOther, label: "secret-tower" });
		standIn.standIn.setNextSnapshot([
			{ address: "t1", state: "finished", labels: { "airport.tower": tw1, "airport.flight": "hawk-1" } },
			{ address: "t2", state: "live", labels: { "airport.tower": tw1, "airport.flight": "owl-2" }, status: { app: "omp", state: "idle" } },
			{ address: "t3", state: "live", labels: { "airport.tower": tw2, "airport.flight": "jay-3" }, status: { app: "omp", state: "idle" } },
		]);
		standIn.standIn.dropClient();
		await standIn.standIn.waitConnected(2);
		const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);
		const owlId = await putFlight(srv, tw1, repo, "owl-2", "t2", wt);
		const jayId = await putFlight(srv, tw2, repoOther, "jay-3", "t3", wt);
		const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: tw1, flight_id: null })).token;

		await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, human, {
			agent_id: await flightAgentId(srv, tw1, owlId),
			terminal: "t2",
			run_id: "r2",
			worktree: wt,
		});
		const sameTowerRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/start`, ctrl);
		expect(sameTowerRes.status).toBe(409);
		expect((await readJson<{ message: string }>(sameTowerRes)).message).toBe(
			`flight hawk-1 (${hawkId}): its worktree ${wt} is the worktree of owl-2 (${owlId}) (t2): bring it to the user`,
		);

		expect((await fetch(`${srv.url}/api/v1/towers/${tw1}/flights/${owlId}`, { method: "DELETE", headers: hdrs(human) })).status).toBe(204);
		standIn.standIn.setNextSnapshot([
			{ address: "t1", state: "finished", labels: { "airport.tower": tw1, "airport.flight": "hawk-1" } },
			{ address: "t3", state: "live", labels: { "airport.tower": tw2, "airport.flight": "jay-3" }, status: { app: "omp", state: "idle" } },
		]);
		standIn.standIn.dropClient();
		await standIn.standIn.waitConnected(3);
		await post(`${srv.url}/api/v1/towers/${tw2}/sessions`, human, {
			agent_id: await flightAgentId(srv, tw2, jayId),
			terminal: "t3",
			run_id: "r3",
			worktree: wt,
		});

		const ctrlRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/start`, ctrl);
		expect(ctrlRes.status).toBe(409);
		const ctrlBody = await readJson<{ message: string }>(ctrlRes);
		expect(ctrlBody.message).toBe(`flight hawk-1 (${hawkId}): its worktree ${wt} is the worktree of a flight of another tower: bring it to the user`);
		expect(ctrlBody.message).not.toContain("secret-tower");

		const humanRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/start`, human);
		expect(humanRes.status).toBe(409);
		expect((await readJson<{ message: string }>(humanRes)).message).toContain(`jay-3 (${jayId}) of the secret-tower tower (t3)`);
		expect(standIn.calls).toEqual([]);
	}, 15_000);

	test("does not touch inherited AIRPORT_*, HERDR_*, or HOME decoy folder during flight launch", async () => {
		const decoy = mkHome();
		const overrides: Record<string, string> = {
			AIRPORT_HOME: decoy,
			AIRPORT_SPACE: "decoy-space",
			AIRPORT_TOKEN_FILE: path.join(decoy, "tok"),
			HERDR_APP_HOME: decoy,
			HOME: decoy,
		};
		const saved: Record<string, string | undefined> = {};
		for (const [k, v] of Object.entries(overrides)) {
			saved[k] = process.env[k];
			process.env[k] = v;
		}
		try {
			const home = mkHome();
			const { repo, wt } = makeGitWorktree(home, "wt-decoy");
			const installDir = path.join(home, "install");
			const tplDir = path.join(installDir, "prompts", "templates");
			fs.mkdirSync(tplDir, { recursive: true });
			fs.writeFileSync(path.join(tplDir, "FLIGHT_TEMPLATE.md"), "# Role\nFlight {{flight}} of {{tower}}\n");

			const standIn = await startStandIn(home, [{ address: "t1", state: "finished" }]);
			const srv = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath, AIRPORT_INSTALL_DIR: installDir });
			await standIn.waitConnected();
			const human = srv.humanToken;
			const tw1 = await createTower(srv, human, { place_key: repo });
			const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);
			const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: tw1, flight_id: null })).token;

			const res = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/start`, ctrl);
			expect(res.status).toBe(200);
			expect(fs.readdirSync(decoy)).toEqual([]);
		} finally {
			for (const [k, v] of Object.entries(saved)) {
				if (v === undefined) delete process.env[k];
				else process.env[k] = v;
			}
		}
	}, 15_000);

	test("succeeds when the restarted session registers itself during terminal.wait", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-wait-reg");
		const installDir = path.join(home, "install");
		const tplDir = path.join(installDir, "prompts", "templates");
		fs.mkdirSync(tplDir, { recursive: true });
		fs.writeFileSync(path.join(tplDir, "FLIGHT_TEMPLATE.md"), "# Role\nFlight {{flight}} of {{tower}}\n");

		let srv!: RunningServer;
		let tw1 = "";
		let hawkId = "";
		let regStatus = 0;
		const standIn = await startStandIn(home, [{ address: "t1", state: "finished" }], {
			nextAddress: "t2-restarted",
			onWait: async (terminal) => {
				const reg = await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, srv.humanToken, {
					agent_id: await flightAgentId(srv, tw1, hawkId),
					terminal,
					worktree: wt,
					omp_session_id: "omp-restarted-wait",
				});
				regStatus = reg.status;
			},
		});
		srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath, AIRPORT_INSTALL_DIR: installDir }));
		await standIn.waitConnected();
		tw1 = await createTower(srv, srv.humanToken, { place_key: repo });
		hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);
		const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: tw1, flight_id: null })).token;

		const res = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/start`, ctrl);
		expect(regStatus).toBe(201);
		expect(res.status).toBe(200);
		const body = await readJson<StartFlightResponse>(res);
		expect(body.flight.terminal).toBe("t2-restarted");
	}, 15_000);
});
