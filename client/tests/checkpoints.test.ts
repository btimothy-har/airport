import { afterEach, describe, expect, test } from "bun:test";
import { CheckpointError, createClient } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("checkpoints client", () => {
	test("create, list, and get work end to end for controller and pilot clients", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const tower = await human.agents.createTower({ place_key: "/work/repo-cp", place_path: "/tmp/cp" });

		const ctrlKey = `controller:${tower.id}`;
		const pilotKey = `${tower.id}/kestrel-1@t1`;
		const ctrl = await mintTokenFile(srv, {
			role: "controller",
			tower_id: tower.id,
			flight_id: null,
			terminal_key: ctrlKey,
		});
		const pilot = await mintTokenFile(srv, {
			role: "pilot",
			tower_id: tower.id,
			flight_id: "kestrel-1",
			terminal_key: "t1",
		});

		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });

		await ctrlClient.agents.registerSession(tower.id, { key: ctrlKey, terminal: ctrlKey });
		await pilotClient.agents.registerSession(tower.id, { key: pilotKey, terminal: "t1" });

		const c1 = await ctrlClient.checkpoints.create(tower.id, {
			session_key: ctrlKey,
			omp_session_id: "omp-c1",
			compaction_entry_id: "ce1",
			first_kept_entry_id: "ck1",
			reason: "threshold",
			tokens_before: 25000,
			tokens_after: 12000,
			short_summary: "Controller short",
			summary: "Controller full summary",
		});
		expect(c1.seq).toBe(1);
		expect(c1.flight_id).toBeNull();

		const c2 = await pilotClient.checkpoints.create(tower.id, {
			session_key: pilotKey,
			omp_session_id: "omp-p1",
			compaction_entry_id: "pe1",
			reason: "overflow",
			tokens_before: 31000,
			summary: "Pilot full summary",
		});
		expect(c2.seq).toBe(2);
		expect(c2.flight_id).toBe("kestrel-1");

		const ctrlOwn = await ctrlClient.checkpoints.list(tower.id, { limit: 10 });
		expect(ctrlOwn.more).toBe(0);
		expect(ctrlOwn.checkpoints.map(c => c.seq)).toEqual([1]);
		expect(ctrlOwn.checkpoints[0]!.summary_preview).toBe("Controller short");

		const ctrlForPilot = await ctrlClient.checkpoints.list(tower.id, { flight: "kestrel-1" });
		expect(ctrlForPilot.checkpoints.map(c => c.seq)).toEqual([2]);

		const pilotOwn = await pilotClient.checkpoints.list(tower.id);
		expect(pilotOwn.checkpoints.map(c => c.seq)).toEqual([2]);

		const full = await human.checkpoints.get(tower.id, 2);
		expect(full).toEqual(c2);
	});

	test("server refusals, validation errors, and missing checkpoints map to CheckpointError", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const tower = await human.agents.createTower({ place_key: "/work/repo-cp-err", place_path: "/tmp/cp-err" });

		const ctrlKey = `controller:${tower.id}`;
		const ctrl = await mintTokenFile(srv, {
			role: "controller",
			tower_id: tower.id,
			flight_id: null,
			terminal_key: ctrlKey,
		});
		const pilot = await mintTokenFile(srv, {
			role: "pilot",
			tower_id: tower.id,
			flight_id: "kestrel-1",
			terminal_key: "t1",
		});
		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });

		await expect(
			human.checkpoints.create(tower.id, {
				session_key: ctrlKey,
				compaction_entry_id: "e1",
				reason: "threshold",
				tokens_before: 1000,
				summary: "Human refused",
			}),
		).rejects.toThrow(CheckpointError);
		await expect(
			pilotClient.checkpoints.list(tower.id, { flight: "osprey-2" }),
		).rejects.toMatchObject({ status: 403, code: "forbidden" });

		await expect(ctrlClient.checkpoints.get(tower.id, 999)).rejects.toThrow(CheckpointError);
		await expect(ctrlClient.checkpoints.get(tower.id, 999)).rejects.toMatchObject({
			status: 404,
			code: "not_found",
		});

		await expect(ctrlClient.checkpoints.list(tower.id, { limit: 0 })).rejects.toMatchObject({
			status: 400,
			code: "bad_request",
		});
	});
});
