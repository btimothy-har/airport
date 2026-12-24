import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import type { HerdrStandIn, StandInTerminal } from "../../testing/herdr-standin.ts";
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
	type StartFlightResponse,
} from "./machine-start-flight-fixture.ts";

type CloseFlightResponse = components["schemas"]["CloseFlightResponse"];

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});

async function createTower(srv: { url: string }, token: string, body: Record<string, unknown>): Promise<string> {
	const res = await post(`${srv.url}/api/v1/towers`, token, body);
	expect(res.status).toBe(201);
	return (await readJson<{ id: string }>(res)).id;
}

async function setSnapshot(standIn: HerdrStandIn, terms: StandInTerminal[]) {
	standIn.setNextSnapshot(terms);
	standIn.dropClient();
	await standIn.waitConnected(2);
}

const FOREIGN_LABELS: Array<[string, (tw1: string, flightId: string) => Record<string, string>]> = [
	["the flight's own callsign text instead of its id", tw1 => ({ "airport.tower": tw1, "airport.flight": "hawk-1" })],
	["another flight's id in the same tower", tw1 => ({ "airport.tower": tw1, "airport.flight": "fl_0000000000000002" })],
	["another tower", (_tw1, flightId) => ({ "airport.tower": "tw2", "airport.flight": flightId })],
	["no labels", () => ({})],
];

