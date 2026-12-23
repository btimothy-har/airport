import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import {
	api,
	bearer,
	createTicketHarness,
	mintToken,
	mkFlight,
	mkTicket,
	mkTower,
	postUpdate,
} from "./tickets-fixture.ts";

type ErrBody = components["schemas"]["ErrorResponse"];
type TicketView = components["schemas"]["TicketView"];
type ControllerInboxResponse = components["schemas"]["ControllerInboxResponse"];
type ControllerState = components["schemas"]["ControllerState"];
type ScrubContextResponse = components["schemas"]["ScrubContextResponse"];

const { startServer, setupWorld, cleanup } = createTicketHarness("airport-tickets-news-");
afterEach(cleanup);

async function putFlight(url: string, tok: string, towerId: string, flightId: string, repoKey: string): Promise<string> {
	const r = await api<{ id: string }>(url, `/api/v1/towers/${towerId}/flights/${flightId}`, "PUT", bearer(tok), {
		callsign: flightId,
		title: `Work ${flightId}`,
		charter: `Charter ${flightId}`,
		repo: { key: repoKey, label: repoKey, main: repoKey, folder: null },
		effort: "med",
		terminal: `term-${flightId}`,
		launched: 1700000000000,
		copy: { kind: "full", path: `/tmp/wt/${flightId}`, branch: `wt/${flightId}`, base: "refs/remotes/origin/main" },
	});
	expect(r.status).toBe(200);
	return r.body.id;
}

async function flightId(url: string, tok: string, towerId: string, callsign: string): Promise<string> {
	const r = await api<{ flights: Array<{ id: string; callsign: string; status: string }> }>(
		url,
		`/api/v1/towers/${towerId}/flights`,
		"GET",
		bearer(tok),
	);
	expect(r.status).toBe(200);
	return r.body.flights.find(f => f.callsign === callsign && f.status === "open")!.id;
}
async function setupNewsHistory() {
	const w = await setupWorld();
	const t1b = await mkTower(w.url, w.humanToken, "/work/repo-t1b");
	const ctrl1b = await mintToken(w.url, w.humanToken, { role: "controller", tower_id: t1b, terminal_key: "ctrl-t1b" });
	await mkFlight(w.url, ctrl1b, t1b, "fb", "termb", "/work/repo-t1b");
	const falconId = await putFlight(w.url, w.ctrl1, w.t1, "falcon-1", "/work/repo-t2");
	const db = new Database(path.join(w.home, "airport.db"));
	try {
		const ag = (sql: string, ...p: string[]) => db.query<{ id: string }, string[]>(sql).get(...p)!.id;
		const agC1 = ag("SELECT id FROM agents WHERE tower_id = ?1 AND kind = 'controller'", w.t1);
		const agP1 = ag("SELECT a.id FROM agents a JOIN flights f ON f.id = a.flight_id WHERE a.tower_id = ?1 AND f.callsign = 'f1'", w.t1);
		const agP2 = ag("SELECT a.id FROM agents a JOIN flights f ON f.id = a.flight_id WHERE a.tower_id = ?1 AND f.callsign = 'f9'", w.t2);
		const agPb = ag("SELECT a.id FROM agents a JOIN flights f ON f.id = a.flight_id WHERE a.tower_id = ?1 AND f.callsign = 'fb'", t1b);
		db.exec(`
			INSERT INTO tickets (id, place_key, place_label, title, body, state, filed_by_kind, filed_by_agent_id, created_at, updated_at) VALUES
				(1, '/work/repo-t1', '/work/repo-t1', 'Pilot filing', 'Details', 'claimed', 'agent', '${agPb}', 0, 0),
				(2, '/work/repo-t1', '/work/repo-t1', 'Other pilot reports', 'Details', 'ready', 'human', NULL, 0, 0),
				(3, '/work/repo-t1', '/work/repo-t1', 'Same-state done', 'Details', 'done', 'human', NULL, 0, 0),
				(4, '/work/repo-t1', '/work/repo-t1', 'Ordinary promotion', 'Details', 'ready', 'human', NULL, 0, 0),
				(5, '/work/repo-t2', '/work/repo-t2', 'Done away', 'Details', 'done', 'agent', '${agC1}', 0, 0),
				(7, '/work/repo-t1', '/work/repo-t1', 'Human filing', 'Details', 'new', 'human', NULL, 0, 0),
				(8, '/work/repo-t1', '/work/repo-t1', 'Closed after done', 'Details', 'closed', 'human', NULL, 0, 0);
			INSERT INTO ticket_updates (id, ticket_id, state, kind, author_kind, author_agent_id, text, at) VALUES
				(1, 2, 'new', 'filed', 'human', NULL, '', 0), (2, 2, 'claimed', 'claim', 'agent', '${agPb}', '', 0),
				(3, 3, 'new', 'filed', 'human', NULL, '', 0), (4, 4, 'new', 'filed', 'human', NULL, '', 0),
				(5, 5, 'new', 'filed', 'agent', '${agC1}', '', 0), (7, 8, 'new', 'filed', 'human', NULL, '', 0),
				(8, 5, 'claimed', 'claim', 'agent', '${agP1}', '', 0), (9, 8, 'claimed', 'claim', 'agent', '${agP1}', '', 0),
				(10, 3, 'done', 'done', 'agent', '${agP1}', '', 0), (11, 1, 'new', 'filed', 'agent', '${agPb}', '', 0),
				(12, 2, 'blocked', 'block', 'agent', '${agP2}', '', 0), (13, 2, 'done', 'done', 'agent', '${agPb}', '', 0),
				(14, 2, 'ready', 'release', 'agent', '${agPb}', '', 0), (15, 3, NULL, 'note', 'agent', '${agP1}', '', 0),
				(17, 5, 'done', 'done', 'agent', '${agP1}', '', 0), (20, 4, 'ready', 'promote', 'agent', '${agC1}', 'Ordinary ready', 0),
				(21, 7, 'new', 'filed', 'human', NULL, '', 0), (22, 8, 'done', 'done', 'agent', '${agP1}', '', 0),
				(23, 1, 'claimed', 'claim', 'agent', '${agPb}', '', 0);
		`);
	} finally {
		db.close();
	}
	expect((await markRead(w.url, w.ctrl1, { cursor: 10 }, w.t1)).status).toBe(200);
	return { ...w, falconId };
}

