import { afterEach, describe, expect, test } from "bun:test";
import { createClient, TicketError } from "../index.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

describe("tickets client", () => {
	test("all 11 tickets and labels client methods work end to end against the real server", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const t1 = await human.agents.createTower({ place_key: "/work/repo-a", folder: "/tmp/t1" });
		await human.agents.createTower({ place_key: "/work/repo-b", folder: "/tmp/t2" });

		const flight = await human.agents.upsertFlight(t1.id, "f1", {
			callsign: "f1",
			title: "f1",
			charter: "work",
			repo: { key: "/work/repo-a", label: "Repo A", main: "/work/repo-a", folder: null },
			effort: "med",
			terminal: "p1",
			launched: Date.now(),
			copy: { kind: "full", path: "/work/wt-f1", branch: "wt/f1", base: "main" },
		});
		const ctrlTok = await mintTokenFile(srv, { role: "controller", tower_id: t1.id, flight_id: null });
		const pilotTok = await mintTokenFile(srv, { role: "pilot", tower_id: t1.id, flight_id: flight.id });
		const ctrl = createClient({ baseUrl: srv.url, tokenFile: ctrlTok.tokenFile });
		await ctrl.agents.upsertFlight(t1.id, "f1", {
			callsign: "f1",
			title: "f1",
			charter: "work",
			repo: { key: "/work/repo-a", label: "Repo A", main: "/work/repo-a", folder: null },
			effort: "med",
			terminal: "p1",
			launched: 1000,
			copy: { path: "/tmp/wt", branch: "wt/a", base: "main" },
		});
		const pilotTok = await mintTokenFile(srv, { role: "pilot", tower_id: t1.id, flight_id: "f1", terminal_key: "p1" });
		const pilot = createClient({ baseUrl: srv.url, tokenFile: pilotTok.tokenFile });

		const parent = await ctrl.tickets.create({
			place_key: "/work/repo-a",
			place_label: "Repo A",
			title: "Parent work",
			body: "Top level",
			labels: ["client"],
		});
		const child = await ctrl.tickets.create({
			place_key: "/work/repo-a",
			place_label: "Repo A",
			title: "Child work",
			body: "Details",
		});

		const viewAfterMeta = await ctrl.tickets.updateMetadata(child.id, {
			parent: parent.id,
			waits_for: [parent.id],
			labels: ["bug", "urgent"],
		});
		expect(viewAfterMeta.ticket.parent).toBe(parent.id);
		expect(viewAfterMeta.waits_for.map(w => w.id)).toEqual([parent.id]);
		expect(viewAfterMeta.labels.map(l => l.name)).toEqual(["bug", "urgent"]);

		await ctrl.tickets.postUpdate(child.id, { state: "ready", text: "promote" });
		const assigned = await ctrl.tickets.assign(child.id, { terminal_key: "p1", text: "take it" });
		expect(assigned.recorded).toBe(true);
		expect(assigned.ticket.assigned_to).toBe("p1");

		const withdrawn = await ctrl.tickets.withdrawAssignment(child.id);
		expect(withdrawn.assigned_to).toBeNull();
		await expect(pilot.tickets.postUpdate(child.id, { state: "claimed", text: "blocked" })).rejects.toMatchObject({
			status: 403,
			code: "forbidden",
		});

		await ctrl.tickets.assign(child.id, { terminal_key: "p1" });
		const claimed = await pilot.tickets.postUpdate(child.id, {
			state: "claimed",
			text: "starting",
			branch: "feat/x",
		});
		expect(claimed.ticket.state).toBe("claimed");
		expect(claimed.ticket.branch).toBe("feat/x");

		const listed = await human.tickets.list({
			place: ["/work/repo-a", "/work/repo-b"],
			state: ["claimed", "new"],
			open: true,
			label: "bug",
		});
		expect(listed.map(r => r.ticket.id)).toEqual([child.id]);

		const fetched = await ctrl.tickets.get(child.id);
		expect(fetched.updates.map(u => u.state)).toEqual(["new", "ready", "claimed"]);

		const released = await ctrl.tickets.releaseAll({ holder: `${t1.id}/f1@p1`, reason: "flight closed" });
		expect(released.map(t => t.id)).toEqual([child.id]);
		expect(released[0]!.state).toBe("ready");

		const places = await human.tickets.listPlaces(`controller:${t1.id}`);
		expect(places).toEqual([{ key: "/work/repo-a", label: "Repo A" }]);

		const labels = await ctrl.tickets.listLabels("/work/repo-a");
		expect(labels.map(l => l.name)).toEqual(["bug", "client", "urgent"]);

		const recoloured = await ctrl.tickets.updateLabelColour("bug", "cyan");
		expect(recoloured).toEqual({ name: "bug", colour: "cyan" });
	});

	test("refusals and missing tickets map to TicketError with exact status and code", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const human = createClient({ baseUrl: srv.url, tokenFile: srv.humanTokenFile });
		const t1 = await human.agents.createTower({ place_key: "/work/repo-a", folder: "/tmp/t1" });
		const flight = await human.agents.upsertFlight(t1.id, "f1", {
			callsign: "f1",
			title: "f1",
			charter: "work",
			repo: { key: "/work/repo-a", label: "Repo A", main: "/work/repo-a", folder: null },
			effort: "med",
			terminal: "p1",
			launched: Date.now(),
			copy: { kind: "full", path: "/work/wt-f1", branch: "wt/f1", base: "main" },
		});
		const pilotTok = await mintTokenFile(srv, { role: "pilot", tower_id: t1.id, flight_id: flight.id });
		const pilot = createClient({ baseUrl: srv.url, tokenFile: pilotTok.tokenFile });

		await expect(pilot.tickets.get(99999)).rejects.toThrow(TicketError);
		await expect(pilot.tickets.get(99999)).rejects.toMatchObject({ status: 404, code: "not_found" });
		await expect(pilot.tickets.releaseAll({ holder: `${t1.id}/f1@p1`, reason: "nope" })).rejects.toMatchObject({
			status: 403,
			code: "forbidden",
		});
	});
});
