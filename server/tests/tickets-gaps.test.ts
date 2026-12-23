import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { api, bearer, mintToken, mkFlight, mkTicket, postUpdate, setFlightTerminal } from "./tickets-fixture.ts";
import { testServerEnv } from "../../testing/server.ts";

type AssignResp = components["schemas"]["AssignTicketResponse"];
type ControllerInbox = components["schemas"]["ControllerInboxResponse"];
type ControllerState = components["schemas"]["ControllerState"];
type ErrBody = components["schemas"]["ErrorResponse"];
type LabelList = components["schemas"]["LabelListResponse"];
type ReleaseAllResp = components["schemas"]["ReleaseAllTicketsResponse"];
type SessionList = components["schemas"]["SessionListResponse"];
type SessionRecord = components["schemas"]["SessionView"];
type Ticket = components["schemas"]["Ticket"];
type TicketList = components["schemas"]["TicketListResponse"];
type TicketPlaceList = components["schemas"]["TicketPlaceListResponse"];
type TicketView = components["schemas"]["TicketView"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];

afterEach(async () => {
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Process already exited.
		}
	}
	while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

function mkHome(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-tickets-gaps-"));
	temps.push(dir);
	return dir;
}

async function stopServer(proc: Bun.Subprocess) {
	const idx = procs.indexOf(proc);
	if (idx !== -1) procs.splice(idx, 1);
	try {
		proc.kill("SIGTERM");
		await proc.exited;
	} catch {
		// Process already exited.
	}
}

async function startAt(home = mkHome()) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
	const proc = Bun.spawn([BIN, "serve"], {
		env: testServerEnv(home),
		stdout: "pipe",
		stderr: "pipe",
	});
	procs.push(proc);
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				try {
					if ((await fetch(`${url}/api/v1/health`)).ok) {
						const humanToken = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, humanToken, home };
					}
				} catch {
					// Listener not accepting connections yet.
				}
			}
		}
		if (proc.exitCode !== null) break;
		// Real subprocess startup has no in-process readiness signal; poll until server.url and /health answer.
		await Bun.sleep(20);
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

async function runServeExpectFail(home: string) {
	const proc = Bun.spawn([BIN, "serve"], {
		env: testServerEnv(home),
		stdout: "pipe",
		stderr: "pipe",
	});
	procs.push(proc);
	const exitCode = await proc.exited;
	const stderr = await new Response(proc.stderr as ReadableStream).text();
	return { exitCode, stderr };
}

async function mkTower(url: string, tok: string, placeKey = "/work/repo-t1"): Promise<string> {
	const r = await api<{ id: string }>(url, "/api/v1/towers", "POST", bearer(tok), { place_key: placeKey, folder: placeKey });
	expect(r.status).toBe(201);
	return r.body.id;
}
async function setupWorld() {
	const s = await startAt();
	const t1 = await mkTower(s.url, s.humanToken, "/work/repo-t1");
	const t2 = await mkTower(s.url, s.humanToken, "/work/repo-t2");
	const ctrl1 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t1, terminal_key: "ctrl1" });
	const pilot1a = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: t1, flight_id: "f1", terminal_key: "term1" });
	const pilot1a2 = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: t1, flight_id: "f1", terminal_key: "term1b" });
	const pilot1b = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: t1, flight_id: "f2", terminal_key: "term2" });
	const t1Flights = await api<{ flights: Array<{ id: string; callsign: string }> }>(s.url, `/api/v1/towers/${t1}/flights`, "GET", bearer(ctrl1));
	const f1Id = t1Flights.body.flights.find(f => f.callsign === "f1")!.id;
	const f2Id = t1Flights.body.flights.find(f => f.callsign === "f2")!.id;
	const ctrl2 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t2, terminal_key: "ctrl2" });
	const f9 = await mkFlight(s.url, ctrl2, t2, "f9", "term9", "/work/repo-t2");
	const pilot2 = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: t2, flight_id: "f9", terminal_key: "term9" });
	return { ...s, t1, t2, f1Id, f2Id, f9Id: f9.id, ctrl1, pilot1a, pilot1a2, pilot1b, ctrl2, pilot2 };
}

async function mustUpdate(url: string, tok: string, id: number, body: Record<string, unknown>) {
	const r = await postUpdate(url, tok, id, body);
	expect(r.status).toBe(201);
	return r.body;
}

const getTicket = (url: string, tok: string, id: number) =>
	api<TicketView & ErrBody>(url, `/api/v1/tickets/${id}`, "GET", bearer(tok));
const listTickets = (url: string, tok: string, query = "") =>
	api<TicketList & ErrBody>(url, `/api/v1/tickets${query}`, "GET", bearer(tok));
const patchMeta = (url: string, tok: string, id: number, body: Record<string, unknown>) =>
	api<TicketView & ErrBody>(url, `/api/v1/tickets/${id}/metadata`, "PATCH", bearer(tok), body);
const assignTicket = (url: string, tok: string, id: number, body: Record<string, unknown>) =>
	api<AssignResp & ErrBody>(url, `/api/v1/tickets/${id}/assignment`, "PUT", bearer(tok), body);
const releaseAll = (url: string, tok: string, body: Record<string, unknown>) =>
	api<ReleaseAllResp & ErrBody>(url, "/api/v1/tickets/release-all", "POST", bearer(tok), body);
const getCtrl = (url: string, tok: string, tower: string) =>
	api<ControllerState & ErrBody>(url, `/api/v1/towers/${tower}/controller`, "GET", bearer(tok));
const patchCtrl = (url: string, tok: string, body: Record<string, unknown>, tower: string) =>
	api<ControllerState & ErrBody>(url, `/api/v1/towers/${tower}/controller`, "PATCH", bearer(tok), body);
const getInbox = (url: string, tok: string, tower: string) =>
	api<ControllerInbox & ErrBody>(url, `/api/v1/towers/${tower}/inbox`, "GET", bearer(tok));
const markRead = (url: string, tok: string, body: Record<string, unknown>, tower: string) =>
	api<ErrBody>(url, `/api/v1/towers/${tower}/inbox/read`, "POST", bearer(tok), body);
const regSession = (url: string, tok: string, tower: string, key: string, terminal: string, runId?: string) =>
	api<SessionRecord>(url, `/api/v1/towers/${tower}/sessions`, "POST", bearer(tok), { key, terminal, ...(runId ? { run_id: runId } : {}) });
const patchSession = (url: string, tok: string, tower: string, key: string, body: Record<string, unknown>) =>
	api<SessionRecord & ErrBody>(url, `/api/v1/towers/${tower}/sessions/${encodeURIComponent(key)}`, "PATCH", bearer(tok), body);

