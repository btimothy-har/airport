import { afterEach, describe, expect, test } from "bun:test";
import { AirportError, createClient, FolderClaimConflictError } from "../index.ts";
import { cleanupTestServers, mkHome, startServer } from "./helpers.ts";

afterEach(cleanupTestServers);

async function agentsAtTower() {
	const srv = await startServer(mkHome());
	const { agents } = createClient({ baseUrl: srv.url, token: srv.humanToken });
	await agents.createTower({ id: "t1", place_key: "/tmp/t1", place_path: "/tmp/t1" });
	return agents;
}

describe("agents client", () => {
	test("towers create, list, get, and 404/409 AirportError mapping work against the real server", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const client = createClient({ baseUrl: srv.url, token: srv.humanToken });

		const created = await client.agents.createTower({
			id: "t1",
			place_key: "/tmp/t1",
			place_path: "/tmp/t1",
			repo_label: "airport",
		});
		expect(created.id).toBe("t1");
		expect(created.place_key).toBe("/tmp/t1");

		const listed = await client.agents.listTowers();
		expect(listed.map(t => t.id)).toEqual(["t1"]);

		const fetched = await client.agents.getTower("t1");
		expect(fetched).toEqual(created);

		await expect(client.agents.getTower("missing")).rejects.toThrow(AirportError);
		await expect(client.agents.getTower("missing")).rejects.toMatchObject({
			status: 404,
			code: "not_found",
			kind: "not_found",
		});

		await expect(
			client.agents.createTower({ id: "t1", place_key: "/tmp/t1", place_path: "/tmp/t1" }),
		).rejects.toMatchObject({ status: 409, code: "conflict", kind: "conflict" });
	});

	test("tower filters and explicit workspace clearing go through the client", async () => {
		const agents = await agentsAtTower();
		await agents.createTower({ id: "t2", place_key: "/tmp/t2", place_path: "/tmp/t2", workspace_id: "ws-two" });
		expect((await agents.listTowers({ workspace_id: "ws-two" })).map(t => t.id)).toEqual(["t2"]);
		expect((await agents.listTowers({ place_key: "/tmp/t1" })).map(t => t.id)).toEqual(["t1"]);
		await agents.updateTower("t2", { workspace_id: null });
		expect(await agents.listTowers({ workspace_id: "ws-two" })).toEqual([]);
		const ended = await agents.endTower("t2");
		expect(ended).toMatchObject({ ended: true, released_tickets: [], tower: { id: "t2", workspace_id: null } });
		expect(ended.tower.ended_at).toBeGreaterThan(0);
		expect(await agents.endTower("t2")).toMatchObject({ ended: false, released_tickets: [] });
	});

	test("tower settings are visible through tower lookup and scrub context", async () => {
		const agents = await agentsAtTower();
		await agents.updateTower("t1", { label: "renamed", reports_enabled: true });
		expect(await agents.getTower("t1")).toMatchObject({ label: "renamed", reports_enabled: true });
		expect(await agents.getScrubContext("t1")).toMatchObject({ reports_enabled: true, place_paths: ["/tmp/t1"] });
	});

	test("flight records can be put, listed, guarded with expectedTerminal, and deleted", async () => {
		const agents = await agentsAtTower();
		const base = {
			id: "f1",
			title: "Test flight",
			charter: "Build client",
			repo: { key: "repo-t1", label: "Example", main: "/tmp/t1" },
			terminal: "p1",
			launched: 1000,
			copy: { path: "/tmp/wt/f1", branch: "work", base: "main" },
		};
		await agents.upsertFlight("t1", "f1", base, { expectedTerminal: "none" });
		expect(await agents.listFlights("t1")).toMatchObject([{ id: "f1", terminal: "p1", title: "Test flight" }]);
		await expect(
			agents.upsertFlight("t1", "f1", { ...base, terminal: "p2" }, { expectedTerminal: "none" }),
		).rejects.toMatchObject({ status: 409, code: "conflict", kind: "conflict" });
		await agents.upsertFlight("t1", "f1", { ...base, terminal: "p2" }, { expectedTerminal: "p1" });
		await expect(agents.deleteFlight("t1", "f1", { expectedTerminal: "p1" })).rejects.toMatchObject({
			status: 409,
			code: "conflict",
			kind: "conflict",
		});
		await agents.deleteFlight("t1", "f1", { expectedTerminal: "p2" });
		expect(await agents.listFlights("t1")).toEqual([]);
	});

	test("session keys with slashes and at signs work in lookups, updates and prefix deletes", async () => {
		const agents = await agentsAtTower();
		await agents.registerSession("t1", { key: "t1/f1@p1", terminal: "p1" });
		await agents.registerSession("t1", { key: "t1/f2@p2", terminal: "p2" });
		await agents.updateSession("t1", "t1/f1@p1", { terminal: "p1", omp_session_id: "omp-1" });
		expect(await agents.listSessions("t1", "t1/f1@")).toMatchObject([
			{ key: "t1/f1@p1", terminal: "p1", omp_session_id: "omp-1", worktree: null },
		]);
		await agents.forgetSessions("t1", "t1/f1@");
		expect((await agents.listSessions("t1")).map(s => s.key)).toEqual(["t1/f2@p2"]);
	});

	test("registerSession with run_id and goodbyeSession end only the matching run", async () => {
		const agents = await agentsAtTower();
		const first = await agents.registerSession("t1", { key: "t1/f1@p1", terminal: "p1", run_id: "run_0000000000000001" });
		expect(first).toMatchObject({ key: "t1/f1@p1", terminal: "p1", run_id: "run_0000000000000001", presence: "out_of_contact", ended_reason: null });

		const ended = await agents.goodbyeSession("t1", "t1/f1@p1", { run_id: "run_0000000000000001" });
		expect(ended).toMatchObject({ run_id: "run_0000000000000001", presence: "ended", ended_reason: "goodbye" });

		const second = await agents.registerSession("t1", { key: "t1/f1@p1", terminal: "p1", run_id: "run_0000000000000002" });
		expect(second).toMatchObject({ run_id: "run_0000000000000002", presence: "out_of_contact", ended_reason: null });

		// A late goodbye for the earlier run is a no-op and leaves the newer run intact.
		const late = await agents.goodbyeSession("t1", "t1/f1@p1", { run_id: "run_0000000000000001" });
		expect(late).toMatchObject({ run_id: "run_0000000000000002", presence: "out_of_contact", ended_reason: null });
	});

	test("controller news returns recorded read marks, post_cursor, and hold_number conditions", async () => {
		const agents = await agentsAtTower();
		const conditions = [{ flight_terminal: "f1@p1", condition: "held", hold_number: 2 }] as const;
		await agents.markControllerRead("t1", { cursor: 7, post_cursor: 4, conditions: [...conditions] });
		expect(await agents.getControllerNews("t1", "/tmp/t1")).toMatchObject({
			cursor: 7,
			post_cursor: 4,
			posts: [],
			conditions,
		});
	});

	test("folder claims can be claimed, listed, conflicted with typed holder, and released via CAS", async () => {
		const srv = await startServer(mkHome());
		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		await admin.agents.createTower({ id: "t1", place_key: "/tmp/shared", place_path: "/tmp/shared" });
		const m1 = await admin.http.mintToken({ role: "controller", tower_id: "t1", flight_id: null, terminal_key: "controller:t1" });
		const m2 = await admin.http.mintToken({ role: "controller", tower_id: "t1", flight_id: null, terminal_key: "controller:t1" });
		const c1 = createClient({ baseUrl: srv.url, tokenFile: m1.token_file });
		const c2 = createClient({ baseUrl: srv.url, tokenFile: m2.token_file });

		const claimed = await c1.agents.claimFolder("t1");
		expect(claimed).toMatchObject({ place_key: "/tmp/shared", tower_id: "t1", token_id: m1.token_id });
		expect(await admin.agents.listFolderClaims("/tmp/shared")).toEqual([claimed]);

		let conflict: unknown;
		try {
			await c2.agents.claimFolder("t1");
		} catch (error) {
			conflict = error;
		}
		expect(conflict).toBeInstanceOf(FolderClaimConflictError);
		expect(conflict).toMatchObject({ status: 409, code: "folder_claimed", claim: { place_key: claimed.place_key, tower_id: claimed.tower_id } });
		expect("token_id" in (conflict as FolderClaimConflictError).claim).toBe(false);
		await admin.agents.releaseFolderClaim("t1", { expectedTokenId: "tok-wrong" });
		expect(await admin.agents.listFolderClaims("/tmp/shared")).toEqual([claimed]);

		await admin.agents.releaseFolderClaim("t1", { expectedTokenId: m1.token_id });
		expect(await admin.agents.listFolderClaims("/tmp/shared")).toEqual([]);
	});

	test("getControllerInbox returns unread items with optional status and markInboxRead advances cursors", async () => {
		const srv = await startServer(mkHome());
		const admin = createClient({ baseUrl: srv.url, token: srv.humanToken });
		await admin.agents.createTower({ id: "t1", place_key: "/tmp/t1", place_path: "/tmp/t1" });
		const pilotMint = await admin.http.mintToken({ role: "pilot", tower_id: "t1", flight_id: "a", terminal_key: "t7" });
		const pilot = createClient({ baseUrl: srv.url, tokenFile: pilotMint.token_file });
		const ticket = await pilot.tickets.create({ place_key: "/tmp/t1", place_label: "t1", title: "inbox item", body: "b" });
		const plain = await admin.agents.getControllerInbox("t1");
		expect(plain.status).toBeUndefined();
		expect(plain.counts.total).toBe(1);
		expect(plain.updates).toHaveLength(1);
		expect(plain.updates[0].ticket_id).toBe(ticket.id);

		const withStatus = await admin.agents.getControllerInbox("t1", { includeStatus: true });
		expect(withStatus.status).toMatchObject({ tower_id: "t1", flights: [] });

		const remaining = await admin.agents.markInboxRead("t1", {
			cursor: plain.cursor,
			post_cursor: plain.post_cursor,
			conditions: plain.conditions,
		});
		expect(remaining).toEqual({ total: 0, updates: 0, messages: 0, conditions: 0 });
	});

	test("reportSessionActivity updates all four activity states, ignores stale runs, and rejects ended runs with 409", async () => {
		const agents = await agentsAtTower();
		await agents.registerSession("t1", { key: "t1/a@t7", terminal: "t7", run_id: "run_1" });
		for (const activity of ["working", "blocked", "error", "idle"] as const) {
			const updated = await agents.reportSessionActivity("t1", "t1/a@t7", { activity, run_id: "run_1" });
			expect(updated.activity).toBe(activity);
			expect(updated.activity_changed_at).toBeNumber();
		}
		// Stale run_id is a 200 no-op leaving current activity unchanged.
		const stale = await agents.reportSessionActivity("t1", "t1/a@t7", { activity: "working", run_id: "run_old" });
		expect(stale.activity).toBe("idle");
		// Ended run returns 409 conflict.
		await agents.goodbyeSession("t1", "t1/a@t7", { run_id: "run_1" });
		let conflict: unknown;
		try {
			await agents.reportSessionActivity("t1", "t1/a@t7", { activity: "working", run_id: "run_1" });
		} catch (error) {
			conflict = error;
		}
		expect(conflict).toBeInstanceOf(AirportError);
		expect(conflict).toMatchObject({ status: 409, code: "conflict" });
	});
});
