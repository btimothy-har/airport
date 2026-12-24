import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import {
	cleanupStandIns,
	initGitRepo,
	makeInstallDir,
	postJson,
	readJson,
	startStandIn,
} from "../../testing/open-tower-standin.ts";
import {
	cleanupTestServers,
	markTowerEnded,
	mintTokenFile,
	mkHome,
	startServer,
} from "../../testing/server.ts";

type ErrorResponse = components["schemas"]["ErrorResponse"];
type Tower = components["schemas"]["Tower"];
type TowerListResponse = components["schemas"]["TowerListResponse"];
type SessionListResponse = { sessions: Array<{ tower_id: string; kind: string }> };

afterEach(async () => {
	await cleanupTestServers();
	await cleanupStandIns();
});

describe("a tower ended by an earlier build: refusals and readers", () => {
	test("ended tower refuses mutating routes with 409, drops from active lookups, and preserves folder sessions and label", async () => {
		const home = fs.realpathSync(mkHome());
		const repo = initGitRepo(path.join(home, "app"));
		const standIn = await startStandIn(home, []);
		const srv = await startServer(home, {
			AIRPORT_HOME: path.join(home, "ap"),
			AIRPORT_INSTALL_DIR: makeInstallDir(home),
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
			HOME: home,
		});
		await standIn.waitConnected();
		const api = `${srv.url}/api/v1`;
		const auth = { authorization: `Bearer ${srv.humanToken}` };

		const endedRes = await postJson(`${api}/towers`, srv.humanToken, { place_key: repo, label: "earlier-alpha" });
		expect(endedRes.status).toBe(201);
		const endedTower = await readJson<Tower>(endedRes);
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: endedTower.id, flight_id: null });
		const me = await readJson<{ agent_id: string }>(await fetch(`${api}/auth/me`, { headers: { authorization: `Bearer ${ctrl.token}` } }));
		const flightRes = await postJson(`${api}/towers/${endedTower.id}/flights`, srv.humanToken, {
			callsign: "robin-1",
			title: "Earlier flight",
			charter: "charter",
			repo: { key: repo, label: "app", main: repo, folder: null },
			effort: "med",
			terminal: "t1",
			launched: 1000,
			copy: { kind: "full", path: "/work/wt/robin-1", branch: "wt/robin-1", base: "main" },
		});
		expect(flightRes.status).toBe(201);
		const flight = await readJson<{ id: string }>(flightRes);
		// Register a controller session on the tower before it is marked ended.
		const regRes = await postJson(`${api}/towers/${endedTower.id}/sessions`, ctrl.token, {
			omp_session_id: "11111111-1111-4111-8111-111111111111",
			terminal: "t-ctrl",
		});
		expect(regRes.status).toBe(201);
		const sessDir = path.join(home, "ap", "spaces", endedTower.id, "sessions");
		fs.mkdirSync(sessDir, { recursive: true });
		fs.writeFileSync(
			path.join(sessDir, "2026-12-24T00-00-00-000Z_11111111-1111-4111-8111-111111111111.jsonl"),
			`${JSON.stringify({ type: "session", id: "11111111-1111-4111-8111-111111111111", timestamp: "2026-12-24T00:00:00.000Z", cwd: repo })}\n`,
		);

		markTowerEnded(home, endedTower.id);

		const refusals: Array<{ name: string; method: string; route: string; body: unknown; contains: string }> = [
			{ name: "machine new", method: "POST", route: `/machine/towers/${endedTower.id}/flights`, body: { title: "T", charter: "C" }, contains: "ended" },
			{ name: "machine start", method: "POST", route: `/machine/towers/${endedTower.id}/flights/${flight.id}/start`, body: {}, contains: "ended" },
			{ name: "machine close", method: "POST", route: `/machine/towers/${endedTower.id}/flights/${flight.id}/close`, body: {}, contains: "ended" },
			{ name: "machine park", method: "POST", route: `/machine/towers/${endedTower.id}/flights/${flight.id}/park`, body: {}, contains: "ended" },
			{ name: "machine assign", method: "POST", route: `/machine/towers/${endedTower.id}/flights/${flight.id}/assign`, body: { ticket: 1 }, contains: "ended" },
			{ name: "PATCH tower", method: "PATCH", route: `/towers/${endedTower.id}`, body: { reports_enabled: true }, contains: "ended" },
			{ name: "POST deliveries", method: "POST", route: "/deliveries", body: { tower_id: endedTower.id, recipient_agent_id: me.agent_id, kind: "workspace_send_now", sender_kind: "human", payload: "hi" }, contains: "ended" },
			{ name: "POST tokens", method: "POST", route: "/tokens", body: { role: "controller", tower_id: endedTower.id, flight_id: null }, contains: "ended" },
		];
		for (const row of refusals) {
			const res = await fetch(`${api}${row.route}`, {
				method: row.method,
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(row.body),
			});
			const err = await readJson<ErrorResponse>(res);
			expect(res.status, `${row.name}: ${JSON.stringify(err)}`).toBe(409);
			expect(err.message.toLowerCase(), row.name).toContain(row.contains);
		}

		// Omitted from active lookups, while a fresh active tower at the same folder succeeds.
		const activeList = await readJson<TowerListResponse>(await fetch(`${api}/towers?place_key=${encodeURIComponent(repo)}`, { headers: auth }));
		expect(activeList.towers).toEqual([]);
		const activeTower = await readJson<Tower>(await postJson(`${api}/towers`, srv.humanToken, { place_key: repo, label: "current-alpha" }));
		expect(activeTower.id).not.toBe(endedTower.id);

		// Ended tower's label still reads directly, and its sessions still appear under the folder's active tower.
		expect(await readJson<Tower>(await fetch(`${api}/towers/${endedTower.id}`, { headers: auth }))).toMatchObject({
			id: endedTower.id,
			label: "earlier-alpha",
			ended_at: 1,
		});
		const sessionsRes = await fetch(`${api}/machine/towers/${activeTower.id}/sessions`, { headers: auth });
		expect(sessionsRes.status).toBe(200);
		const sessions = await readJson<SessionListResponse>(sessionsRes);
		expect(sessions.sessions.some(s => s.tower_id === endedTower.id)).toBe(true);
	});
});