describe("durability and database open", () => {
	test("live ticket, notes, history, pending inbox updates, non-default watch, and branch recording survive a server restart", async () => {
		const w = await setupWorld();
		expect((await patchCtrl(w.url, w.ctrl1, { watch_seconds: 45 }, w.t1)).status).toBe(200);
		expect((await patchCtrl(w.url, w.ctrl2, { watch_seconds: 75 }, w.t2)).status).toBe(200);

		const t1 = await mkTicket(w.url, w.pilot1a, { title: "Survives restart" });
		await mustUpdate(w.url, w.ctrl1, t1.id, { state: "ready", text: "ready" });
		await mustUpdate(w.url, w.pilot1a, t1.id, { state: "claimed", text: "claimed" });
		await mustUpdate(w.url, w.pilot1a, t1.id, { state: "claimed", text: "before restart", branch: "feat-keep" });

		const t2 = await mkTicket(w.url, w.ctrl1, { title: "Branch after restart" });
		await mustUpdate(w.url, w.ctrl1, t2.id, { state: "ready", text: "ready" });
		await mustUpdate(w.url, w.pilot1a, t2.id, { state: "claimed", text: "claimed" });

		const t2Ticket = await mkTicket(w.url, w.pilot2, { place_key: "/work/repo-t2", place_label: "Repo T2", title: "Tower two ticket" });
		expect((await getInbox(w.url, w.ctrl1, w.t1)).body.updates.map(u => [u.ticket_id, u.kind])).toEqual([[t1.id, "filed"]]);

		await stopServer(w.proc);
		const restarted = await startAt(w.home);

		const view1 = await getTicket(restarted.url, w.ctrl1, t1.id);
		expect(view1.status).toBe(200);
		expect(view1.body.ticket).toMatchObject({ title: "Survives restart", state: "claimed", branch: "feat-keep" });
		expect(view1.body.updates.map(u => [u.kind, u.text])).toEqual([
			["filed", "filed"],
			["promote", "ready"],
			["claim", "claimed"],
			["note", "before restart"],
		]);

		expect((await getCtrl(restarted.url, w.ctrl1, w.t1)).body.watch_seconds).toBe(45);
		expect((await getInbox(restarted.url, w.ctrl1, w.t1)).body.updates.map(u => [u.ticket_id, u.kind])).toEqual([[t1.id, "filed"]]);

		expect((await getCtrl(restarted.url, w.ctrl2, w.t2)).body.watch_seconds).toBe(75);
		const inboxT2 = await getInbox(restarted.url, w.ctrl2, w.t2);
		expect(inboxT2.body.updates.map(u => [u.ticket_id, u.kind])).toEqual([[t2Ticket.id, "filed"]]);
		expect(inboxT2.body.cursor).toBeGreaterThan(0);

		expect((await mustUpdate(restarted.url, w.pilot1a, t1.id, { state: "claimed", text: "still going" })).ticket.branch).toBe("feat-keep");
		expect(
			(await mustUpdate(restarted.url, w.pilot1a, t2.id, { state: "claimed", text: "first post-restart", branch: "feat-after" })).ticket.branch,
		).toBe("feat-after");
	});

	test("opening a DELETE-mode database converts it to WAL and keeps db, wal, and shm files at mode 0600", async () => {
		const s = await startAt();
		const dbPath = path.join(s.home, "airport.db");
		await mkTower(s.url, s.humanToken);
		expect([dbPath, `${dbPath}-wal`, `${dbPath}-shm`].map(f => fs.statSync(f).mode & 0o777)).toEqual([0o600, 0o600, 0o600]);

		await stopServer(s.proc);
		const plain = new Database(dbPath);
		plain.exec("PRAGMA journal_mode = DELETE");
		expect(plain.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
		plain.close(true);

		const reopened = await startAt(s.home);
		await mkTicket(reopened.url, reopened.humanToken);
		const probe = new Database(dbPath, { readonly: true });
		expect(probe.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
		probe.close(true);
		expect([dbPath, `${dbPath}-wal`, `${dbPath}-shm`].map(f => fs.statSync(f).mode & 0o777)).toEqual([0o600, 0o600, 0o600]);
	});

	test("refusing a negative user_version or future-version WAL database fails startup and leaves no extra sidecars", async () => {
		const homeNeg = mkHome();
		const negPath = path.join(homeNeg, "airport.db");
		const negDb = new Database(negPath, { create: true });
		negDb.exec("CREATE TABLE sentinel (id INTEGER PRIMARY KEY); INSERT INTO sentinel VALUES (1); PRAGMA user_version = -1;");
		negDb.close(true);
		const negBytes = fs.readFileSync(negPath);

		const negRun = await runServeExpectFail(homeNeg);
		expect(negRun.exitCode).not.toBe(0);
		expect(negRun.stderr).toContain(
			"this database was made by another build of the airport (schema version -1, this build uses 1)",
		);
		expect(fs.readFileSync(negPath).equals(negBytes)).toBe(true);
		expect([`${negPath}-wal`, `${negPath}-shm`].map(f => fs.existsSync(f))).toEqual([false, false]);

		const s = await startAt();
		const walPath = path.join(s.home, "airport.db");
		await mkTower(s.url, s.humanToken);
		await stopServer(s.proc);
		const walDb = new Database(walPath);
		walDb.exec("PRAGMA user_version = 999; PRAGMA wal_checkpoint(TRUNCATE);");
		walDb.close(true);
		fs.rmSync(`${walPath}-wal`, { force: true });
		fs.rmSync(`${walPath}-shm`, { force: true });
		const walBytes = fs.readFileSync(walPath);

		const walRun = await runServeExpectFail(s.home);
		expect(walRun.exitCode).not.toBe(0);
		expect(walRun.stderr).toContain(
			"this database was made by another build of the airport (schema version 999, this build uses 1)",
		);
		expect(fs.readFileSync(walPath).equals(walBytes)).toBe(true);
		expect([`${walPath}-wal`, `${walPath}-shm`].map(f => fs.existsSync(f))).toEqual([false, false]);
	});
});

describe("reading tickets and places", () => {
	test("reading an unknown ticket returns 404 and 25 notes are returned in write order without truncation", async () => {
		const w = await setupWorld();
		const missing = await getTicket(w.url, w.ctrl1, 99999);
		expect(missing.status).toBe(404);
		expect(missing.body.message).toBe("no ticket #99999");

		const t = await mkTicket(w.url, w.ctrl1);
		await mustUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "ready" });
		await mustUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "claimed" });
		const expectedNotes: string[] = [];
		for (let i = 1; i <= 25; i++) {
			const text = `note-${i}`;
			expectedNotes.push(text);
			await mustUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text });
		}
		const view = await getTicket(w.url, w.ctrl1, t.id);
		expect(view.body.updates).toHaveLength(28);
		expect(view.body.updates.filter(u => u.kind === "note").map(u => u.text)).toEqual(expectedNotes);
	});

	test("listing tickets tie-breaks equal ready ranks by numeric id across 9 and 10 and sorts non-ready rows by id", async () => {
		const w = await setupWorld();
		for (let i = 1; i <= 12; i++) await mkTicket(w.url, w.ctrl1, { title: `T${i}` });

		await mustUpdate(w.url, w.ctrl1, 10, { state: "ready", text: "r10", rank: 1 });
		await mustUpdate(w.url, w.pilot1a, 10, { state: "claimed", text: "c10" });
		await mustUpdate(w.url, w.ctrl1, 9, { state: "ready", text: "r9", rank: 1 });
		await mustUpdate(w.url, w.pilot1a, 10, { state: "ready", text: "rel10" });

		await mustUpdate(w.url, w.ctrl1, 11, { state: "ready", text: "r11", rank: 1 });
		await mustUpdate(w.url, w.pilot1a, 11, { state: "claimed", text: "c11" });
		await mustUpdate(w.url, w.pilot1a, 11, { state: "done", text: "d11" });

		await mustUpdate(w.url, w.ctrl1, 1, { state: "ready", text: "r1", rank: 5 });
		await mustUpdate(w.url, w.pilot1b, 1, { state: "claimed", text: "c1" });
		await mustUpdate(w.url, w.ctrl1, 12, { state: "closed", text: "drop", closed_as: "dropped" });

		const db = new Database(path.join(w.home, "airport.db"));
		db.exec("UPDATE tickets SET rank = 1 WHERE id IN (9, 10)");
		db.close(true);

		const listed = await listTickets(w.url, w.ctrl1);
		expect(listed.body.tickets.map(r => r.ticket.id)).toEqual([9, 10, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12]);
	});

	test("listing tickets matches place keys case-sensitively and deduplicates repeated place query params", async () => {
		const s = await startAt();
		const upper = await mkTicket(s.url, s.humanToken, { place_key: "/work/Repo-A", place_label: "Upper", title: "U" });
		const lower = await mkTicket(s.url, s.humanToken, { place_key: "/work/repo-a", place_label: "Lower", title: "L" });

		expect((await listTickets(s.url, s.humanToken, "?place=/work/Repo-A")).body.tickets.map(r => r.ticket.id)).toEqual([upper.id]);
		expect((await listTickets(s.url, s.humanToken, "?place=/work/repo-a")).body.tickets.map(r => r.ticket.id)).toEqual([lower.id]);
		expect((await listTickets(s.url, s.humanToken, "?place=/work/REPO-A")).body.tickets).toEqual([]);
		expect(
			(await listTickets(s.url, s.humanToken, "?place=/work/repo-a&place=/work/repo-a")).body.tickets.map(r => r.ticket.id),
		).toEqual([lower.id]);
	});

	test("listing ticket places handles empty DB, label and key tie-break, closed-only places, and filed_by ordering", async () => {
		const w = await setupWorld();
		expect((await api<TicketPlaceList>(w.url, "/api/v1/tickets/places", "GET", bearer(w.humanToken))).body.places).toEqual([]);

		const closedOnly = await mkTicket(w.url, w.humanToken, { place_key: "/work/z-repo", place_label: "Alpha", title: "Z" });
		await mustUpdate(w.url, w.humanToken, closedOnly.id, { state: "closed", text: "drop", closed_as: "dropped" });
		await mkTicket(w.url, w.ctrl1, { place_key: "/work/a-repo", place_label: "Alpha", title: "A1" });
		await mkTicket(w.url, w.humanToken, { place_key: "/work/m-repo", place_label: "Beta", title: "M" });
		await mkTicket(w.url, w.humanToken, { place_key: "/work/a-repo", place_label: "Alpha", title: "A2" });

		expect((await api<TicketPlaceList>(w.url, "/api/v1/tickets/places", "GET", bearer(w.humanToken))).body.places).toEqual([
			{ key: "/work/a-repo", label: "Alpha" },
			{ key: "/work/z-repo", label: "Alpha" },
			{ key: "/work/m-repo", label: "Beta" },
		]);
		expect(
			(await api<TicketPlaceList>(w.url, "/api/v1/tickets/places?filed_by=human", "GET", bearer(w.humanToken))).body.places.map(
				p => p.key,
			),
		).toEqual(["/work/z-repo", "/work/m-repo", "/work/a-repo"]);
		expect((await api<TicketPlaceList>(w.url, "/api/v1/tickets/places?filed_by=nobody", "GET", bearer(w.humanToken))).body.places).toEqual(
			[],
		);
	});
});

