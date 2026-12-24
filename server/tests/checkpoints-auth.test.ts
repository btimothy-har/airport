import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";
import {
	bearer,
	type CompactionCheckpoint,
	checkpointPayload,
	createTower,
	type ErrorResponse,
	getCheckpoints,
	getJson,
	mintPilot,
	postCheckpoint,
	registerSession,
	setupTower,
} from "./checkpoints-fixture.ts";

afterEach(cleanupTestServers);

describe("compaction checkpoints auth and scoping", () => {
	test("pilot creates and reads own checkpoints, controller and human filter by agent/flight/session id, and closing a flight preserves them", async () => {
		const { srv, towerId, ctrl, ctrlAgentId, ctrlSessionId } = await setupTower();
		const kestrel = await mintPilot(srv, towerId, "kestrel-1", "t1", true, "omp-kestrel");
		const osprey = await mintPilot(srv, towerId, "osprey-2", "t2", true, "omp-osprey");

		const ctrlCreate = await postCheckpoint(
			srv,
			towerId,
			ctrl,
			checkpointPayload({ agent_id: ctrlAgentId, compaction_entry_id: "ce1", summary: "Controller note" }),
		);
		expect(ctrlCreate.res.status).toBe(201);
		expect(ctrlCreate.body.seq).toBe(1);
		expect(ctrlCreate.body.agent_id).toBe(ctrlAgentId);

		const pilotCreate = await postCheckpoint(
			srv,
			towerId,
			kestrel.token,
			checkpointPayload({
				agent_id: kestrel.agentId,
				compaction_entry_id: "pe1",
				tokens_before: 20000,
				summary: "Pilot summary",
			}),
		);
		expect(pilotCreate.res.status).toBe(201);
		expect(pilotCreate.body).toMatchObject({
			seq: 2,
			agent_id: kestrel.agentId,
			flight_id: kestrel.flightId,
			callsign: "kestrel-1",
			session_key: kestrel.key,
			omp_session_id: "omp-kestrel",
		});

		for (const [suffix, tok, expectedSeqs] of [
			["", kestrel.token, [2]],
			[`?agent_id=${kestrel.agentId}`, kestrel.token, [2]],
			[`?flight_id=${kestrel.flightId}`, kestrel.token, [2]],
			[`?session_id=${osprey.sessionId}`, kestrel.token, []],
			[`?agent_id=${ctrlAgentId}`, ctrl, [1]],
			[`?agent_id=${kestrel.agentId}`, ctrl, [2]],
			[`?flight_id=${kestrel.flightId}`, ctrl, [2]],
			[`?session_id=${kestrel.sessionId}`, ctrl, [2]],
			[`?session_id=${ctrlSessionId}`, srv.humanToken, [1]],
			[`?flight_id=${kestrel.flightId}`, srv.humanToken, [2]],
			["?agent_id=ag_0000000000000000", ctrl, []],
			["?flight_id=fl_0000000000000000", ctrl, []],
			["?session_id=run_0000000000000000", ctrl, []],
			["", ctrl, [1, 2]],
			["", srv.humanToken, [1, 2]],
		] as const) {
			const res = await getCheckpoints(srv, towerId, tok, suffix);
			expect(res.res.status, suffix).toBe(200);
			expect(res.body.checkpoints.map(c => c.seq), suffix).toEqual([...expectedSeqs]);
		}
		for (const badSuffix of ["?flight=kestrel-1", "?flight_id=kestrel-1", "?agent_id=kestrel-1"]) {
			const res = await getCheckpoints<ErrorResponse>(srv, towerId, ctrl, badSuffix);
			expect(res.res.status, badSuffix).toBe(400);
			expect(res.body.error).toBe("bad_request");
		}

		for (const [suffix, tok] of [
			[`?flight_id=${kestrel.flightId}`, osprey.token],
			[`?agent_id=${kestrel.agentId}`, osprey.token],
			[`?agent_id=${ctrlAgentId}`, kestrel.token],
			["/2", osprey.token],
			["/1", kestrel.token],
		] as const) {
			const res = await getCheckpoints<ErrorResponse>(srv, towerId, tok, suffix);
			expect(res.res.status, suffix).toBe(403);
			expect(res.body.error).toBe("forbidden");
		}

		for (const tok of [ctrl, srv.humanToken, kestrel.token]) {
			const got = await getCheckpoints<CompactionCheckpoint>(srv, towerId, tok, "/2");
			expect(got.res.status).toBe(200);
			expect(got.body.summary).toBe("Pilot summary");
		}

		const closeFlight = await fetch(
			`${srv.url}/api/v1/towers/${towerId}/flights/${kestrel.flightId}`,
			{ method: "DELETE", headers: bearer(ctrl) },
		);
		expect(closeFlight.status).toBe(204);
		const afterClose = await getCheckpoints<CompactionCheckpoint>(srv, towerId, ctrl, "/2");
		expect(afterClose.res.status).toBe(200);
		expect(afterClose.body.summary).toBe("Pilot summary");
	});

	test("unfiltered GET lists whole tower ordered by seq ascending even when timestamps are out of order", async () => {
		const { home, srv, towerId, ctrl } = await setupTower();
		const kestrel = await mintPilot(srv, towerId, "kestrel-1", "t1");
		expect((await postCheckpoint(srv, towerId, ctrl, checkpointPayload({ compaction_entry_id: "c1" }))).res.status).toBe(201);
		expect((await postCheckpoint(srv, towerId, kestrel.token, checkpointPayload({ compaction_entry_id: "p1" }))).res.status).toBe(201);
		expect((await postCheckpoint(srv, towerId, ctrl, checkpointPayload({ compaction_entry_id: "c2" }))).res.status).toBe(201);
		const db = new Database(path.join(home, "airport.db"));
		try {
			db.run("UPDATE checkpoints SET at = CASE seq WHEN 1 THEN 3000 WHEN 2 THEN 2000 ELSE 1000 END WHERE session_id IN (SELECT s.id FROM sessions s JOIN agents a ON a.id = s.agent_id WHERE a.tower_id = ?)", [towerId]);
		} finally {
			db.close();
		}
		for (const tok of [ctrl, srv.humanToken]) {
			expect((await getCheckpoints(srv, towerId, tok)).body.checkpoints.map(c => c.seq)).toEqual([1, 2, 3]);
			const tail = await getCheckpoints(srv, towerId, tok, "?limit=2");
			expect(tail.body.checkpoints.map(c => c.seq)).toEqual([2, 3]);
			expect(tail.body.more).toBe(1);
			expect((await getCheckpoints(srv, towerId, tok, `?flight_id=${kestrel.flightId}`)).body.checkpoints.map(c => c.seq)).toEqual([2]);
		}
		expect((await getCheckpoints(srv, towerId, kestrel.token)).body.checkpoints.map(c => c.seq)).toEqual([2]);
	});

	test("missing auth returns 401 across list, get, and create endpoints", async () => {
		const { srv, towerId } = await setupTower();
		expect((await getCheckpoints(srv, towerId, null)).res.status).toBe(401);
		expect((await getCheckpoints(srv, towerId, null, "/1")).res.status).toBe(401);
		expect((await postCheckpoint(srv, towerId, null, checkpointPayload())).res.status).toBe(401);
	});

	test("role and cross-tower authorization runs before query, path, and body parsing", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const tw1 = await createTower(srv, "/work/tw1");
		const tw2 = await createTower(srv, "/work/tw2");
		const ctrl1 = await mintTokenFile(srv, {
			role: "controller",
			tower_id: tw1,
			flight_id: null,
		});

		const humanBadJson = await fetch(`${srv.url}/api/v1/towers/${tw1}/checkpoints`, {
			method: "POST",
			headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
			body: "{not-json",
		});
		expect(humanBadJson.status).toBe(403);

		expect((await getCheckpoints(srv, tw2, ctrl1.token, "?limit=0")).res.status).toBe(403);
		expect((await getCheckpoints(srv, tw2, ctrl1.token, "/abc")).res.status).toBe(403);
		expect((await postCheckpoint(srv, tw2, ctrl1.token, checkpointPayload())).res.status).toBe(403);
	});

	test("POST rejects mismatched agent_id, flight_id, and session_id with 403 forbidden", async () => {
		const { srv, towerId, ctrl, ctrlAgentId, ctrlSessionId } = await setupTower();
		const kestrel = await mintPilot(srv, towerId, "kestrel-1", "t1");
		const osprey = await mintPilot(srv, towerId, "osprey-2", "t2");
		const cases: Array<[string, string, Record<string, unknown>]> = [
			["controller with pilot agent_id", ctrl, { agent_id: kestrel.agentId }],
			["controller with pilot session_id", ctrl, { session_id: kestrel.sessionId }],
			["pilot with another pilot agent_id", kestrel.token, { agent_id: osprey.agentId }],
			["pilot with controller agent_id", kestrel.token, { agent_id: ctrlAgentId }],
			["pilot with another pilot flight_id", kestrel.token, { flight_id: osprey.flightId }],
			["pilot with another pilot session_id", kestrel.token, { session_id: osprey.sessionId }],
			["pilot with controller session_id", kestrel.token, { session_id: ctrlSessionId }],
		];
		for (const [label, tok, overrides] of cases) {
			const { res, body } = await postCheckpoint<ErrorResponse>(srv, towerId, tok, checkpointPayload(overrides));
			expect(res.status, label).toBe(403);
			expect(body.error, label).toBe("forbidden");
		}
	});

	test("enforces session-row existence, ended-tower 409 vs read 200, and unknown tower or seq 404s", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const tw1 = await createTower(srv, "/work/tw1");
		const tw2 = await createTower(srv, "/work/tw2");
		const ctrl2Key = `controller:${tw2}`;
		const ctrl2Terminal = `controller:${tw2}`;
		const ctrl2 = await mintTokenFile(srv, {
			role: "controller",
			tower_id: tw2,
			flight_id: null,
		});
		await registerSession(srv, tw2, ctrl2.token, ctrl2Key, ctrl2Terminal);
		const kestrel = await mintPilot(srv, tw1, "kestrel-1", "t1");
		const unregistered = await mintPilot(srv, tw1, "unregistered-9", "t9", false);

		const tw2Seed = await postCheckpoint(
			srv,
			tw2,
			ctrl2.token,
			checkpointPayload({ compaction_entry_id: "tw2-e1", summary: "Before end" }),
		);
		expect(tw2Seed.res.status).toBe(201);
		const db = new Database(path.join(home, "airport.db"));
		try {
			db.run("UPDATE tower_state SET ended_at = 1 WHERE tower_id = ?", [tw2]);
		} finally {
			db.close();
		}

		const missingSession = await postCheckpoint<ErrorResponse>(
			srv,
			tw1,
			unregistered.token,
			checkpointPayload(),
		);
		expect(missingSession.res.status).toBe(404);
		expect(missingSession.body.error).toBe("not_found");

		const unknownSessionId = await postCheckpoint<ErrorResponse>(
			srv,
			tw1,
			kestrel.token,
			checkpointPayload({ session_id: "run_0000000000000000" }),
		);
		expect(unknownSessionId.res.status).toBe(404);
		expect(unknownSessionId.body.error).toBe("not_found");

		const endedPost = await postCheckpoint<ErrorResponse>(srv, tw2, ctrl2.token, checkpointPayload());
		expect(endedPost.res.status).toBe(409);
		expect(endedPost.body.error).toBe("conflict");
		for (const tok of [ctrl2.token, srv.humanToken]) {
			const listEnded = await getCheckpoints(srv, tw2, tok);
			expect(listEnded.res.status).toBe(200);
			expect(listEnded.body.checkpoints.map(c => c.seq)).toEqual([1]);

			const getEnded = await getCheckpoints<CompactionCheckpoint>(srv, tw2, tok, "/1");
			expect(getEnded.res.status).toBe(200);
			expect(getEnded.body.summary).toBe("Before end");
		}

		for (const [endpoint, tok] of [
			["/api/v1/towers/tw_missing/checkpoints", srv.humanToken],
			["/api/v1/towers/tw_missing/checkpoints/1", srv.humanToken],
			[`/api/v1/towers/${tw1}/checkpoints/999`, srv.humanToken],
			[`/api/v1/towers/${tw1}/checkpoints/999`, kestrel.token],
		] as const) {
			expect((await getJson(srv.url, endpoint, tok)).res.status).toBe(404);
		}
	});
});