describe("flight terminal label ownership guard", () => {
	test.each(FOREIGN_LABELS)(
		"close does not end a live terminal carrying %s, settles the session, releases tickets, and deletes the flight",
		async (_labelCase, makeLabels) => {
			const home = mkHome();
			const { repo, wt } = makeGitWorktree(home, "wt-close-foreign");
			const standIn = await startStandIn(home, []);
			const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
			await standIn.waitConnected();
			const human = srv.humanToken;
			const tw1 = await createTower(srv, human, { place_key: repo });
			const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);
			await setSnapshot(standIn.standIn, [
				{ address: "t1", state: "live", labels: makeLabels(tw1, hawkId), status: { app: "omp", state: "idle" } },
			]);
			const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: hawkId })).token;
			await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, pilot, { terminal: "t1", run_id: "r1", worktree: wt });
			const tk = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, title: "held", body: "b" }));
			await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, human, { state: "ready", text: "go" });
			await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, pilot, { state: "claimed", text: "mine" });

			const res = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/close`, human);
			expect(res.status).toBe(200);
			const body = await readJson<CloseFlightResponse>(res);
			expect(body.callsign).toBe("hawk-1");
			expect(body.released_tickets).toEqual([tk.id]);
			expect(body.text).toContain(`closed hawk-1 (${hawkId})`);
			expect(standIn.calls.filter(c => c.method === "terminal.kill" || c.method === "terminal.rm")).toEqual([]);

			const sessions = await readJson<{ sessions: Array<{ key: string; presence: string }> }>(
				await fetch(`${srv.url}/api/v1/towers/${tw1}/sessions`, { headers: hdrs(human) }),
			);
			expect(sessions.sessions.find(s => s.key === `${tw1}/hawk-1@t1`)?.presence).toBe("ended");
			const tkView = await readJson<{ ticket: { state: string }; updates: Array<{ text: string }> }>(
				await fetch(`${srv.url}/api/v1/tickets/${tk.id}`, { headers: hdrs(human) }),
			);
			expect(tkView.ticket.state).toBe("ready");
			const flightsAfter = await readJson<{ flights: Array<{ id: string }> }>(
				await fetch(`${srv.url}/api/v1/towers/${tw1}/flights`, { headers: hdrs(human) }),
			);
			expect(flightsAfter.flights).toEqual([]);
			expect(tkView.updates.at(-1)?.text).toBe("the flight was closed");
		},
		15_000,
	);

	test.each(FOREIGN_LABELS)(
		"start treats a live terminal carrying %s as gone, does not end it, settles the old session, and launches a replacement",
		async (_labelCase, makeLabels) => {
			const home = mkHome();
			const { repo, wt } = makeGitWorktree(home, "wt-start-foreign");
			const standIn = await startStandIn(home, []);
			const srv = await startServer(home, isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath }));
			await standIn.waitConnected();
			const human = srv.humanToken;
			const tw1 = await createTower(srv, human, { place_key: repo });
			const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);
			await setSnapshot(standIn.standIn, [
				{ address: "t1", state: "live", labels: makeLabels(tw1, hawkId), status: { app: "omp", state: "idle" } },
			]);
			const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: tw1, flight_id: hawkId })).token;
			await post(`${srv.url}/api/v1/towers/${tw1}/sessions`, pilot, { terminal: "t1", run_id: "r1", worktree: wt });
			const tk = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, title: "held", body: "b" }));
			await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, human, { state: "ready", text: "go" });
			await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, pilot, { state: "claimed", text: "mine" });

			const res = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/start`, human);
			expect(res.status).toBe(200);
			const body = await readJson<StartFlightResponse>(res);
			expect(body.flight.terminal).toBe("tnew1");
			expect(body.released_tickets).toEqual([tk.id]);
			expect(body.text).toContain(`started hawk-1 (${hawkId}) again as tnew1 in ${wt}`);
			expect(standIn.calls.filter(c => c.method === "terminal.kill" || c.method === "terminal.rm")).toEqual([]);

			const sessions = await readJson<{ sessions: Array<{ key: string; presence: string }> }>(
				await fetch(`${srv.url}/api/v1/towers/${tw1}/sessions`, { headers: hdrs(human) }),
			);
			expect(sessions.sessions.find(s => s.key === `${tw1}/hawk-1@t1`)?.presence).toBe("ended");
			const tkView = await readJson<{ ticket: { state: string }; updates: Array<{ text: string }> }>(
				await fetch(`${srv.url}/api/v1/tickets/${tk.id}`, { headers: hdrs(human) }),
			);
			expect(tkView.ticket.state).toBe("ready");
			expect(tkView.updates.at(-1)?.text).toBe("the flight was started again");
		},
		15_000,
	);

	test.each(FOREIGN_LABELS)(
		"park, messages, and assign refuse a live terminal carrying %s as ended",
		async (_labelCase, makeLabels) => {
			const home = mkHome();
			const { repo, wt } = makeGitWorktree(home, "wt-other-foreign");
			const binDir = path.join(home, "bin");
			fs.mkdirSync(binDir, { recursive: true });
			const marker = path.join(home, "herdr-app-called");
			const fakeHerdrApp = path.join(binDir, "herdr-app");
			fs.writeFileSync(fakeHerdrApp, `#!/bin/sh\ntouch "${marker}"\nexit 0\n`, { mode: 0o755 });

			const standIn = await startStandIn(home, []);
			const srv = await startServer(
				home,
				isolatedEnv(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath, PATH: `${binDir}:${process.env.PATH ?? ""}` }),
			);
			await standIn.waitConnected();
			const human = srv.humanToken;
			const tw1 = await createTower(srv, human, { place_key: repo });
			const hawkId = await putFlight(srv, tw1, repo, "hawk-1", "t1", wt);
			await setSnapshot(standIn.standIn, [
				{ address: "t1", state: "live", labels: { "herdr.tab": "tab1", ...makeLabels(tw1, hawkId) }, status: { app: "omp", state: "idle" } },
			]);
			const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: tw1, flight_id: null })).token;
			const tk = await readJson<{ id: number }>(await post(`${srv.url}/api/v1/tickets`, human, { place_key: repo, title: "w", body: "b" }));
			await post(`${srv.url}/api/v1/tickets/${tk.id}/updates`, human, { state: "ready", text: "go" });

			const parkRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/park`, human);
			expect(parkRes.status).toBe(409);
			expect((await readJson<{ message: string }>(parkRes)).message).toBe(`flight hawk-1 (${hawkId})'s session has ended`);
			expect(fs.existsSync(marker)).toBe(false);

			const msgRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/messages`, ctrl, { to: hawkId, text: "hi" });
			expect(msgRes.status).toBe(409);
			expect((await readJson<{ message: string }>(msgRes)).message).toBe(`flight hawk-1 (${hawkId})'s session has ended: start it again, on the user's yes`);

			const assignRes = await post(`${srv.url}/api/v1/machine/towers/${tw1}/flights/${hawkId}/assign`, ctrl, { ticket: tk.id });
			expect(assignRes.status).toBe(409);
			expect((await readJson<{ message: string }>(assignRes)).message).toBe(`flight hawk-1 (${hawkId})'s session has ended: start it again, on the user's yes`);
		},
		15_000,
	);
});