describe("releasing, claiming, and closing", () => {
	test("single release computes max ready rank + 1 per place when rankless and preserves middle rank and sibling held tickets", async () => {
		const w = await setupWorld();
		for (let i = 1; i <= 4; i++) await mkTicket(w.url, w.ctrl1, { title: `A${i}` });
		const b1 = await mkTicket(w.url, w.ctrl2, { place_key: "/work/repo-t2", place_label: "Repo T2", title: "B1" });
		const b2 = await mkTicket(w.url, w.ctrl2, { place_key: "/work/repo-t2", place_label: "Repo T2", title: "B2" });
		await mustUpdate(w.url, w.ctrl2, b1.id, { state: "ready", text: "r", rank: 1 });
		await mustUpdate(w.url, w.ctrl2, b2.id, { state: "ready", text: "r", rank: 2 });

		for (const rank of [1, 2, 3, 4]) await mustUpdate(w.url, w.ctrl1, rank, { state: "ready", text: "r", rank });
		for (const id of [2, 3, 4]) await mustUpdate(w.url, w.pilot1a, id, { state: "claimed", text: "c" });
		const db = new Database(path.join(w.home, "airport.db"));
		db.exec("UPDATE tickets SET rank = 5 WHERE id = 1; UPDATE tickets SET rank = NULL WHERE id = 4;");
		db.close(true);

		expect((await mustUpdate(w.url, w.pilot1a, 2, { state: "ready", text: "keep middle" })).ticket.rank).toBe(2);
		expect((await getTicket(w.url, w.ctrl1, 3)).body.ticket.state).toBe("claimed");
		expect((await getTicket(w.url, w.ctrl1, 4)).body.ticket.state).toBe("claimed");
		expect((await mustUpdate(w.url, w.pilot1a, 4, { state: "ready", text: "rankless" })).ticket.rank).toBe(6);

		// Rankless release in a place with zero ready rows gets rank 1 despite ready rows in another place.
		const solo = await mkTicket(w.url, w.humanToken, { place_key: "/work/solo", place_label: "Solo", title: "Solo" });
		await mustUpdate(w.url, w.humanToken, solo.id, { state: "ready", text: "r" });
		await mustUpdate(w.url, w.humanToken, solo.id, { state: "claimed", text: "c" });
		const db2 = new Database(path.join(w.home, "airport.db"));
		db2.exec(`UPDATE tickets SET rank = NULL WHERE id = ${solo.id}`);
		db2.close(true);
		expect((await mustUpdate(w.url, w.humanToken, solo.id, { state: "ready", text: "first in place" })).ticket.rank).toBe(1);
	});

	test("rankless single release ranks within the exact folder, including case and underscores", async () => {
		const { url, humanToken, home } = await startAt();
		const targets = [];
		const db = new Database(path.join(home, "airport.db"));
		for (const [place_key, rank, expected] of [["/w/a_b", 2, 3], ["/w/A_B", 10, 11], ["/w/axb", 20, null]] as const) {
			const ready = await mkTicket(url, humanToken, { place_key });
			await mustUpdate(url, humanToken, ready.id, { state: "ready", text: "r" });
			if (expected !== null) {
				const held = await mkTicket(url, humanToken, { place_key });
				await mustUpdate(url, humanToken, held.id, { state: "ready", rank: 2, text: "r" });
				await mustUpdate(url, humanToken, held.id, { state: "claimed", text: "c" });
				db.run("UPDATE tickets SET rank = NULL WHERE id = ?", [held.id]);
				targets.push({ id: held.id, expected });
			}
			db.run("UPDATE tickets SET rank = ? WHERE id = ?", [rank, ready.id]);
		}
		db.close(true);
		for (const { id, expected } of targets) {
			expect((await mustUpdate(url, humanToken, id, { state: "ready", text: "release" })).ticket.rank).toBe(expected);
		}
	});

	test("re-ranking leaves unchanged queue neighbors' updated_at alone, even on repeat", async () => {
		const { url, ctrl1, home } = await setupWorld();
		const [first, second, target] = await Promise.all([mkTicket(url, ctrl1), mkTicket(url, ctrl1), mkTicket(url, ctrl1)]);
		for (const [i, t] of [first, second, target].entries()) await mustUpdate(url, ctrl1, t.id, { state: "ready", rank: i + 1, text: "r" });
		const db = new Database(path.join(home, "airport.db"));
		db.run("UPDATE tickets SET updated_at = id");
		db.close(true);
		const read = async (id: number) => (await getTicket(url, ctrl1, id)).body.ticket;
		const rerank = { state: "ready", rank: 2, text: "rerank" };
		const moved = await mustUpdate(url, ctrl1, target.id, rerank);
		expect(moved.ticket.rank).toBe(2);
		expect((await read(first.id)).updated_at).toBe(first.id);
		const shifted = await read(second.id);
		expect(shifted.rank).toBe(3);
		expect(shifted.updated_at).toBeGreaterThan(second.id);
		const repeated = await mustUpdate(url, ctrl1, target.id, rerank);
		expect(repeated.ticket.updated_at).toBe(repeated.update.at);
		expect((await read(first.id)).updated_at).toBe(first.id);
		expect((await read(second.id)).updated_at).toBe(shifted.updated_at);
	});

	test("release-all ranks mixed ranked and rankless tickets per place across 9 and 10, preserves branch and pull, and is a no-op on repeat", async () => {
		const w = await setupWorld();
		for (let i = 1; i <= 10; i++) {
			const inT2 = i >= 6 && i <= 8;
			await mkTicket(w.url, w.humanToken, {
				place_key: inT2 ? "/work/repo-t2" : "/work/repo-t1",
				place_label: inT2 ? "Repo T2" : "Repo T1",
				title: `Item ${i}`,
			});
			await mustUpdate(w.url, w.humanToken, i, { state: "ready", text: "r", rank: 10 });
		}
		for (const id of [10, 3, 9]) await mustUpdate(w.url, w.pilot1a, id, { state: "claimed", text: "c" });
		await mustUpdate(w.url, w.pilot2, 8, { state: "claimed", text: "c" });
		await mustUpdate(w.url, w.pilot1a, 3, {
			state: "claimed",
			text: "wip",
			branch: "feat-keep",
			pull: "https://example.test/pull/7",
		});

		const db = new Database(path.join(w.home, "airport.db"));
		db.exec(`
			UPDATE tickets SET state = 'closed', closed_as = 'dropped' WHERE id IN (2, 4, 6);
			UPDATE tickets SET rank = 1 WHERE id = 1;
			UPDATE tickets SET rank = 5 WHERE id = 5;
			UPDATE tickets SET rank = 3 WHERE id = 7;
			UPDATE tickets SET rank = 2 WHERE id = 3;
			UPDATE tickets SET rank = NULL WHERE id IN (8, 9, 10);
		`);
		db.close(true);

		const rel1 = await releaseAll(w.url, w.humanToken, { flight_id: w.f1Id, reason: "session ended" });
		expect(rel1.status).toBe(200);
		expect(rel1.body.tickets.map(t => [t.id, t.rank])).toEqual([
			[3, 2],
			[9, 6],
			[10, 7],
		]);
		expect(rel1.body.tickets[0]).toMatchObject({ branch: "feat-keep", pull: "https://example.test/pull/7" });
		const rel2 = await releaseAll(w.url, w.humanToken, { flight_id: w.f9Id, reason: "session ended" });
		expect(rel2.status).toBe(200);
		expect(rel2.body.tickets.map(t => [t.id, t.rank])).toEqual([[8, 4]]);

		const countUpdates = () => {
			const ro = new Database(path.join(w.home, "airport.db"), { readonly: true });
			const row = ro.query("SELECT COUNT(*) AS n FROM ticket_updates").get() as { n: number };
			ro.close(true);
			return row.n;
		};
		const before = countUpdates();
		expect((await releaseAll(w.url, w.humanToken, { flight_id: w.f1Id, reason: "again" })).body.tickets).toEqual([]);
		expect((await releaseAll(w.url, w.humanToken, { flight_id: "fl_missing", reason: "nobody" })).status).toBe(400);
		expect((await releaseAll(w.url, w.humanToken, { flight_id: "fl_0000000000000000", reason: "nobody" })).status).toBe(404);
		expect((await releaseAll(w.url, w.humanToken, { agent_id: "not-an-agent", reason: "nobody" })).status).toBe(400);
		expect((await releaseAll(w.url, w.humanToken, { agent_id: "ag_0000000000000000", reason: "nobody" })).status).toBe(404);
		expect(countUpdates()).toBe(before);
	});

	test("release-all treats flight_id as literal, case-sensitive text and rejects invalid targets", async () => {
		const { url, humanToken } = await startAt();
		const t1 = await mkTower(url, humanToken, "/work/repo-t1");
		const ctrl1 = await mintToken(url, humanToken, { role: "controller", tower_id: t1, terminal_key: "ctrl1" });
		const ids: number[] = [];
		const flightIds: string[] = [];
		for (const [tower_id, place_key, callsign, terminal_key] of [
			[t1, "/work/repo-t1", "f1", "p_a"],
			[t1, "/work/repo-t1", "f2", "pXa"],
			[t1, "/work/repo-t1", "f3", "P_A"],
		]) {
			const fl = await mkFlight(url, ctrl1, tower_id, callsign, terminal_key, place_key);
			const pilot = await mintToken(url, humanToken, { role: "pilot", tower_id, flight_id: fl.id, terminal_key });
			const t = await mkTicket(url, humanToken, { place_key, place_label: place_key });
			await mustUpdate(url, humanToken, t.id, { state: "ready", text: "r" });
			const claim = await mustUpdate(url, pilot, t.id, { state: "claimed", text: "c" });
			expect(claim.ticket.holder).toBe(`${tower_id}/${callsign}@${terminal_key}`);
			ids.push(t.id);
			flightIds.push(fl.id);
		}
		const exact = await releaseAll(url, humanToken, { flight_id: flightIds[0]!, reason: "finished" });
		expect(exact.status).toBe(200);
		expect(exact.body.tickets.map(t => t.id)).toEqual(ids.slice(0, 1));
		const wildcard = await releaseAll(url, humanToken, { flight_id: "fl_%", reason: "no such flight" });
		expect(wildcard.status).toBe(400);
		for (const bad of [
			{ holder: `${t1}/f2@pXa`, reason: "removed field" },
			{ reason: "missing target" },
			{ flight_id: flightIds[1]!, agent_id: "ag_both", reason: "both targets" },
		]) {
			expect((await releaseAll(url, humanToken, bad)).status).toBe(400);
		}
	});

	test("another terminal of the same flight can release a claimed ticket directly", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1);
		await mustUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "r" });
		await mustUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "c" });
		const assigned = await assignTicket(w.url, w.ctrl1, t.id, { flight_id: w.f2Id, seen_holder: `${w.t1}/f1@term1` });
		expect(assigned.body.ticket.assigned_to).toBe("f2");
		expect(assigned.body.ticket.assigned_flight_id).toBe(w.f2Id);

		await setFlightTerminal(w.url, w.humanToken, w.t1, "f1", "term1b");
		const rel = await mustUpdate(w.url, w.pilot1a2, t.id, { state: "ready", text: "released from sibling terminal" });
		expect(rel.ticket).toMatchObject({ state: "ready", holder: null, assigned_to: null });
	});

	test("a pilot from another flight in the same tower cannot report a held ticket done", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1);
		await mustUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "r" });
		await mustUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "c" });
		const before = (await getTicket(w.url, w.ctrl1, t.id)).body;

		const refused = await postUpdate(w.url, w.pilot1b, t.id, { state: "done", text: "not mine" });
		expect(refused.status).toBe(403);
		const after = (await getTicket(w.url, w.ctrl1, t.id)).body;
		expect(after.ticket).toMatchObject({ state: "claimed", holder: `${w.t1}/f1@term1` });
		expect(after.updates).toEqual(before.updates);
	});

	test("closing preserves omitted branch, pull, and rank, leaves surviving ready ranks alone, rejects re-close, and returns 404 for unknown tickets", async () => {
		const w = await setupWorld();
		for (let i = 1; i <= 3; i++) {
			const t = await mkTicket(w.url, w.ctrl1, { title: `T${i}` });
			await mustUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "r", rank: i });
		}
		await mustUpdate(w.url, w.pilot1a, 2, { state: "claimed", text: "c" });
		await mustUpdate(w.url, w.pilot1a, 2, { state: "claimed", text: "wip", branch: "feat-2", pull: "https://example.test/pull/2" });

		const closed = await mustUpdate(w.url, w.ctrl1, 2, { state: "closed", text: "merged", closed_as: "completed" });
		expect(closed.ticket).toMatchObject({
			state: "closed",
			closed_as: "completed",
			branch: "feat-2",
			pull: "https://example.test/pull/2",
			rank: 2,
		});
		expect([(await getTicket(w.url, w.ctrl1, 1)).body.ticket.rank, (await getTicket(w.url, w.ctrl1, 3)).body.ticket.rank]).toEqual([1, 3]);

		const historyBefore = (await getTicket(w.url, w.ctrl1, 2)).body.updates;
		expect((await postUpdate(w.url, w.ctrl1, 2, { state: "closed", text: "again", closed_as: "dropped" })).status).toBe(409);
		expect((await getTicket(w.url, w.ctrl1, 2)).body.updates).toEqual(historyBefore);
		expect((await postUpdate(w.url, w.ctrl1, 99999, { state: "closed", text: "missing", closed_as: "dropped" })).status).toBe(404);
	});

	test("a done parent without a pull request is blocked from closing by multiple open children in sorted order and closes once they close", async () => {
		const w = await setupWorld();
		const parent = await mkTicket(w.url, w.ctrl1, { title: "Parent" });
		const c1 = await mkTicket(w.url, w.ctrl1, { title: "Child 1", parent: parent.id });
		const c2 = await mkTicket(w.url, w.ctrl1, { title: "Child 2", parent: parent.id });
		const c3 = await mkTicket(w.url, w.ctrl1, { title: "Child 3", parent: parent.id });

		await mustUpdate(w.url, w.ctrl1, parent.id, { state: "ready", text: "r" });
		await mustUpdate(w.url, w.pilot1a, parent.id, { state: "claimed", text: "c" });
		await mustUpdate(w.url, w.pilot1a, parent.id, { state: "done", text: "finished without PR" });
		await mustUpdate(w.url, w.ctrl1, c2.id, { state: "closed", text: "drop", closed_as: "dropped" });

		const blocked = await postUpdate(w.url, w.ctrl1, parent.id, { state: "closed", text: "try close", closed_as: "completed" });
		expect(blocked.status).toBe(409);
		expect(blocked.body.message).toBe(`ticket #${parent.id} has open tickets under it: #${c1.id}, #${c3.id}`);

		await mustUpdate(w.url, w.ctrl1, c1.id, { state: "closed", text: "done", closed_as: "completed" });
		await mustUpdate(w.url, w.ctrl1, c3.id, { state: "closed", text: "done", closed_as: "completed" });
		const closed = await mustUpdate(w.url, w.ctrl1, parent.id, { state: "closed", text: "all done", closed_as: "completed" });
		expect(closed.ticket.state).toBe("closed");
	});
});

