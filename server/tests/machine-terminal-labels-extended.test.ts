import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import type { HerdrStandIn, StandInTerminal } from "../../testing/herdr-standin.ts";
import {
	cleanupStandIns as cleanupOpenTowerStandIns,
	initGitRepo,
	makeHerdrAppShim,
	makeInstallDir,
	startStandIn as startOpenTowerStandIn,
} from "../../testing/open-tower-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";
import {
	cleanupStandIns,
	hdrs,
	isolatedEnv,
	makeGitWorktree,
	post,
	putFlight,
	readJson,
	startStandIn,
} from "./machine-start-flight-fixture.ts";

type OpenTowerResponse = components["schemas"]["OpenTowerResponse"];
type TowerStatusResponse = components["schemas"]["TowerStatusResponse"];
type ControllerInboxResponse = components["schemas"]["ControllerInboxResponse"];

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
	await cleanupOpenTowerStandIns();
});

async function createTower(srv: { url: string }, token: string, body: Record<string, unknown>): Promise<string> {
	const res = await post(`${srv.url}/api/v1/towers`, token, body);
	expect(res.status).toBe(201);
	return (await readJson<{ id: string }>(res)).id;
}

async function waitFor<T>(fn: () => Promise<T>, pred: (v: T) => boolean, timeoutMs = 4000): Promise<T> {
	const end = Date.now() + timeoutMs;
	let last = await fn();
	while (!pred(last) && Date.now() < end) {
		await Bun.sleep(25);
		last = await fn();
	}
	if (!pred(last)) throw new Error(`waitFor timed out; last value: ${JSON.stringify(last)}`);
	return last;
}

async function setSnapshot(standIn: HerdrStandIn, terms: StandInTerminal[], attempt: number) {
	standIn.setNextSnapshot(terms);
	standIn.dropClient();
	await standIn.waitConnected(attempt);
}

