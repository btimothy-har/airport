import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import { createClient, ScratchpadError } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("scratchpad client", () => {
	test("create, list (search, standing_rule, ids, struck, all), strike, and takeUp work end to end against the real server", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		await human.agents.createTower({ id: "t1", place_key: "/work/repo-t1", place_path: "/tmp/t1" });
		await human.agents.createTower({ id: "t2", place_key: "/work/repo-t1", place_path: "/tmp/t1" });
		const db = new Database(path.join(home, "airport.db"));
		db.query("UPDATE towers SET taken_from = ? WHERE id = ?").run("t1", "t2");
		db.close();
		const ctrl1 = await mintTokenFile(srv, { role: "controller", tower_id: "t1", flight_id: null, terminal_key: "controller:t1" });
		const ctrl2 = await mintTokenFile(srv, { role: "controller", tower_id: "t2", flight_id: null, terminal_key: "controller:t2" });
		const c1 = createClient({ baseUrl: srv.url, tokenFile: ctrl1.tokenFile });
		const c2 = createClient({ baseUrl: srv.url, tokenFile: ctrl2.tokenFile });

		const rule = await c1.scratchpad.create("t1", {
			text: "Always run server-check before push",
			standing_rule: true,
			evidence: "user ruling",
		});
		expect(rule.standing_rule).toBe(true);
		expect(rule.struck_at).toBeNull();

		const note = await c1.scratchpad.create("t1", {
			text: "Deploy window opens at noon",
			standing_rule: false,
		});

		const rulesOnly = await c1.scratchpad.list("t1", { standing_rule: true });
		expect(rulesOnly.entries.map(e => e.id)).toEqual([rule.id]);

		const searched = await c1.scratchpad.list("t1", { text: "deploy" });
		expect(searched.entries.map(e => e.id)).toEqual([note.id]);

		const byIds = await c1.scratchpad.list("t1", { ids: `${note.id},${rule.id}` });
		expect(byIds.entries.map(e => e.id)).toEqual([note.id, rule.id]);

		const struck = await c1.scratchpad.strike("t1", note.id, "superseded");
		expect(struck.struck_at).not.toBeNull();
		expect(struck.reason).toBe("superseded");

		const activeOnly = await c1.scratchpad.list("t1");
		expect(activeOnly.entries.map(e => e.id)).toEqual([rule.id]);

		const allEntries = await c1.scratchpad.list("t1", { all: true });
		expect(allEntries.entries.map(e => e.id)).toEqual([rule.id, note.id]);

		// Move t1's entries into empty tower t2 via takeUp (controller of t2).
		const moved = await c2.scratchpad.takeUp("t2", "t1");
		expect(moved).toBe(2);
		const afterTakeUp = await c2.scratchpad.list("t2", { all: true });
		expect(afterTakeUp.entries.map(e => e.id)).toEqual([rule.id, note.id]);
	});

	test("role refusals and missing entries map to ScratchpadError with exact status and code", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		await human.agents.createTower({ id: "t1", place_key: "/work/repo-t1", place_path: "/tmp/t1" });

		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "p1" });
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: "t1", flight_id: null, terminal_key: "controller:t1" });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });
		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile });

		await expect(pilotClient.scratchpad.list("t1")).rejects.toThrow(ScratchpadError);
		await expect(pilotClient.scratchpad.list("t1")).rejects.toMatchObject({ status: 403, code: "forbidden" });

		await expect(ctrlClient.scratchpad.strike("t1", 99999, "missing")).rejects.toThrow(ScratchpadError);
		await expect(ctrlClient.scratchpad.strike("t1", 99999, "missing")).rejects.toMatchObject({ status: 404, code: "not_found" });
	});
});
