import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AirportError, createClient, FolderClaimConflictError } from "../index.ts";
import { cleanupTestServers, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

async function agentsAtTower() {
	const srv = await startServer(mkHome());
	const { agents } = createClient({ baseUrl: srv.url, token: srv.humanToken });
	const tower = await agents.createTower({ place_key: "/tmp/t1", folder: "/tmp/t1", label: "t1" });
	return { agents, towerId: tower.id };
}

describe("agents client", () => {
	test("towers create, list, get, and 404/409 AirportError mapping work against the real server", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const client = createClient({ baseUrl: srv.url, token: srv.humanToken });

		const created = await client.agents.createTower({
			place_key: "/tmp/t1",
			folder: "/tmp/t1",
			label: "airport",
		});
		expect(created.id).toMatch(/^tw_[0-9a-f]{16}$/);
		expect(created.place_key).toBe("/tmp/t1");

		const listed = await client.agents.listTowers();
		expect(listed.map(t => t.id)).toEqual([created.id]);

		const fetched = await client.agents.getTower(created.id);
		expect(fetched).toEqual(created);

		await expect(client.agents.getTower("missing")).rejects.toThrow(AirportError);
		await expect(client.agents.getTower("missing")).rejects.toMatchObject({
			status: 404,
			code: "not_found",
			kind: "not_found",
		});

		await expect(
			client.agents.createTower({ place_key: "/tmp/t1", folder: "/tmp/t1" }),
		).rejects.toMatchObject({ status: 409, code: "conflict", kind: "conflict" });
	});

	test("tower filters and explicit workspace clearing go through the client", async () => {
		const { agents, towerId: t1 } = await agentsAtTower();
		const t2 = (await agents.createTower({ place_key: "/tmp/t2", folder: "/tmp/t2", workspace_id: "ws-two" })).id;
		expect((await agents.listTowers({ workspace_id: "ws-two" })).map(t => t.id)).toEqual([t2]);
		expect((await agents.listTowers({ place_key: "/tmp/t1" })).map(t => t.id)).toEqual([t1]);
		await agents.updateTower(t2, { workspace_id: null });
		expect(await agents.listTowers({ workspace_id: "ws-two" })).toEqual([]);
		const ended = await agents.endTower(t2);
		expect(ended).toMatchObject({ ended: true, released_tickets: [], tower: { id: t2, workspace_id: null } });
		expect(ended.tower.ended_at).toBeGreaterThan(0);
		expect(await agents.endTower(t2)).toMatchObject({ ended: false, released_tickets: [] });
	});

	test("tower settings are visible through tower lookup and scrub context", async () => {
		const { agents, towerId } = await agentsAtTower();
		await agents.updateTower(towerId, { reports_enabled: true });
		expect(await agents.getTower(towerId)).toMatchObject({ label: "t1", reports_enabled: true });
		expect(await agents.getScrubContext(towerId)).toMatchObject({ reports_enabled: true, place_paths: ["/tmp/t1"] });
	});

	test("flight records can be put, listed, guarded with expectedTerminal, and deleted", async () => {
		const { agents, towerId } = await agentsAtTower();
		const base = {
			callsign: "f1",
			title: "Test flight",
			charter: "Build client",
			repo: { key: "repo-t1", label: "Example", main: "/tmp/t1" },
			terminal: "p1",
			launched: 1000,
			copy: { kind: "full" as const, path: "/tmp/wt/f1", branch: "work", base: "main" },
		};
		const saved = await agents.upsertFlight(towerId, "f1", base, { expectedTerminal: "none" });
		expect(saved.id).toMatch(/^fl_[0-9a-f]{16}$/);
		expect(await agents.listFlights(towerId)).toMatchObject([{ id: saved.id, callsign: "f1", terminal: "p1", title: "Test flight" }]);
		await expect(
			agents.upsertFlight(towerId, "f1", { ...base, terminal: "p2" }, { expectedTerminal: "none" }),
		).rejects.toMatchObject({ status: 409, code: "conflict", kind: "conflict" });
		await agents.upsertFlight(towerId, "f1", { ...base, terminal: "p2" }, { expectedTerminal: "p1" });
		await expect(agents.deleteFlight(towerId, "f1", { expectedTerminal: "p1" })).rejects.toMatchObject({
			status: 409,
			code: "conflict",
			kind: "conflict",
		});
		await agents.deleteFlight(towerId, "f1", { expectedTerminal: "p2" });
		expect(await agents.listFlights(towerId)).toEqual([]);
	});

	test("session keys with slashes and at signs work in lookups and updates", async () => {
		const { agents, towerId } = await agentsAtTower();
		await agents.upsertFlight(towerId, "f1", {
			callsign: "f1",
			title: "Flight 1",
			charter: "c",
			repo: { key: "/repo/a", label: "a", main: "/repo/a", folder: null },
			effort: "med",
			terminal: "p1",
			launched: 1000,
			copy: { kind: "full", path: "/wt/f1", branch: "wt/f1", base: "main" },
		});
		await agents.upsertFlight(towerId, "f2", {
			callsign: "f2",
			title: "Flight 2",
			charter: "c",
			repo: { key: "/repo/a", label: "a", main: "/repo/a", folder: null },
			effort: "med",
			terminal: "p2",
			launched: 1001,
			copy: { kind: "full", path: "/wt/f2", branch: "wt/f2", base: "main" },
		});
		await agents.registerSession(towerId, { key: `${towerId}/f1@p1`, terminal: "p1" });
		await agents.registerSession(towerId, { key: `${towerId}/f2@p2`, terminal: "p2" });
		await agents.updateSession(towerId, `${towerId}/f1@p1`, { terminal: "p1", omp_session_id: "omp-1" });
		expect(await agents.listSessions(towerId, `${towerId}/f1@`)).toMatchObject([
			{ key: `${towerId}/f1@p1`, terminal: "p1", omp_session_id: "omp-1", worktree: null },
		]);
		expect((await agents.listSessions(towerId)).map(s => s.key)).toEqual([`${towerId}/f1@p1`, `${towerId}/f2@p2`]);
	});

	test("the controller's updated watch interval is returned on a later read", async () => {
		const { agents, towerId } = await agentsAtTower();
		expect(await agents.updateControllerState(towerId, { watch_seconds: 45 })).toMatchObject({
			tower_id: towerId,
			watch_seconds: 45,
		});
		expect(await agents.getControllerState(towerId)).toMatchObject({ tower_id: towerId, watch_seconds: 45 });
	});

	test("folder claims can be claimed, listed, conflicted with typed holder, and released via CAS", async () => {
		const srv = await startServer(mkHome());
		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const tower = await admin.agents.createTower({ place_key: "/tmp/shared", folder: "/tmp/shared" });
		const m1 = await admin.http.mintToken({ role: "controller", tower_id: tower.id, flight_id: null });
		const m2 = await admin.http.mintToken({ role: "controller", tower_id: tower.id, flight_id: null });
		const c1 = createClient({ baseUrl: srv.url, tokenFile: m1.token_file });
		const c2 = createClient({ baseUrl: srv.url, tokenFile: m2.token_file });

		const claimed = await c1.agents.claimFolder(tower.id);
		expect(claimed).toMatchObject({ place_key: "/tmp/shared", tower_id: tower.id, token_id: m1.token_id });
		expect(await admin.agents.listFolderClaims("/tmp/shared")).toEqual([claimed]);

		let conflict: unknown;
		try {
			await c2.agents.claimFolder(tower.id);
		} catch (error) {
			conflict = error;
		}
		expect(conflict).toBeInstanceOf(FolderClaimConflictError);
		expect(conflict).toMatchObject({ status: 409, code: "folder_claimed", claim: { place_key: claimed.place_key, tower_id: claimed.tower_id } });
		expect("token_id" in (conflict as FolderClaimConflictError).claim).toBe(false);
		await admin.agents.releaseFolderClaim(tower.id, { expectedTokenId: "tok-wrong" });
		expect(await admin.agents.listFolderClaims("/tmp/shared")).toEqual([claimed]);

		await admin.agents.releaseFolderClaim(tower.id, { expectedTokenId: m1.token_id });
		expect(await admin.agents.listFolderClaims("/tmp/shared")).toEqual([]);
	});

	test("getControllerInbox returns unread items with optional status and markInboxRead advances cursors", async () => {
		const srv = await startServer(mkHome());
		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const tower = await admin.agents.createTower({ place_key: "/tmp/t1", folder: "/tmp/t1" });
		const flight = await admin.agents.upsertFlight(tower.id, "a", {
			callsign: "a",
			title: "Inbox",
			charter: "work",
			repo: { key: "/tmp/t1", label: "t1", main: "/tmp/t1" },
			terminal: "t7",
			launched: 1_000,
			copy: { kind: "full", path: "/tmp/wt-a", branch: "wt/a", base: "main" },
		});
		const pilotMint = await admin.http.mintToken({ role: "pilot", tower_id: tower.id, flight_id: flight.id });
		const pilot = createClient({ baseUrl: srv.url, tokenFile: pilotMint.token_file });
		await pilot.agents.registerSession(tower.id, { key: `${tower.id}/a@t7`, terminal: "t7" });
		const ticket = await pilot.tickets.create({ place_key: "/tmp/t1", place_label: "t1", title: "inbox item", body: "b" });
		const plain = await admin.agents.getControllerInbox(tower.id);
		expect(plain.status).toBeUndefined();
		expect(plain.counts.total).toBe(1);
		expect(plain.updates).toHaveLength(1);
		expect(plain.updates[0].ticket_id).toBe(ticket.id);

		const withStatus = await admin.agents.getControllerInbox(tower.id, { includeStatus: true });
		expect(withStatus.status).toMatchObject({ tower_id: tower.id, flights: [expect.objectContaining({ callsign: "a" })] });

		const remaining = await admin.agents.markInboxRead(tower.id, {
			cursor: plain.cursor,
			message_cursor: plain.message_cursor,
			conditions: plain.conditions,
		});
		expect(remaining).toEqual({ total: 0, updates: 0, messages: 0, conditions: 0 });
	});

	test("getTowerStatus populates session_file for controller/human tokens and omits it for pilot tokens", async () => {
		const home = mkHome();
		const agentDir = path.join(home, "omp-agent");
		const sessionDir = path.join(agentDir, "sessions", "proj");
		fs.mkdirSync(sessionDir, { recursive: true });
		const sessionFile = path.join(sessionDir, "2026-12-21T00-00-00-000Z_omp-status-1.jsonl");
		fs.writeFileSync(sessionFile, '{"type":"session"}\n');
		const srv = await startServer(home, { PI_CODING_AGENT_DIR: agentDir });
		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		const t1 = (await admin.agents.createTower({ place_key: "/tmp/t1", folder: "/tmp/t1" })).id;
		const flight = await admin.agents.upsertFlight(t1, "a", {
			callsign: "a",
			title: "Parser",
			charter: "work",
			repo: { key: "/tmp/t1", label: "t1", main: "/tmp/t1" },
			terminal: "t7",
			launched: 1_000,
			copy: { kind: "full", path: "/tmp/wt-a", branch: "wt/a", base: "main" },
		});
		const pilotMint = await admin.http.mintToken({ role: "pilot", tower_id: t1, flight_id: flight.id });
		const pilot = createClient({ baseUrl: srv.url, tokenFile: pilotMint.token_file });
		await pilot.agents.registerSession(t1, { key: `${t1}/a@t7`, terminal: "t7" });
		await pilot.agents.updateSession(t1, `${t1}/a@t7`, { terminal: "t7", omp_session_id: "omp-status-1" });

		const adminStatus = await admin.agents.getTowerStatus(t1);
		expect(adminStatus.flights[0]?.session_file).toBe(sessionFile);

		const pilotStatus = await pilot.agents.getTowerStatus(t1);
		expect(pilotStatus.flights[0]?.session_file).toBeUndefined();
	});
});
