import { afterEach, describe, expect, test } from "bun:test";
import { createClient, ScratchpadError } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("scratchpad client", () => {
	test("create, list (search, standing_rule, ids, struck, all), and strike work end to end against the real server", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const tower = await human.agents.createTower({ place_key: "/work/repo-t1", folder: "/tmp/t1" });
		const ctrl1 = await mintTokenFile(srv, { role: "controller", tower_id: tower.id, flight_id: null });
		const c1 = createClient({ baseUrl: srv.url, tokenFile: ctrl1.tokenFile });

		const rule = await c1.scratchpad.create(tower.id, {
			text: "Always run server-check before push",
			standing_rule: true,
			evidence: "user ruling",
		});
		expect(rule.standing_rule).toBe(true);
		expect(rule.struck_at).toBeNull();

		const note = await c1.scratchpad.create(tower.id, {
			text: "Deploy window opens at noon",
			standing_rule: false,
		});

		const rulesOnly = await c1.scratchpad.list(tower.id, { standing_rule: true });
		expect(rulesOnly.entries.map(e => e.id)).toEqual([rule.id]);

		const searched = await c1.scratchpad.list(tower.id, { text: "deploy" });
		expect(searched.entries.map(e => e.id)).toEqual([note.id]);

		const byIds = await c1.scratchpad.list(tower.id, { ids: `${note.id},${rule.id}` });
		expect(byIds.entries.map(e => e.id)).toEqual([note.id, rule.id]);

		const struck = await c1.scratchpad.strike(tower.id, note.id, "superseded");
		expect(struck.struck_at).not.toBeNull();
		expect(struck.reason).toBe("superseded");

		const activeOnly = await c1.scratchpad.list(tower.id);
		expect(activeOnly.entries.map(e => e.id)).toEqual([rule.id]);

		const allEntries = await c1.scratchpad.list(tower.id, { all: true });
		expect(allEntries.entries.map(e => e.id)).toEqual([rule.id, note.id]);
	});

	test("role refusals and missing entries map to ScratchpadError with exact status and code", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const tower = await human.agents.createTower({ place_key: "/work/repo-t1", folder: "/tmp/t1" });

		const flight = await human.agents.upsertFlight(tower.id, "f1", {
			callsign: "f1",
			title: "f1",
			charter: "work",
			repo: { key: "/work/repo-t1", label: "t1", main: "/work/repo-t1", folder: null },
			effort: "med",
			terminal: "p1",
			launched: Date.now(),
			copy: { kind: "full", path: "/work/wt-f1", branch: "wt/f1", base: "main" },
		});
		const pilot = await mintTokenFile(srv, { role: "pilot", tower_id: tower.id, flight_id: flight.id });
		const ctrl = await mintTokenFile(srv, { role: "controller", tower_id: tower.id, flight_id: null });
		const pilotClient = createClient({ baseUrl: srv.url, tokenFile: pilot.tokenFile });
		const ctrlClient = createClient({ baseUrl: srv.url, tokenFile: ctrl.tokenFile });

		await expect(pilotClient.scratchpad.list(tower.id)).rejects.toThrow(ScratchpadError);
		await expect(pilotClient.scratchpad.list(tower.id)).rejects.toMatchObject({ status: 403, code: "forbidden" });

		await expect(ctrlClient.scratchpad.strike(tower.id, 99999, "missing")).rejects.toThrow(ScratchpadError);
		await expect(ctrlClient.scratchpad.strike(tower.id, 99999, "missing")).rejects.toMatchObject({ status: 404, code: "not_found" });
	});
});