const getInbox = (url: string, tok: string, tower: string) =>
	api<ControllerInboxResponse>(url, `/api/v1/towers/${tower}/inbox`, "GET", bearer(tok));
const markRead = (url: string, tok: string, body: Record<string, unknown>, tower: string) =>
	api<ErrBody>(url, `/api/v1/towers/${tower}/inbox/read`, "POST", bearer(tok), body);
const patchCtrl = (url: string, tok: string, body: Record<string, unknown>, tower: string) =>
	api<ControllerState>(url, `/api/v1/towers/${tower}/controller`, "PATCH", bearer(tok), body);
const getScrub = (url: string, tok: string, tower: string) =>
	api<ScrubContextResponse & ErrBody>(url, `/api/v1/towers/${tower}/scrub-context`, "GET", bearer(tok));
const firstUpdateId = async (url: string, tok: string, ticketId: number) =>
	(await api<TicketView>(url, `/api/v1/tickets/${ticketId}`, "GET", bearer(tok))).body.updates[0]!.id;

describe("controller inbox and scrub context HTTP behaviour", () => {
	test("controllers of prefix-sharing towers hear only updates in their own place", async () => {
		const { url, humanToken } = await startServer();
		const holders: { tower: string; controller: string; pilot: string; ticketId: number }[] = [];
		for (const place of ["/work/demo-a", "/work/demo-ab"] as const) {
			const tower = await mkTower(url, humanToken, place);
			const controller = await mintToken(url, humanToken, { role: "controller", tower_id: tower, terminal_key: "c" });
			await mkFlight(url, controller, tower, "f1", "p", place);
			const pilot = await mintToken(url, humanToken, { role: "pilot", tower_id: tower, flight_id: "f1", terminal_key: "p" });
			const ticket = await mkTicket(url, controller, { place_key: place, place_label: place });
			expect((await postUpdate(url, controller, ticket.id, { state: "ready", text: "Ready" })).status).toBe(201);
			expect((await postUpdate(url, pilot, ticket.id, { state: "claimed", text: "Claimed" })).status).toBe(201);
			holders.push({ tower, controller, pilot, ticketId: ticket.id });
		}
		for (const { tower, controller } of holders) {
			expect((await getInbox(url, controller, tower)).body.updates).toEqual([]);
		}
		const reports: { tower: string; controller: string; updateId: number }[] = [];
		for (const { tower, controller, pilot, ticketId } of holders) {
			const done = await postUpdate(url, pilot, ticketId, { state: "done", text: "Finished" });
			expect(done.status).toBe(201);
			reports.push({ tower, controller, updateId: done.body.update.id });
		}
		for (const { tower, controller, updateId } of reports) {
			const news = await getInbox(url, controller, tower);
			expect(news.status).toBe(200);
			expect(news.body.updates.map(update => update.id)).toEqual([updateId]);
		}
	});

	test("inbox returns only eligible home updates", async () => {
		const w = await setupNewsHistory();
		const news = await getInbox(w.url, w.ctrl1, w.t1);
		expect(news.status).toBe(200);
		expect(news.body.updates.map(u => u.id)).toEqual([11]);
		expect(news.body.cursor).toBe(23);
		expect(news.body.conditions).toEqual([{ flight_id: w.falconId, flight_terminal: "falcon-1@term-falcon-1", condition: "unregistered" }]);
	});

	test("a flight repository and controller filing history do not bring in away pilot filings", async () => {
		const w = await setupNewsHistory();
		expect((await markRead(w.url, w.ctrl1, { cursor: 23 }, w.t1)).status).toBe(200);
		await mkTicket(w.url, w.pilot2, { place_key: "/work/repo-t2", place_label: "Repo T2", title: "Away filing" });
		const news = await getInbox(w.url, w.ctrl1, w.t1);
		expect(news.status).toBe(200);
		expect(news.body.updates).toEqual([]);
		expect(news.body.cursor).toBe(24);
	});

	test("notes and promotion stay out of news while a human's release-all reaches the holding tower", async () => {
		const w = await setupWorld();
		const ticket = await mkTicket(w.url, w.ctrl1);
		expect((await getInbox(w.url, w.ctrl1, w.t1)).body.cursor).toBe(1);
		expect((await postUpdate(w.url, w.ctrl1, ticket.id, { state: "new", text: "note" })).status).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, ticket.id, { state: "ready", text: "promote" })).status).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, ticket.id, { state: "ready", text: "ready note" })).status).toBe(201);
		expect((await postUpdate(w.url, w.humanToken, ticket.id, { state: "ready", text: "human note" })).status).toBe(201);
		const news = await getInbox(w.url, w.ctrl1, w.t1);
		expect(news.status).toBe(200);
		expect(news.body.updates).toEqual([]);
		expect(news.body.cursor).toBe(5);

		expect((await postUpdate(w.url, w.pilot1a, ticket.id, { state: "claimed", text: "" })).status).toBe(201);
		const f1Id = await flightId(w.url, w.ctrl1, w.t1, "f1");
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.humanToken), {
					flight_id: f1Id,
					reason: "flight session ended",
				})
			).status,
		).toBe(200);
		const afterHumanRelease = await getInbox(w.url, w.ctrl1, w.t1);
		expect(afterHumanRelease.status).toBe(200);
		expect(afterHumanRelease.body.updates.map(u => [u.author, u.kind])).toEqual([
			["human", "release_session_end"],
		]);
	});

	test("inbox does not implicitly acknowledge, read marks advance monotonically, and future cursor clamps to newest update", async () => {
		const w = await setupWorld();
		expect((await getInbox(w.url, w.ctrl1, w.t1)).body.cursor).toBe(0);

		const t1 = await mkTicket(w.url, w.pilot1a, { title: "First filing" });
		const u1 = await firstUpdateId(w.url, w.ctrl1, t1.id);

		// Repeated GET before read mark returns the same updates and cursor.
		const pull1 = await getInbox(w.url, w.ctrl1, w.t1);
		const pull2 = await getInbox(w.url, w.ctrl1, w.t1);
		expect(pull1.body.updates.map(u => u.id)).toEqual([u1]);
		expect(pull2.body).toEqual(pull1.body);

		// Interleaved update arrives after pull1 snapshot and before acknowledging u1.
		const t2 = await mkTicket(w.url, w.pilot1a, { title: "Interleaved filing" });
		const u2 = await firstUpdateId(w.url, w.ctrl1, t2.id);

		expect((await markRead(w.url, w.ctrl1, { cursor: u1 }, w.t1)).status).toBe(200);
		const afterAck1 = await getInbox(w.url, w.ctrl1, w.t1);
		expect(afterAck1.body.updates.map(u => u.id)).toEqual([u2]);
		expect(afterAck1.body.cursor).toBe(u2);

		// Acknowledge u2; lower cursor must not move back or replay u2.
		expect((await markRead(w.url, w.ctrl1, { cursor: u2 }, w.t1)).status).toBe(200);
		expect((await markRead(w.url, w.ctrl1, { cursor: u1 }, w.t1)).status).toBe(200);
		expect((await getInbox(w.url, w.ctrl1, w.t1)).body).toEqual({
			counts: { total: 0, updates: 0, messages: 0, conditions: 0 },
			updates: [],
			cursor: u2,
			messages: [],
			message_cursor: 0,
			conditions: [],
		});

		// Future cursor clamps to newest existing update id on inbox/read.
		expect((await markRead(w.url, w.ctrl1, { cursor: u2 + 50 }, w.t1)).status).toBe(200);
		expect((await getInbox(w.url, w.ctrl1, w.t1)).body).toEqual({
			counts: { total: 0, updates: 0, messages: 0, conditions: 0 },
			updates: [],
			cursor: u2,
			messages: [],
			message_cursor: 0,
			conditions: [],
		});
	});

	test.each([
		["open home tickets", ["Fix clock", "Check cache"]],
		["no open home tickets", []],
	] as const)("scrub lists only open home titles in ticket-ID order with %s", async (_label, expected) => {
		const w = await setupWorld();
		await putFlight(w.url, w.ctrl1, w.t1, "falcon-1", "/work/repo-flight");
		await mkTicket(w.url, w.humanToken, { place_key: "/work/repo-flight", place_label: "Flight", title: "Flight repository ticket" });
		await mkTicket(w.url, w.ctrl1, { place_key: "/work/repo-t2", place_label: "Repo T2", title: "Historical controller filing" });
		const closed = await mkTicket(w.url, w.ctrl1, { title: "Closed in home place" });
		expect((await postUpdate(w.url, w.ctrl1, closed.id, { state: "closed", text: "done", closed_as: "dropped" })).status).toBe(201);
		for (const title of expected) await mkTicket(w.url, w.ctrl1, { title });

		const scrub = await getScrub(w.url, w.ctrl1, w.t1);
		expect(scrub.status).toBe(200);
		expect(scrub.body.ticket_titles).toEqual([...expected]);
	});

	test("controller inbox, inbox read, and controller patch endpoints return 404 for a missing tower", async () => {
		const s = await startServer();
		expect((await getInbox(s.url, s.humanToken, "missing")).status).toBe(404);
		expect((await markRead(s.url, s.humanToken, { cursor: 1 }, "missing")).status).toBe(404);
		expect((await patchCtrl(s.url, s.humanToken, { watch_seconds: 30 }, "missing")).status).toBe(404);
	});

	test("pilot same-state note on a blocked ticket produces no news while blocking itself does", async () => {
		const w = await setupWorld();
		expect((await getInbox(w.url, w.ctrl1, w.t1)).status).toBe(200);
		const t = await mkTicket(w.url, w.ctrl1, { title: "Blocked note test" });
		expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "ready" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "start" })).status).toBe(201);
		const blocked = await postUpdate(w.url, w.pilot1a, t.id, { state: "blocked", text: "waiting on API" });
		expect(blocked.status).toBe(201);
		const note = await postUpdate(w.url, w.pilot1a, t.id, { state: "blocked", text: "still waiting" });
		expect(note.status).toBe(201);

		const news = await getInbox(w.url, w.ctrl1, w.t1);
		expect(news.status).toBe(200);
		expect(news.body.updates.map(u => u.id)).toEqual([blocked.body.update.id]);
	});

	test("release-all for a tower's pilot surfaces as news via controller or human token, while deliberate returns and other towers stay silent", async () => {
		const w = await setupWorld();
		const t1b = await mkTower(w.url, w.humanToken, "/work/repo-t1b");
		const ctrl1b = await mintToken(w.url, w.humanToken, { role: "controller", tower_id: t1b, terminal_key: "ctrl-1b" });
		const f1Id = await flightId(w.url, w.ctrl1, w.t1, "f1");
		const fb = await mkFlight(w.url, ctrl1b, t1b, "fb", "term-1b", "/work/repo-t1b");
		const pilot1bOther = await mintToken(w.url, w.humanToken, { role: "pilot", tower_id: t1b, flight_id: fb.id, terminal_key: "term-1b" });
		expect((await getInbox(w.url, w.ctrl1, w.t1)).status).toBe(200);
		expect((await getInbox(w.url, ctrl1b, t1b)).status).toBe(200);

		// 1. Controller promote (new -> ready) stays silent.
		const tCtrlRel = await mkTicket(w.url, w.ctrl1, { title: "Controller release-all" });
		const tHumanRel = await mkTicket(w.url, w.ctrl1, { title: "Human release-all" });
		const tSelf = await mkTicket(w.url, w.ctrl1, { title: "Controller self-claim and done return" });
		const tOtherTower = await mkTicket(w.url, ctrl1b, { place_key: "/work/repo-t1b", place_label: "Repo T1B", title: "Other tower pilot" });
		for (const t of [tCtrlRel, tHumanRel, tSelf, tOtherTower]) {
			expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "promote" })).status).toBe(201);
		}

		// 2. Pilot of t1 claims tCtrlRel (with a controller note on claimed), then controller calls release-all -> news for t1.
		expect((await postUpdate(w.url, w.pilot1a, tCtrlRel.id, { state: "claimed", text: "claim" })).status).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, tCtrlRel.id, { state: "claimed", text: "controller note" })).status).toBe(201);
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
					flight_id: f1Id,
					reason: "the flight was closed",
				})
			).status,
		).toBe(200);
		const ctrlRelId = (await api<TicketView>(w.url, `/api/v1/tickets/${tCtrlRel.id}`, "GET", bearer(w.ctrl1))).body.updates.at(-1)!.id;

		// 3. Pilot of t1 claims tHumanRel, human posts a claimed note, pilot blocks it, then human calls release-all -> news for t1 (and not t1b).
		expect((await postUpdate(w.url, w.pilot1a, tHumanRel.id, { state: "claimed", text: "claim" })).status).toBe(201);
		expect((await postUpdate(w.url, w.humanToken, tHumanRel.id, { state: "claimed", text: "human note" })).status).toBe(201);
		const blockHumanRel = await postUpdate(w.url, w.pilot1a, tHumanRel.id, { state: "blocked", text: "blocked" });
		expect(blockHumanRel.status).toBe(201);
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.humanToken), {
					flight_id: f1Id,
					reason: "the flight's session ended",
				})
			).status,
		).toBe(200);
		const humanRelId = (await api<TicketView>(w.url, `/api/v1/tickets/${tHumanRel.id}`, "GET", bearer(w.ctrl1))).body.updates.at(-1)!.id;

		// 4. Pilot claims & marks tSelf done, controller returns done -> ready, then controller self-claims & releases (claimed -> ready) -> both controller returns stay silent (only pilot's done surfaces).
		expect((await postUpdate(w.url, w.pilot1a, tSelf.id, { state: "claimed", text: "pilot claim" })).status).toBe(201);
		const pilotDone = await postUpdate(w.url, w.pilot1a, tSelf.id, { state: "done", text: "pilot done" });
		expect(pilotDone.status).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, tSelf.id, { state: "ready", text: "deliberate return" })).status).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, tSelf.id, { state: "claimed", text: "self claim" })).status).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, tSelf.id, { state: "ready", text: "self release" })).status).toBe(201);

		// 5. Pilot of t1b claims tOtherTower in repo-t1b, then human calls release-all -> news for t1b, silent for t1.
		expect((await postUpdate(w.url, pilot1bOther, tOtherTower.id, { state: "claimed", text: "claim other" })).status).toBe(201);
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.humanToken), {
					flight_id: fb.id,
					reason: "the flight's session ended",
				})
			).status,
		).toBe(200);
		const otherRelId = (await api<TicketView>(w.url, `/api/v1/tickets/${tOtherTower.id}`, "GET", bearer(ctrl1b))).body.updates.at(-1)!.id;
		// 6. Controller self-claims tSelf, assigns to f1 (pilot takes over claimed -> claimed), then release-all -> news for t1.
		expect((await postUpdate(w.url, w.ctrl1, tSelf.id, { state: "claimed", text: "self claim 3" })).status).toBe(201);
		expect(
			(
				await api(w.url, `/api/v1/tickets/${tSelf.id}/assignment`, "PUT", bearer(w.ctrl1), {
					flight_id: f1Id,
					seen_holder: `controller:${w.t1}`,
				})
			).status,
		).toBe(200);
		expect((await postUpdate(w.url, w.pilot1a, tSelf.id, { state: "claimed", text: "takeover" })).status).toBe(201);
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
					flight_id: f1Id,
					reason: "the flight was closed",
				})
			).status,
		).toBe(200);
		const takeoverRelId = (await api<TicketView>(w.url, `/api/v1/tickets/${tSelf.id}`, "GET", bearer(w.ctrl1))).body.updates.at(-1)!.id;

		const newsT1 = await getInbox(w.url, w.ctrl1, w.t1);
		expect(newsT1.status).toBe(200);
		expect(newsT1.body.updates.map(u => u.id)).toEqual([
			ctrlRelId,
			blockHumanRel.body.update.id,
			humanRelId,
			pilotDone.body.update.id,
			takeoverRelId,
		]);
		const newsT1b = await getInbox(w.url, ctrl1b, t1b);
		expect(newsT1b.status).toBe(200);
		expect(newsT1b.body.updates.map(u => u.id)).toEqual([otherRelId]);
	});
});