describe("label checks on stored terminal addresses outside flight operations", () => {
	test("reconcile_snapshot keeps a live flight with its own labels and releases tickets when a reused address carries foreign or no labels", async () => {
		const home = mkHome();
		const { repo, wt: wtKeep } = makeGitWorktree(home, "wt-keep");
		const standIn = await startStandIn(home, []);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		const tw1 = await createTower(srv, human, { place_key: repo, folder: repo });

		const keepId = await putFlight(srv, tw1, repo, "keep-1", "t-keep", wtKeep);
		const staleId = await putFlight(srv, tw1, repo, "stale-1", "t-stale", wtKeep);
		const bareId = await putFlight(srv, tw1, repo, "bare-1", "t-bare", wtKeep);
		const pKeep = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: keepId })).token;
		const pStale = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: staleId })).token;
		const pBare = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: bareId })).token;

		await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, human, { key: `${tw1}/keep-1@t-keep`, terminal: "t-keep", run_id: "r1" });
		await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, human, { key: `${tw1}/stale-1@t-stale`, terminal: "t-stale", run_id: "r1" });
		await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, human, { key: `${tw1}/bare-1@t-bare`, terminal: "t-bare", run_id: "r1" });

		const makeClaimed = async (pilot: string, title: string) => {
			const tk = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, place_label: "r", title, body: "b" }));
			await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, human, { state: "ready", text: "go" });
			await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, pilot, { state: "claimed", text: "mine" });
			return tk.id;
		};
		const tkKeep = await makeClaimed(pKeep, "kept");
		const tkStale = await makeClaimed(pStale, "foreign");
		const tkBare = await makeClaimed(pBare, "unlabelled");

		await setSnapshot(
			standIn.standIn,
			[
				{ address: "t-keep", state: "live", labels: { "airport.tower": tw1, "airport.flight": "keep-1" }, status: { app: "omp", state: "idle" } },
				{ address: "t-stale", state: "live", labels: { "airport.tower": tw1, "airport.flight": "other-9" }, status: { app: "omp", state: "idle" } },
				{ address: "t-bare", state: "live", labels: {}, status: { app: "omp", state: "idle" } },
			],
			2,
		);

		const sessions = await waitFor(
			async () =>
				(await readJson<{ sessions: Array<{ key: string; presence: string }> }>(
					await fetch(`${srv.url}/api/v1/towers/${tw1}/sessions`, { headers: hdrs(human) }),
				)).sessions,
			rows =>
				rows.find(r => r.key === `${tw1}/stale-1@t-stale`)?.presence === "ended"
				&& rows.find(r => r.key === `${tw1}/bare-1@t-bare`)?.presence === "ended",
		);
		expect(sessions.find(r => r.key === `${tw1}/keep-1@t-keep`)?.presence).toBe("live");
		expect(sessions.find(r => r.key === `${tw1}/stale-1@t-stale`)?.presence).toBe("ended");
		expect(sessions.find(r => r.key === `${tw1}/bare-1@t-bare`)?.presence).toBe("ended");

		const readState = async (id: number) =>
			(await readJson<{ ticket: { state: string } }>(await fetch(`${srv.url}/api/v1/tickets/${id}`, { headers: hdrs(human) }))).ticket.state;
		expect(await readState(tkKeep)).toBe("claimed");
		expect(await readState(tkStale)).toBe("ready");
		expect(await readState(tkBare)).toBe("ready");
	}, 15_000);

	test("assign ignores a foreign-labelled holder and an unlabelled rival at their stored terminal addresses", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-assign");
		const standIn = await startStandIn(home, []);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		const tw1 = await createTower(srv, human, { place_key: repo, folder: repo });
		const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: tw1, flight_id: null })).token;
		const targetId = await putFlight(srv, tw1, repo, "target-1", "t-target", wt);
		const holderId = await putFlight(srv, tw1, repo, "holder-1", "t-holder", wt);
		const rivalId = await putFlight(srv, tw1, repo, "rival-1", "t-rival", wt);
		const pHolder = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: holderId })).token;
		const pTarget = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: targetId })).token;
		await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, pTarget, { key: `${tw1}/target-1@t-target`, terminal: "t-target", run_id: "r1", worktree: wt });

		const tkHeld = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, place_label: "r", title: "held", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${tkHeld.id}/updates`, human, { state: "ready", text: "go" });
		await post(`${srv.url}/api/v1/tickets/${tkHeld.id}/updates`, pHolder, { state: "claimed", text: "mine" });

		const tkRival = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, place_label: "r", title: "rival", body: "b" }));
		await post(`${srv.url}/api/v1/tickets/${tkRival.id}/updates`, human, { state: "ready", text: "go" });
		const assignRivalRes = await fetch(`${srv.url}/api/v1/tickets/${tkRival.id}/assignment`, {
			method: "PUT",
			headers: hdrs(ctrl),
			body: JSON.stringify({ flight_id: rivalId }),
		});
		expect(assignRivalRes.status).toBe(200);
		const tkRivalBefore = await readJson<{ ticket: { assigned_to: string | null; assigned_flight_id: string | null } }>(
			await fetch(`${srv.url}/api/v1/tickets/${tkRival.id}`, { headers: hdrs(human) }),
		);
		expect(tkRivalBefore.ticket.assigned_to).toBe("rival-1");
		expect(tkRivalBefore.ticket.assigned_flight_id).toBe(rivalId);

		// Push foreign terminals BEFORE t-target so waiting on t-target's activity proves all three events are applied in order.
		standIn.standIn.sendStarted("t-holder", { app: "omp", state: "idle" }, Date.now(), { "airport.tower": "other-tw", "airport.flight": "other-1" });
		standIn.standIn.sendStarted("t-rival", { app: "omp", state: "idle" }, Date.now(), {});
		standIn.standIn.sendStarted("t-target", { app: "omp", state: "idle" }, Date.now(), { "airport.tower": tw1, "airport.flight": "target-1" });
		await waitFor(
			async () =>
				(await readJson<TowerStatusResponse>(await fetch(`${srv.url}/api/v1/towers/${tw1}/status`, { headers: hdrs(human) })))
					.flights.find(f => f.callsign === "target-1")?.activity ?? null,
			act => act === "idle",
		);
		const tkHeldBefore = await readJson<{ ticket: { state: string } }>(
			await fetch(`${srv.url}/api/v1/tickets/${tkHeld.id}`, { headers: hdrs(human) }),
		);
		expect(tkHeldBefore.ticket.state).toBe("claimed");
		const agents = await readJson<components["schemas"]["AgentListResponse"]>(
			await fetch(`${srv.url}/api/v1/towers/${tw1}/agents?kind=pilot`, { headers: hdrs(human) }),
		);
		const targetAgentId = agents.agents.find(a => a.terminal === "t-target")!.id;
		const ackNext = async () => {
			const list = await waitFor(
				async () =>
					(await readJson<{ deliveries: Array<{ id: number }> }>(
						await fetch(`${srv.url}/api/v1/deliveries?recipient_agent_id=${targetAgentId}&state=pending`, { headers: hdrs(pTarget) }),
					)).deliveries,
				ds => ds.length > 0,
			);
			const id = list[0]!.id;
			await post(`${srv.url}/api/v1/deliveries/${id}/claim`, pTarget, {});
			await post(`${srv.url}/api/v1/deliveries/${id}/ack`, pTarget, { mode: "idle_started" });
		};

		const [resHeld] = await Promise.all([
			post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${targetId}/assign`, ctrl, { ticket: tkHeld.id }),
			ackNext(),
		]);
		expect(resHeld.status).toBe(200);

		const [resRival] = await Promise.all([
			post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${targetId}/assign`, ctrl, { ticket: tkRival.id }),
			ackNext(),
		]);
		expect(resRival.status).toBe(200);
		const rivalBody = await readJson<{ text: string }>(resRival);
		expect(rivalBody.text).toBe(`assigned #${tkRival.id} to target-1 (${targetId})`);
	}, 15_000);

	test("status activity and inbox flight conditions ignore a foreign live terminal at a flight's stored address", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-status");
		const standIn = await startStandIn(home, []);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		const tw1 = await createTower(srv, human, { place_key: repo, folder: repo });

		await putFlight(srv, tw1, repo, "owl-1", "t-owl", wt);
		await putFlight(srv, tw1, repo, "sentinel-1", "t-sentinel", wt);
		await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, human, { key: `${tw1}/owl-1@t-owl`, terminal: "t-owl", run_id: "r1" });
		await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, human, { key: `${tw1}/sentinel-1@t-sentinel`, terminal: "t-sentinel", run_id: "r1" });
		// Push foreign t-owl BEFORE labelled t-sentinel; waiting on sentinel-1 proves t-owl is in TerminalTable without triggering reconcile_snapshot.
		standIn.standIn.sendStarted("t-owl", { app: "omp", state: "blocked" }, Date.now(), { "airport.tower": tw1, "airport.flight": "other-9" });
		standIn.standIn.sendStarted("t-sentinel", { app: "omp", state: "working" }, Date.now(), { "airport.tower": tw1, "airport.flight": "sentinel-1" });
		await waitFor(
			async () =>
				(await readJson<TowerStatusResponse>(await fetch(`${srv.url}/api/v1/towers/${tw1}/status`, { headers: hdrs(human) })))
					.flights.find(f => f.callsign === "sentinel-1")?.activity ?? null,
			act => act === "working",
		);
		const status = await readJson<TowerStatusResponse>(
			await fetch(`${srv.url}/api/v1/towers/${tw1}/status`, { headers: hdrs(human) }),
		);
		const owl = status.flights.find(f => f.callsign === "owl-1");
		expect(owl?.activity ?? null).toBeNull();

		const inbox = await readJson<ControllerInboxResponse>(
			await fetch(`${srv.url}/api/v1/towers/${tw1}/inbox`, { headers: hdrs(human) }),
		);
		expect(inbox.conditions.filter(c => c.flight_terminal === "owl-1@t-owl")).toEqual([]);
	}, 15_000);

	test("new and start omit parent when the stored controller terminal carries foreign labels", async () => {
		const home = mkHome();
		const { repo, wt } = makeGitWorktree(home, "wt-parent");
		const standIn = await startStandIn(home, []);
		const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
		await standIn.waitConnected();
		const human = srv.humanToken;
		const realRepo = fs.realpathSync(repo);
		const tw1 = await createTower(srv, human, { place_key: realRepo, folder: realRepo });
		expect((await fetch(`${srv.url}/api/v1/towers/${tw1}`, {
			method: "PATCH",
			headers: hdrs(human),
			body: JSON.stringify({
				repo: { key: realRepo, label: "repo", main: realRepo },
				controller: { terminal: "t-ctrl", tab: "tb1", since: 1000, launched: 1000 },
			}),
		})).status).toBe(200);

		await setSnapshot(
			standIn.standIn,
			[{ address: "t-ctrl", state: "live", labels: { "airport.tower": "other-tw", "airport.role": "controller" }, status: { app: "omp", state: "idle" } }],
			2,
		);

		const newRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights`, human, {
			id: "wren-1",
			title: "Parent check",
			charter: "work",
		});
		expect(newRes.status).toBe(201);
		const newRun = standIn.calls.find(c => c.method === "terminal.run");
		expect(newRun?.params?.parent).toBeUndefined();

		const jayId = await putFlight(srv, tw1, repo, "jay-1", "t-old", wt);
		const startRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${jayId}/start`, human);
		expect(startRes.status).toBe(200);
		const startRun = standIn.calls.filter(c => c.method === "terminal.run").at(-1);
		expect(startRun?.params?.parent).toBeUndefined();
	}, 15_000);

	test("open tower frees a stale folder claim when the rival controller address is live under foreign labels", async () => {
		const home = mkHome();
		const repo = fs.realpathSync(initGitRepo(path.join(home, "repo")));
		const standIn = await startOpenTowerStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { newTabTerminal: "t10" });
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();
		const backdated = Date.now() - 120_000;
		const rival = await createTower(srv, srv.humanToken, { place_key: "/other", folder: "/other", workspace_id: "sp-gone" });
		const rivalTok = await mintTokenFile(srv, { role: "controller", tower_id: rival, flight_id: null });
		expect((await fetch(`${srv.url}/api/v1/towers/${rival}`, {
			method: "PATCH",
			headers: hdrs(srv.humanToken),
			body: JSON.stringify({ controller: { terminal: "t-rival", tab: "tb-r", since: backdated, launched: backdated } }),
		})).status).toBe(200);
		const db = new Database(path.join(home, "airport.db"));
		db.run("INSERT INTO folder_claims (place_key, tower_id, token_id, claimed_at) VALUES (?, ?, ?, ?)", [repo, rival, rivalTok.tokenId, backdated]);
		db.close();

		await standIn.syncSnapshot([{ address: "t-rival", state: "live", labels: { "airport.tower": "someone-else", "airport.role": "controller" } }], 2);
		const res = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {});
		expect(res.status).toBe(200);
		const body = await readJson<OpenTowerResponse>(res);
		expect(body.created).toBe(true);
		expect(body.terminal).toBe("t10");
	}, 15_000);

	test("open tower relaunch does not send text to an unlabelled controller terminal and opens a fresh tower tab", async () => {
		const home = mkHome();
		const repo = fs.realpathSync(initGitRepo(path.join(home, "repo")));
		const standIn = await startOpenTowerStandIn(home, []);
		const shim = makeHerdrAppShim(home, [{ id: "sp1", folder: repo, machine: null, active: true, tabs: [] }], { newTabTerminal: "t10" });
		const srv = await startServer(home, {
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			PATH: `${shim.binDir}:${process.env.PATH ?? ""}`,
		});
		await standIn.waitConnected();

		const opened = await readJson<OpenTowerResponse>(await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, {}));
		const twId = opened.tower_id!;
		const backdated = Date.now() - 20_000;
		expect((await fetch(`${srv.url}/api/v1/towers/${twId}`, {
			method: "PATCH",
			headers: hdrs(srv.humanToken),
			body: JSON.stringify({ controller: { terminal: "t10", tab: "tb-tower", since: backdated, launched: backdated } }),
		})).status).toBe(200);

		// First, simulate a TOCTOU swap: live table holds matching labels for t10 while terminal.get sees an unlabelled shell.
		await standIn.syncSnapshot(
			[{ address: "t10", state: "live", labels: { "airport.tower": twId, "airport.role": "controller" }, pid: 42, status: null, foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo } }],
			2,
		);
		standIn.setTerminalRpcOnly({ address: "t10", state: "live", labels: {}, pid: 42, status: null, foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo } });
		const sendsBefore = standIn.rpcLog.filter(c => c.method === "terminal.send").length;
		const raceRes = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(raceRes.status).toBe(200);
		expect(standIn.rpcLog.filter(c => c.method === "terminal.send").length).toBe(sendsBefore);

		// Then, once the live table also shows t10 unlabelled, open tower still sends no text and opens a fresh tower tab.
		shim.setNextTerm("t11");
		await standIn.syncSnapshot(
			[
				{ address: "t-companion", state: "live", labels: {}, argv: ["zsh"], cwd: repo },
				{ address: "t10", state: "live", labels: {}, pid: 42, status: null, foreground: { pid: 42, name: "zsh", argv: ["zsh"], cwd: repo } },
			],
			3,
		);
		const res = await post(`${srv.url}/api/v1/machine/towers/open`, srv.humanToken, { restore: true });
		expect(res.status).toBe(200);
		const body = await readJson<OpenTowerResponse>(res);
		expect(standIn.rpcLog.filter(c => c.method === "terminal.send").length).toBe(sendsBefore);
		expect(body.created).toBe(true);
		expect(body.terminal).toBe("t11");
	}, 15_000);
});