describe("validation, notes, assignments, and concurrency", () => {
	test("validates title and body bounds, CR/LF trimming, combining accents, error precedence, and preserves next ticket id", async () => {
		const w = await setupWorld();
		const create = (title: string, body: string) =>
			api<Ticket & ErrBody>(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl1), {
				place_key: "/work/repo-t1",
				place_label: "Repo T1",
				title,
				body,
			});

		const t120 = await create(`  ${"a".repeat(120)}  `, `\n${"b".repeat(8000)}\t`);
		expect(t120.status).toBe(201);
		expect(t120.body.id).toBe(1);
		expect(t120.body.title).toHaveLength(120);
		expect(t120.body.body).toHaveLength(8000);

		const crlf = await create("\r\nSingle line\r\n", "ok");
		expect(crlf.status).toBe(201);
		expect(crlf.body.title).toBe("Single line");

		const nfd = "cafe\u0301";
		const accent = await create(nfd, nfd);
		expect(accent.status).toBe(201);
		expect([accent.body.title, accent.body.body]).toEqual([nfd, nfd]);

		expect((await create("a".repeat(121), "ok")).status).toBe(400);
		expect((await create("ok", "b".repeat(8001))).status).toBe(400);
		expect((await create("line1\nline2", "ok")).status).toBe(400);
		const bothBad = await create("", "");
		expect(bothBad.status).toBe(400);
		expect(bothBad.body.message).toContain("title");

		const next = await create("After failures", "ok");
		expect(next.status).toBe(201);
		expect(next.body.id).toBe(4);
	});

	test.each([
		["301-character pull", `https://example.test/${"a".repeat(280)}`],
		["newline in pull", "https://example.test/pull/1\nsecond"],
		["carriage return in pull", "https://example.test/pull/1\rsecond"],
		["control character in pull", "https://example.test/pull/\x071"],
		["unicode line separator in pull", "https://example.test/pull/1\u2028x"],
	])("pull request validation rejects %s while accepting 300 characters", async (_label, badPull) => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1);
		await mustUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "r" });
		await mustUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "c" });

		const bad = await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "note", pull: badPull });
		expect(bad.status).toBe(400);
		expect(bad.body.message).toContain("pull request");

		const exact300 = `https://example.test/${"a".repeat(279)}`;
		expect(exact300).toHaveLength(300);
		expect((await mustUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "note", pull: exact300 })).ticket.pull).toBe(exact300);
	});

	test("controller note preserves assignment, assigning a missing ticket returns 404, and stale seen_holder after release and reclaim is refused", async () => {
		const w = await setupWorld();
		const missing = await assignTicket(w.url, w.ctrl1, 99999, { flight_id: w.f1Id });
		expect(missing.status).toBe(404);
		expect(missing.body.message).toBe("no ticket #99999");

		const t = await mkTicket(w.url, w.ctrl1);
		await mustUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "r" });
		expect((await assignTicket(w.url, w.ctrl1, t.id, { flight_id: w.f1Id })).body.recorded).toBe(true);
		expect((await mustUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "controller guidance" })).ticket.assigned_to).toBe("f1");

		await mustUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "c1" });
		await mustUpdate(w.url, w.pilot1a, t.id, { state: "ready", text: "rel" });
		await mustUpdate(w.url, w.pilot1b, t.id, { state: "claimed", text: "c2" });

		const stale = await assignTicket(w.url, w.ctrl1, t.id, { flight_id: w.f1Id, seen_holder: `${w.t1}/f1@term1` });
		expect(stale.status).toBe(200);
		expect(stale.body.recorded).toBe(false);
		expect(stale.body.ticket).toMatchObject({ holder: `${w.t1}/f2@term2`, assigned_to: null });

		const fresh = await assignTicket(w.url, w.ctrl1, t.id, { flight_id: w.f1Id, seen_holder: `${w.t1}/f2@term2` });
		expect(fresh.body.recorded).toBe(true);
		expect(fresh.body.ticket.assigned_to).toBe("f1");
		expect(fresh.body.ticket.assigned_flight_id).toBe(w.f1Id);
	});

	test("competing done vs release-all, competing closes, concurrent first label use, and concurrent filings serialize cleanly", async () => {
		const w = await setupWorld();

		const tRace = await mkTicket(w.url, w.ctrl1, { title: "Done vs release" });
		await mustUpdate(w.url, w.ctrl1, tRace.id, { state: "ready", text: "r" });
		await mustUpdate(w.url, w.pilot1a, tRace.id, { state: "claimed", text: "c" });
		const [doneRes, relRes] = await Promise.all([
			postUpdate(w.url, w.pilot1a, tRace.id, { state: "done", text: "finished" }),
			releaseAll(w.url, w.ctrl1, { flight_id: w.f1Id, reason: "flight ended" }),
		]);
		expect(relRes.status).toBe(200);
		const finalRace = (await getTicket(w.url, w.ctrl1, tRace.id)).body.ticket;
		if (doneRes.status === 201) {
			expect(relRes.body.tickets).toEqual([]);
			expect(finalRace.state).toBe("done");
		} else {
			expect(doneRes.status).toBe(409);
			expect(relRes.body.tickets.map(t => t.id)).toEqual([tRace.id]);
			expect(finalRace.state).toBe("ready");
		}

		const tClose = await mkTicket(w.url, w.ctrl1, { title: "Competing close" });
		const closeRes = await Promise.all([
			postUpdate(w.url, w.ctrl1, tClose.id, { state: "closed", text: "c1", closed_as: "completed" }),
			postUpdate(w.url, w.humanToken, tClose.id, { state: "closed", text: "c2", closed_as: "dropped" }),
		]);
		expect(closeRes.map(r => r.status).sort((a, b) => a - b)).toEqual([201, 409]);
		expect((await getTicket(w.url, w.ctrl1, tClose.id)).body.updates.filter(u => u.kind === "close")).toHaveLength(1);

		const created = await Promise.all(
			Array.from({ length: 8 }, (_, idx) =>
				api<Ticket>(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl1), {
					place_key: "/work/repo-t1",
					place_label: "Repo T1",
					title: `Concurrent ${idx}`,
					body: "Details",
					labels: idx < 6 ? ["fresh-race"] : [],
				}),
			),
		);
		expect(created.every(r => r.status === 201)).toBe(true);
		const ids = created.map(r => r.body.id).sort((a, b) => a - b);
		expect(new Set(ids).size).toBe(8);
		expect(ids[7]! - ids[0]!).toBe(7);

		const labels = await api<LabelList>(w.url, "/api/v1/labels", "GET", bearer(w.ctrl1));
		expect(labels.body.labels.filter(l => l.name === "fresh-race")).toHaveLength(1);
		expect(labels.body.labels.find(l => l.name === "fresh-race")?.open).toBe(6);
	});
});

