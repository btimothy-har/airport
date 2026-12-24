import { afterEach, describe, expect, test } from "bun:test";
import {
	attachHerdr,
	bearer,
	cleanupPresence,
	getSession,
	jsonBearer,
	mint,
	mkHome,
	mkTower,
	openSse,
	readNextSseJson,
	registerSession,
	startServer,
	waitEof,
	waitForSession,
	waitForSseClose,
} from "./presence-fixture.ts";

afterEach(cleanupPresence);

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
		standIn.setNextSnapshot([{ address: "p1", state: "live", labels: { "airport.tower": towerId, "airport.flight": "f1" } }]);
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
});