describe("grouping, waits, and labels", () => {
	test("parent flattening, closed parent rules, reparenting, closed-only parent lock, and unfiltered under_count", async () => {
		const w = await setupWorld();
		const p1 = await mkTicket(w.url, w.ctrl1, { title: "P1" });
		const c1 = await mkTicket(w.url, w.ctrl1, { title: "C1", parent: p1.id });
		await mustUpdate(w.url, w.ctrl1, c1.id, { state: "closed", text: "drop", closed_as: "dropped" });

		// Closed child under open parent flattens to open parent.
		const c2 = await mkTicket(w.url, w.ctrl1, { title: "C2", parent: c1.id });
		expect(c2.parent).toBe(p1.id);

		// Child of closed parent refused on file.
		const closedParent = await mkTicket(w.url, w.ctrl1, { title: "Closed parent" });
		await mustUpdate(w.url, w.ctrl1, closedParent.id, { state: "closed", text: "drop", closed_as: "dropped" });
		const underClosed = await api<ErrBody>(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl1), {
			place_key: "/work/repo-t1",
			place_label: "Repo T1",
			title: "Bad child",
			body: "Details",
			parent: closedParent.id,
		});
		expect(underClosed.status).toBe(400);
		expect(underClosed.body.message).toBe(`ticket #${closedParent.id} is closed`);

		// Move child between two parents updates both child lists.
		const p2 = await mkTicket(w.url, w.ctrl1, { title: "P2", labels: ["focus"] });
		expect((await patchMeta(w.url, w.ctrl1, c2.id, { parent: p2.id })).status).toBe(200);
		expect((await getTicket(w.url, w.ctrl1, p1.id)).body.children.map(c => c.id)).toEqual([c1.id]);
		expect((await getTicket(w.url, w.ctrl1, p2.id)).body.children.map(c => c.id)).toEqual([c2.id]);

		// Closed child under closed parent accepted.
		const closedChild = await mkTicket(w.url, w.ctrl1, { title: "Closed child" });
		await mustUpdate(w.url, w.ctrl1, closedChild.id, { state: "closed", text: "drop", closed_as: "dropped" });
		const movedClosed = await patchMeta(w.url, w.ctrl1, closedChild.id, { parent: closedParent.id });
		expect(movedClosed.status).toBe(200);
		expect(movedClosed.body.ticket.parent).toBe(closedParent.id);

		// Closed-only children still block reparenting parent as child.
		const blockParent = await patchMeta(w.url, w.ctrl1, p1.id, { parent: p2.id });
		expect(blockParent.status).toBe(400);
		expect(blockParent.body.message).toBe(`ticket #${p1.id} has tickets under it`);

		// under_count counts closed children and children excluded by list filters.
		const c3 = await mkTicket(w.url, w.ctrl1, { title: "C3", parent: p2.id });
		await mustUpdate(w.url, w.ctrl1, c3.id, { state: "closed", text: "done", closed_as: "completed" });
		const filtered = await listTickets(w.url, w.ctrl1, "?open=true&label=focus");
		expect(filtered.body.tickets.map(r => [r.ticket.id, r.under])).toEqual([[p2.id, { all: 2, closed: 1 }]]);
	});

	test("waits_for allows cycles, keeps closed waits in get, and excludes closed waits from list", async () => {
		const w = await setupWorld();
		const a = await mkTicket(w.url, w.ctrl1, { title: "A" });
		const b = await mkTicket(w.url, w.ctrl1, { title: "B" });
		expect((await patchMeta(w.url, w.ctrl1, a.id, { waits_for: [b.id] })).status).toBe(200);
		expect((await patchMeta(w.url, w.ctrl1, b.id, { waits_for: [a.id] })).status).toBe(200);

		await mustUpdate(w.url, w.ctrl1, b.id, { state: "closed", text: "done", closed_as: "completed" });
		expect((await getTicket(w.url, w.ctrl1, a.id)).body.waits_for).toEqual([
			{ id: b.id, state: "closed", title: "B", closed_as: "completed" },
		]);
		expect((await listTickets(w.url, w.ctrl1)).body.tickets.find(r => r.ticket.id === a.id)?.open_waits_for).toEqual([]);
	});

	test("labels accept 24 characters and folded duplicates over 8 raw entries while rejecting 25 characters", async () => {
		const w = await setupWorld();
		const exact24 = "a".repeat(24);
		const ok = await api<Ticket>(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl1), {
			place_key: "/work/repo-t1",
			place_label: "Repo T1",
			title: "Label bounds",
			body: "Details",
			labels: [exact24, exact24.toUpperCase(), "b1", "B1", "c1", "d1", "e1", "f1", "g1", "h1"],
		});
		expect(ok.status).toBe(201);
		expect((await getTicket(w.url, w.ctrl1, ok.body.id)).body.labels.map(l => l.name)).toEqual([
			exact24,
			"b1",
			"c1",
			"d1",
			"e1",
			"f1",
			"g1",
			"h1",
		]);

		const tooLong = await api<ErrBody>(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl1), {
			place_key: "/work/repo-t1",
			place_label: "Repo T1",
			title: "Long label",
			body: "Details",
			labels: ["a".repeat(25)],
		});
		expect(tooLong.status).toBe(400);
	});
});

describe("controller news, state, and session rows", () => {
	test("log and post cursors advance independently, explicit 0 mark and watch-only updates behave cleanly, and invalid watch is rejected without seeding", async () => {
		const w = await setupWorld();
		const t1b = await mkTower(w.url, w.humanToken, "/work/repo-t1b");
		const t1c = await mkTower(w.url, w.humanToken, "/work/repo-t1c");
		const t1d = await mkTower(w.url, w.humanToken, "/work/repo-t1d");
		const ctrl1b = await mintToken(w.url, w.humanToken, { role: "controller", tower_id: t1b, terminal_key: "ctrl1b" });
		const ctrl1c = await mintToken(w.url, w.humanToken, { role: "controller", tower_id: t1c, terminal_key: "ctrl1c" });
		const ctrl1d = await mintToken(w.url, w.humanToken, { role: "controller", tower_id: t1d, terminal_key: "ctrl1d" });
		await mkFlight(w.url, ctrl1c, t1c, "fc", "term-c", "/work/repo-t1c");
		await mkFlight(w.url, ctrl1d, t1d, "fd", "term-d", "/work/repo-t1d");
		const pilot1c = await mintToken(w.url, w.humanToken, { role: "pilot", tower_id: t1c, flight_id: "fc", terminal_key: "term-c" });
		const pilot1d = await mintToken(w.url, w.humanToken, { role: "pilot", tower_id: t1d, flight_id: "fd", terminal_key: "term-d" });

		const t1 = await mkTicket(w.url, w.pilot1a, { title: "U1" });
		const t2 = await mkTicket(w.url, w.pilot1a, { title: "U2" });
		const t3 = await mkTicket(w.url, w.pilot1a, { title: "U3" });
		const u2 = (await getTicket(w.url, w.ctrl1, t2.id)).body.updates[0]!.id;

		// f1 is already created in setupWorld with title "f1" and charter "work".
		for (const text of ["p1", "p2", "p3"]) {
			expect(
				(await api(w.url, `/api/v1/machine/towers/${w.t1}/messages`, "POST", bearer(w.pilot1a), { to: "controller", text })).status,
			).toBe(200);
		}
		const sentIds = (await getInbox(w.url, w.ctrl1, w.t1)).body.messages.map(m => m.id);
		expect(sentIds).toHaveLength(3);

		// Opposed read marks advance each cursor independently and explicit 0 leaves initialized cursor alone.
		expect((await markRead(w.url, w.ctrl1, { cursor: u2, message_cursor: 0 }, w.t1)).status).toBe(200);
		expect((await markRead(w.url, w.ctrl1, { cursor: 0, message_cursor: sentIds[1]! }, w.t1)).status).toBe(200);
		const heard = await getInbox(w.url, w.ctrl1, w.t1);
		expect(heard.body.updates.map(u => u.ticket_id)).toEqual([t3.id]);
		expect(heard.body.messages.map(p => p.text)).toEqual(["p3"]);

		// Changing watch on an initialized tower leaves cursor and unread updates untouched.
		expect((await patchCtrl(w.url, w.ctrl1, { watch_seconds: 90 }, w.t1)).status).toBe(200);
		expect((await getInbox(w.url, w.ctrl1, w.t1)).body.updates.map(u => u.ticket_id)).toEqual([t3.id]);
		expect((await getCtrl(w.url, w.ctrl1, w.t1)).body.watch_seconds).toBe(90);

		// Invalid watch values are rejected without altering state on fresh tower t1b, and inbox read does not mutate log_cursor.
		for (const bad of [-1, 86401, 1.5]) {
			expect((await patchCtrl(w.url, ctrl1b, { watch_seconds: bad }, t1b)).status).toBe(400);
		}
		expect((await getCtrl(w.url, ctrl1b, t1b)).body).toMatchObject({ watch_seconds: 30, log_cursor: 0 });
		const t1bInbox = await getInbox(w.url, ctrl1b, t1b);
		expect(t1bInbox.body.updates).toEqual([]);
		expect((await getCtrl(w.url, ctrl1b, t1b)).body.log_cursor).toBe(0);
		expect(t1bInbox.body.cursor).toBeGreaterThan(0);

		// Explicit 0 mark on a fresh tower keeps prior updates in its place unread.
		const td1 = await mkTicket(w.url, pilot1d, { place_key: "/work/repo-t1d", place_label: "Repo T1D", title: "D1" });
		expect((await markRead(w.url, ctrl1d, { cursor: 0 }, t1d)).status).toBe(200);
		expect((await getInbox(w.url, ctrl1d, t1d)).body.updates.map(u => u.ticket_id)).toEqual([td1.id]);
		// Watch-only followed by markRead preserves watch on t1c.
		const tc1 = await mkTicket(w.url, pilot1c, { place_key: "/work/repo-t1c", place_label: "Repo T1C", title: "C1" });
		const tc2 = await mkTicket(w.url, pilot1c, { place_key: "/work/repo-t1c", place_label: "Repo T1C", title: "C2" });
		const uc1 = (await getTicket(w.url, ctrl1c, tc1.id)).body.updates[0]!.id;
		expect((await patchCtrl(w.url, ctrl1c, { watch_seconds: 60 }, t1c)).status).toBe(200);
		expect((await markRead(w.url, ctrl1c, { cursor: uc1 }, t1c)).status).toBe(200);
		expect((await getCtrl(w.url, ctrl1c, t1c)).body.watch_seconds).toBe(60);
		expect((await getInbox(w.url, ctrl1c, t1c)).body.updates.map(u => u.ticket_id)).toEqual([tc2.id]);
	});

	test("condition marks isolate across towers and survive a server restart", async () => {
		const w = await setupWorld();
		const f1T2 = (await mkFlight(w.url, w.humanToken, w.t2, "f1", "term1", "/work/repo")).id;
		const db = new Database(path.join(w.home, "airport.db"));
		try {
			const fid = (t: string, cs: string) => db.query<{ id: string }, [string, string]>("SELECT id FROM flights WHERE tower_id = ? AND callsign = ?").get(t, cs)!.id;
			const ctrl1Agent = db.query<{ id: string }, [string]>("SELECT id FROM agents WHERE tower_id = ? AND kind = 'controller'").get(w.t1)!.id;
			const ctrl2Agent = db.query<{ id: string }, [string]>("SELECT id FROM agents WHERE tower_id = ? AND kind = 'controller'").get(w.t2)!.id;
			db.run(
				"INSERT INTO controller_condition_acks (agent_id, flight_id, condition) VALUES (?, ?, 'blocked'), (?, ?, 'ended'), (?, ?, 'blocked')",
				[ctrl1Agent, fid(w.t1, "f1"), ctrl1Agent, fid(w.t1, "f2"), ctrl2Agent, f1T2],
			);
		} finally {
			db.close();
		}
		expect(
			(await markRead(w.url, w.ctrl2, { cleared_conditions: [{ flight_id: f1T2, flight_terminal: "f1@term1", condition: "blocked" }] }, w.t2))
				.status,
		).toBe(200);
		expect((await getCtrl(w.url, w.ctrl1, w.t1)).body.conditions).toHaveLength(2);
		expect((await getCtrl(w.url, w.ctrl2, w.t2)).body.conditions).toEqual([]);

		await stopServer(w.proc);
		const restarted = await startAt(w.home);
		expect((await getCtrl(restarted.url, w.ctrl1, w.t1)).body.conditions).toEqual([
			{ flight_id: w.f1Id, flight_terminal: "f1@term1", condition: "blocked" },
			{ flight_id: w.f2Id, flight_terminal: "f2@term2", condition: "ended" },
		]);
		expect((await getCtrl(restarted.url, w.ctrl2, w.t2)).body.conditions).toEqual([]);
	});

	test("inbox updates isolate per tower and session-end release is suppressed when the ticket closes", async () => {
		const w = await setupWorld();
		const t1b = await mkTower(w.url, w.humanToken, "/work/repo-t1b");
		const ctrl1b = await mintToken(w.url, w.humanToken, { role: "controller", tower_id: t1b, terminal_key: "ctrl1b" });

		const t = await mkTicket(w.url, w.pilot1a, { title: "First update" });
		expect((await getInbox(w.url, w.ctrl1, w.t1)).body.updates.map(u => [u.ticket_id, u.kind])).toEqual([[t.id, "filed"]]);
		expect((await getInbox(w.url, ctrl1b, t1b)).body.updates).toEqual([]);

		await mustUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "r" });
		await mustUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "c" });
		const beforeRelease = await getInbox(w.url, w.ctrl1, w.t1);
		expect((await markRead(w.url, w.ctrl1, { cursor: beforeRelease.body.cursor }, w.t1)).status).toBe(200);

		expect(
			(await releaseAll(w.url, w.ctrl1, { flight_id: w.f1Id, reason: "flight session ended" })).status,
		).toBe(200);
		expect((await getInbox(w.url, w.ctrl1, w.t1)).body.updates.map(u => u.kind)).toEqual(["release_session_end"]);

		await mustUpdate(w.url, w.ctrl1, t.id, { state: "closed", text: "drop", closed_as: "dropped" });
		expect((await getInbox(w.url, w.ctrl1, w.t1)).body.updates).toEqual([]);
	});

	test("re-registering a session ends the prior session id and worktree-only PATCH preserves omp_session_id", async () => {
		const w = await setupWorld();
		const first = await regSession(w.url, w.ctrl1, w.t1, `${w.t1}/f1@term1`, "term1");
		expect(first.status).toBe(201);
		expect((await patchSession(w.url, w.ctrl1, w.t1, first.body.id, { omp_session_id: "omp-1" })).status).toBe(200);

		const wtOnly = await patchSession(w.url, w.ctrl1, w.t1, first.body.id, { worktree: "/work/wt-1" });
		expect(wtOnly.status).toBe(200);
		expect(wtOnly.body).toMatchObject({ key: `${w.t1}/f1@term1`, terminal: "term1", worktree: "/work/wt-1", omp_session_id: "omp-1" });

		await setFlightTerminal(w.url, w.humanToken, w.t1, "f1", "term2");
		const second = await regSession(w.url, w.ctrl1, w.t1, `${w.t1}/f1@term2`, "term2", "run-2");
		expect(second.status).toBe(201);
		expect((await patchSession(w.url, w.ctrl1, w.t1, first.body.id, { worktree: "/work/wt-old" })).status).toBe(409);
		const patchedNew = await patchSession(w.url, w.ctrl1, w.t1, second.body.id, { worktree: "/work/wt-2" });
		expect(patchedNew.status).toBe(200);
		expect(patchedNew.body).toMatchObject({ key: `${w.t1}/f1@term2`, terminal: "term2", worktree: "/work/wt-2" });
	});

	test("session PATCH ignores missing key, case mismatches, and wildcards, list isolates by prefix and tower, and DELETE sessions is 405", async () => {
		const w = await setupWorld();
		await mkFlight(w.url, w.humanToken, w.t1, "fix-build", "term1", "/work/repo");
		await mkFlight(w.url, w.humanToken, w.t1, "fixxbuild", "term2", "/work/repo");
		await mkFlight(w.url, w.humanToken, w.t2, "fix-build", "term9", "/work/repo");
		const list = (tower: string, tok: string, prefix?: string) =>
			api<SessionList>(
				w.url,
				`/api/v1/towers/${tower}/sessions${prefix === undefined ? "" : `?prefix=${encodeURIComponent(prefix)}`}`,
				"GET",
				bearer(tok),
			);

		expect((await regSession(w.url, w.ctrl1, w.t1, `${w.t1}/f1@term1`, "term1")).status).toBe(201);
		expect((await regSession(w.url, w.ctrl1, w.t1, `${w.t1}/fix-build@term1`, "term1")).status).toBe(201);
		expect((await regSession(w.url, w.ctrl1, w.t1, `${w.t1}/fixxbuild@term2`, "term2")).status).toBe(201);
		expect((await regSession(w.url, w.ctrl2, w.t2, `${w.t2}/fix-build@term9`, "term9")).status).toBe(201);

		for (const [key, body] of [
			[`${w.t1}/missing@term1`, { worktree: "/work/bad" }],
			[`${w.t1.toUpperCase()}/F1@TERM1`, { worktree: "/work/bad" }],
			[`${w.t1}/%`, { worktree: "/work/bad" }],
			[`${w.t1}/_`, { worktree: "/work/bad" }],
		] as const) {
			expect((await patchSession(w.url, w.ctrl1, w.t1, key, { ...body })).status).toBe(404);
		}
		expect((await list(w.t1, w.ctrl1, `${w.t1}/f1@term1`)).body.sessions).toMatchObject([
			{ key: `${w.t1}/f1@term1`, terminal: "term1", worktree: null, omp_session_id: null },
		]);

		expect((await list(w.t1, w.ctrl1, "")).body.sessions).toHaveLength(3);
		expect((await list(w.t1, w.ctrl1, `${w.t1}/fix-build`)).body.sessions.map(s => s.key)).toEqual([`${w.t1}/fix-build@term1`]);
		expect((await list(w.t1, w.ctrl1, `${w.t1}/fix_build`)).body.sessions).toEqual([]);
		expect((await list(w.t1, w.ctrl1, "none/")).body.sessions).toEqual([]);
		expect((await api<ErrBody>(w.url, `/api/v1/towers/${w.t1}/sessions?prefix=`, "DELETE", bearer(w.ctrl1))).status).toBe(405);
		expect((await api(w.url, `/api/v1/towers/${w.t1}/sessions?prefix=${encodeURIComponent(`${w.t1}/fix-build`)}`, "DELETE", bearer(w.ctrl1))).status).toBe(405);
		expect((await list(w.t2, w.ctrl2)).body.sessions.map(s => s.key)).toEqual([`${w.t2}/fix-build@term9`]);
	});
});
