import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { WORKSPACE_GONE } from "../../core/store/tickets/names.ts";
import {
	api,
	bearer,
	createTicketHarness,
	mintToken,
	mkTicket,
	mkTower,
	postUpdate,
} from "./tickets-fixture.ts";

type ErrBody = components["schemas"]["ErrorResponse"];
type TicketView = components["schemas"]["TicketView"];
type ControllerNewsResponse = components["schemas"]["ControllerNewsResponse"];
type ControllerState = components["schemas"]["ControllerState"];
type ScrubContextResponse = components["schemas"]["ScrubContextResponse"];

const { startServer, setupWorld, cleanup } = createTicketHarness("airport-tickets-news-");
afterEach(cleanup);

async function putFlight(url: string, tok: string, towerId: string, flightId: string, repoKey: string) {
	const r = await api(url, `/api/v1/towers/${towerId}/flights/${flightId}`, "PUT", bearer(tok), {
		id: flightId,
		title: `Work ${flightId}`,
		charter: `Charter ${flightId}`,
		repo: { key: repoKey, label: repoKey, main: repoKey, folder: null },
		effort: "med",
		terminal: `term-${flightId}`,
		launched: 1700000000000,
		copy: { path: `/tmp/wt/${flightId}`, branch: `wt/${flightId}`, base: "refs/remotes/origin/main", custom: null },
	});
	expect(r.status).toBe(200);
}

async function setupNewsHistory() {
	const w = await setupWorld();
	await mkTower(w.url, w.humanToken, "t1b", "/work/repo-t1b");
	await putFlight(w.url, w.ctrl1, "t1", "falcon-1", "/work/repo-t2");
	// Legacy history includes away tickets written by this tower and an update on a since-closed ticket.
	const db = new Database(path.join(w.home, "airport.db"));
	try {
		db.exec(`
			WITH history(id, place_key, title, state, filed_by) AS (VALUES
				(1, '/work/repo-t1', 'Pilot filing', 'claimed', 't1b/fb@termb'),
				(2, '/work/repo-t1', 'Other pilot reports', 'ready', 'human'),
				(3, '/work/repo-t1', 'Same-state done', 'done', 'human'),
				(4, '/work/repo-t1', 'Workspace gone at home', 'ready', 'human'),
				(5, '/work/repo-t2', 'Done away', 'done', 'controller:t1'),
				(6, '/work/repo-t2', 'Workspace gone away', 'ready', 'controller:t1'),
				(7, '/work/repo-t1', 'Human filing', 'new', 'human'),
				(8, '/work/repo-t1', 'Closed after done', 'closed', 'human')
			)
			INSERT INTO tickets (id, place_key, place_label, title, body, state, filed_by, created_at, updated_at)
			SELECT id, place_key, place_key, title, 'Details', state, filed_by, 0, 0 FROM history;

			INSERT INTO ticket_updates (id, ticket_id, state, kind, author, text, at) VALUES
				(1, 2, 'new', 'filed', 'human', '', 0),
				(2, 2, 'claimed', 'claim', 't1b/fb@termb', '', 0),
				(3, 3, 'new', 'filed', 'human', '', 0),
				(4, 4, 'new', 'filed', 'human', '', 0),
				(5, 5, 'new', 'filed', 'controller:t1', '', 0),
				(6, 6, 'new', 'filed', 'controller:t1', '', 0),
				(7, 8, 'new', 'filed', 'human', '', 0),
				(8, 5, 'claimed', 'claim', 't1/f1@term1', '', 0),
				(9, 8, 'claimed', 'claim', 't1/f1@term1', '', 0),
				(10, 3, 'done', 'done', 't1/f1@term1', '', 0);
		`);
		db.query(`
			INSERT INTO ticket_updates (id, ticket_id, state, kind, author, text, at) VALUES
				(11, 1, 'new', 'filed', 't1b/fb@termb', '', 0),
				(12, 2, 'blocked', 'block', 't2/f9@term9', '', 0),
				(13, 2, 'done', 'done', 't1b/fb@termb', '', 0),
				(14, 2, 'ready', 'release', 't1b/fb@termb', '', 0),
				(15, 3, 'done', 'note', 't1/f1@term1', '', 0),
				(16, 4, 'ready', 'release_workspace_gone', 'controller:t1', ?1, 0),
				(17, 5, 'done', 'done', 't1/f1@term1', '', 0),
				(18, 6, 'ready', 'release_workspace_gone', 'controller:t1', ?1, 0),
				(19, 4, 'ready', 'release_workspace_gone', 'controller:t1b', ?1, 0),
				(20, 4, 'ready', 'promote', 'controller:t1', 'Ordinary ready', 0),
				(21, 7, 'new', 'filed', 'human', '', 0),
				(22, 8, 'done', 'done', 't1/f1@term1', '', 0),
				(23, 1, 'claimed', 'claim', 't1b/fb@termb', '', 0)
		`).run(`${WORKSPACE_GONE}: flight f0 was closed`);
	} finally {
		db.close();
	}
	expect((await markRead(w.url, w.ctrl1, { cursor: 10 })).status).toBe(204);
	return w;
}

const getNews = (url: string, tok: string, tower = "t1", place?: string) =>
	api<ControllerNewsResponse>(
		url,
		`/api/v1/towers/${tower}/controller/news${place === undefined ? "" : `?place=${encodeURIComponent(place)}`}`,
		"GET",
		bearer(tok),
	);
const markRead = (url: string, tok: string, body: Record<string, unknown>, tower = "t1") =>
	api<ErrBody>(url, `/api/v1/towers/${tower}/controller/read`, "POST", bearer(tok), body);
const patchCtrl = (url: string, tok: string, body: Record<string, unknown>, tower = "t1") =>
	api<ControllerState>(url, `/api/v1/towers/${tower}/controller`, "PATCH", bearer(tok), body);
const getScrub = (url: string, tok: string, tower = "t1") =>
	api<ScrubContextResponse & ErrBody>(url, `/api/v1/towers/${tower}/scrub-context`, "GET", bearer(tok));
const firstUpdateId = async (url: string, tok: string, ticketId: number) =>
	(await api<TicketView>(url, `/api/v1/tickets/${ticketId}`, "GET", bearer(tok))).body.updates[0]!.id;

describe("controller news and scrub context HTTP behaviour", () => {
	test("controllers of prefix-sharing towers hear only updates in their own place", async () => {
		const { url, humanToken } = await startServer();
		const holders: { tower: string; controller: string; pilot: string; ticketId: number }[] = [];
		for (const [tower, place] of [["a", "/work/demo-a"], ["ab", "/work/demo-ab"]] as const) {
			await mkTower(url, humanToken, tower, place);
			const controller = await mintToken(url, humanToken, { role: "controller", tower_id: tower, terminal_key: "c" });
			const pilot = await mintToken(url, humanToken, { role: "pilot", tower_id: tower, flight_id: "f1", terminal_key: "p" });
			const ticket = await mkTicket(url, controller, { place_key: place, place_label: place });
			expect((await postUpdate(url, controller, ticket.id, { state: "ready", text: "Ready" })).status).toBe(201);
			expect((await postUpdate(url, pilot, ticket.id, { state: "claimed", text: "Claimed" })).status).toBe(201);
			holders.push({ tower, controller, pilot, ticketId: ticket.id });
		}
		for (const { tower, controller } of holders) {
			expect((await getNews(url, controller, tower)).body.updates).toEqual([]);
		}
		const reports: { tower: string; controller: string; updateId: number }[] = [];
		for (const { tower, controller, pilot, ticketId } of holders) {
			const done = await postUpdate(url, pilot, ticketId, { state: "done", text: "Finished" });
			expect(done.status).toBe(201);
			reports.push({ tower, controller, updateId: done.body.update.id });
		}
		for (const { tower, controller, updateId } of reports) {
			const news = await getNews(url, controller, tower);
			expect(news.status).toBe(200);
			expect(news.body.updates.map(update => update.id)).toEqual([updateId]);
		}
	});

	const homeUpdates = [11, 16];
	test.each([
		["omitted", undefined, homeUpdates],
		["home", "/work/repo-t1", homeUpdates],
		["empty", "", homeUpdates],
		["whitespace", " ", homeUpdates],
		["away", "/work/repo-t2", []],
	] as const)("news returns only eligible home updates with place filter %s", async (_label, place, expected) => {
		const w = await setupNewsHistory();
		const news = await getNews(w.url, w.ctrl1, "t1", place);
		expect(news.status).toBe(200);
		expect(news.body.updates.map(u => u.id)).toEqual([...expected]);
		expect(news.body.cursor).toBe(23);
		expect(news.body.conditions).toEqual([]);
	});

	test("a flight repository and controller filing history do not bring in away pilot filings", async () => {
		const w = await setupNewsHistory();
		expect((await markRead(w.url, w.ctrl1, { cursor: 23 })).status).toBe(204);
		await mkTicket(w.url, w.pilot2, { place_key: "/work/repo-t2", place_label: "Repo T2", title: "Away filing" });
		const news = await getNews(w.url, w.ctrl1);
		expect(news.status).toBe(200);
		expect(news.body.updates).toEqual([]);
		expect(news.body.cursor).toBe(24);
	});

	test("gone-workspace text alone does not qualify a promote, note, or human ready update, while release-all does", async () => {
		const w = await setupWorld();
		const ticket = await mkTicket(w.url, w.ctrl1);
		expect((await getNews(w.url, w.ctrl1)).body.cursor).toBe(1);
		expect((await postUpdate(w.url, w.ctrl1, ticket.id, { state: "new", text: `${WORKSPACE_GONE}: note` })).status).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, ticket.id, { state: "ready", text: `${WORKSPACE_GONE}: promote` })).status).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, ticket.id, { state: "ready", text: `${WORKSPACE_GONE}: ready note` })).status).toBe(201);
		expect((await postUpdate(w.url, w.humanToken, ticket.id, { state: "ready", text: `${WORKSPACE_GONE}: human` })).status).toBe(201);
		const news = await getNews(w.url, w.ctrl1);
		expect(news.status).toBe(200);
		expect(news.body.updates).toEqual([]);
		expect(news.body.cursor).toBe(5);

		// Human release-all with WORKSPACE_GONE text gets release_session_end and still surfaces to the holding tower's controller.
		expect((await postUpdate(w.url, w.pilot1a, ticket.id, { state: "claimed", text: "" })).status).toBe(201);
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.humanToken), {
					holder: "t1/f1@term1",
					reason: `${WORKSPACE_GONE}: manual`,
				})
			).status,
		).toBe(200);
		const afterHumanRelease = await getNews(w.url, w.ctrl1);
		expect(afterHumanRelease.status).toBe(200);
		expect(afterHumanRelease.body.updates.map(u => [u.author, u.kind])).toEqual([
			["human", "release_session_end"],
		]);
	});

	test("seeding sets first pull and explicit start_news to newest update id while repeated start leaves initialized cursor alone", async () => {
		const w = await setupWorld();
		await mkTower(w.url, w.humanToken, "t3", "/work/repo-t3");
		const ctrl3 = await mintToken(w.url, w.humanToken, { role: "controller", tower_id: "t3", terminal_key: "ctrl3" });
		const pilot3 = await mintToken(w.url, w.humanToken, { role: "pilot", tower_id: "t3", flight_id: "f3", terminal_key: "term3" });

		expect((await getNews(w.url, w.ctrl1)).body).toEqual({
			updates: [],
			cursor: 0,
			posts: [],
			post_cursor: 0,
			conditions: [],
		});

		// Create eligible historical news for both t2 (repo-t2) and t3 (repo-t3) before either initializes.
		await mkTicket(w.url, w.pilot2, { place_key: "/work/repo-t2", place_label: "Repo T2", title: "History t2" });
		const histT3 = await mkTicket(w.url, pilot3, { place_key: "/work/repo-t3", place_label: "Repo T3", title: "History t3" });
		const histCursor = await firstUpdateId(w.url, ctrl3, histT3.id);

		// Untouched tower t2 seeds to newest update id on first GET, skipping eligible history; second pull stays seeded.
		expect((await getNews(w.url, w.ctrl2, "t2")).body).toEqual({
			updates: [],
			cursor: histCursor,
			posts: [],
			post_cursor: 0,
			conditions: [],
		});
		expect((await getNews(w.url, w.ctrl2, "t2")).body).toEqual({
			updates: [],
			cursor: histCursor,
			posts: [],
			post_cursor: 0,
			conditions: [],
		});

		// Uninitialized tower t3 with prior watch_seconds seeds to newest update id on explicit start_news.
		expect((await patchCtrl(w.url, ctrl3, { watch_seconds: 60 }, "t3")).status).toBe(200);
		const started = await patchCtrl(w.url, ctrl3, { start_news: true }, "t3");
		expect(started.status).toBe(200);
		expect(started.body).toEqual({
			tower_id: "t3",
			watch_seconds: 60,
			log_cursor: histCursor,
			post_cursor: 0,
			conditions: [],
		});
		// Further eligible updates arrive; t2 sees only post-seed news, and repeated start_news leaves t3's cursor alone.
		const t2After = await mkTicket(w.url, w.pilot2, { place_key: "/work/repo-t2", place_label: "Repo T2", title: "After seed" });
		const t2AfterId = await firstUpdateId(w.url, w.ctrl2, t2After.id);
		const t3After = await mkTicket(w.url, pilot3, { place_key: "/work/repo-t3", place_label: "Repo T3", title: "After start" });
		const t3AfterId = await firstUpdateId(w.url, ctrl3, t3After.id);

		const t2Next = await getNews(w.url, w.ctrl2, "t2");
		expect(t2Next.body.updates.map(u => u.id)).toEqual([t2AfterId]);
		expect(t2Next.body.cursor).toBe(t3AfterId);
		expect(t2Next.body.conditions).toEqual([]);

		const repeated = await patchCtrl(w.url, ctrl3, { start_news: true }, "t3");
		expect(repeated.status).toBe(200);
		expect(repeated.body.log_cursor).toBe(histCursor);
		const t3Next = await getNews(w.url, ctrl3, "t3");
		expect(t3Next.body.updates.map(u => u.id)).toEqual([t3AfterId]);
		expect(t3Next.body.cursor).toBe(t3AfterId);
	});

	test("news does not implicitly acknowledge, read marks advance monotonically, and future cursor stays unchanged", async () => {
		const w = await setupWorld();
		expect((await getNews(w.url, w.ctrl1)).body.cursor).toBe(0);

		const t1 = await mkTicket(w.url, w.pilot1a, { title: "First filing" });
		const u1 = await firstUpdateId(w.url, w.ctrl1, t1.id);

		// Repeated GET before read mark returns the same updates and cursor.
		const pull1 = await getNews(w.url, w.ctrl1);
		const pull2 = await getNews(w.url, w.ctrl1);
		expect(pull1.body.updates.map(u => u.id)).toEqual([u1]);
		expect(pull2.body).toEqual(pull1.body);

		// Interleaved update arrives after pull1 snapshot and before acknowledging u1.
		const t2 = await mkTicket(w.url, w.pilot1a, { title: "Interleaved filing" });
		const u2 = await firstUpdateId(w.url, w.ctrl1, t2.id);

		expect((await markRead(w.url, w.ctrl1, { cursor: u1 })).status).toBe(204);
		const afterAck1 = await getNews(w.url, w.ctrl1);
		expect(afterAck1.body.updates.map(u => u.id)).toEqual([u2]);
		expect(afterAck1.body.cursor).toBe(u2);

		// Acknowledge u2; lower cursor must not move back or replay u2.
		expect((await markRead(w.url, w.ctrl1, { cursor: u2 })).status).toBe(204);
		expect((await markRead(w.url, w.ctrl1, { cursor: u1 })).status).toBe(204);
		expect((await getNews(w.url, w.ctrl1)).body).toEqual({
			updates: [],
			cursor: u2,
			posts: [],
			post_cursor: 0,
			conditions: [],
		});

		// Future cursor stays unchanged on subsequent news reads.
		expect((await markRead(w.url, w.ctrl1, { cursor: u2 + 50 })).status).toBe(204);
		expect((await getNews(w.url, w.ctrl1)).body).toEqual({
			updates: [],
			cursor: u2 + 50,
			posts: [],
			post_cursor: 0,
			conditions: [],
		});
	});

	test.each([
		["open home tickets", ["Fix clock", "Check cache"]],
		["no open home tickets", []],
	] as const)("scrub lists only open home titles in ticket-ID order with %s", async (_label, expected) => {
		const w = await setupWorld();
		await putFlight(w.url, w.ctrl1, "t1", "falcon-1", "/work/repo-flight");
		await mkTicket(w.url, w.humanToken, { place_key: "/work/repo-flight", place_label: "Flight", title: "Flight repository ticket" });
		const away = await mkTicket(w.url, w.humanToken, { place_key: "/work/repo-t2", place_label: "Repo T2", title: "Historical controller filing" });
		const db = new Database(path.join(w.home, "airport.db"));
		try {
			db.query("UPDATE tickets SET filed_by = ?1 WHERE id = ?2").run("controller:t1", away.id);
		} finally {
			db.close();
		}
		const closed = await mkTicket(w.url, w.ctrl1, { title: "Closed in home place" });
		expect((await postUpdate(w.url, w.ctrl1, closed.id, { state: "closed", text: "done", closed_as: "dropped" })).status).toBe(201);
		for (const title of expected) await mkTicket(w.url, w.ctrl1, { title });

		const scrub = await getScrub(w.url, w.ctrl1);
		expect(scrub.status).toBe(200);
		expect(scrub.body.ticket_titles).toEqual([...expected]);
	});

	test("controller news, read, and start_news endpoints return 404 for a missing tower", async () => {
		const s = await startServer();
		expect((await getNews(s.url, s.humanToken, "missing")).status).toBe(404);
		expect((await markRead(s.url, s.humanToken, { cursor: 1 }, "missing")).status).toBe(404);
		expect((await patchCtrl(s.url, s.humanToken, { start_news: true }, "missing")).status).toBe(404);
	});

	test("pilot same-state note on a blocked ticket produces no news while blocking itself does", async () => {
		const w = await setupWorld();
		expect((await getNews(w.url, w.ctrl1)).status).toBe(200);
		const t = await mkTicket(w.url, w.ctrl1, { title: "Blocked note test" });
		expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "ready" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "start" })).status).toBe(201);
		const blocked = await postUpdate(w.url, w.pilot1a, t.id, { state: "blocked", text: "waiting on API" });
		expect(blocked.status).toBe(201);
		const note = await postUpdate(w.url, w.pilot1a, t.id, { state: "blocked", text: "still waiting" });
		expect(note.status).toBe(201);

		const news = await getNews(w.url, w.ctrl1);
		expect(news.status).toBe(200);
		expect(news.body.updates.map(u => u.id)).toEqual([blocked.body.update.id]);
	});

	test("two towers in one place see each other's newly filed pilot tickets but not each other's done, blocked, or ready updates", async () => {
		const w = await setupWorld();
		await mkTower(w.url, w.humanToken, "t1b", "/work/repo-t1");
		const ctrl1b = await mintToken(w.url, w.humanToken, { role: "controller", tower_id: "t1b", terminal_key: "ctrl-1b" });
		const pilot1bOther = await mintToken(w.url, w.humanToken, {
			role: "pilot",
			tower_id: "t1b",
			flight_id: "fb",
			terminal_key: "term-1b",
		});
		expect((await getNews(w.url, w.ctrl1, "t1")).status).toBe(200);
		expect((await getNews(w.url, ctrl1b, "t1b")).status).toBe(200);

		// Pilot of t1b files a ticket in shared place repo-t1 -> both towers hear the filing.
		const filed = await mkTicket(w.url, pilot1bOther, { place_key: "/work/repo-t1", place_label: "Repo T1", title: "Filed by t1b" });
		const filedId = await firstUpdateId(w.url, w.ctrl1, filed.id);
		expect((await postUpdate(w.url, ctrl1b, filed.id, { state: "ready", text: "promote" })).status).toBe(201);
		expect((await postUpdate(w.url, pilot1bOther, filed.id, { state: "claimed", text: "claim" })).status).toBe(201);
		const blocked = await postUpdate(w.url, pilot1bOther, filed.id, { state: "blocked", text: "blocked" });
		const released = await postUpdate(w.url, pilot1bOther, filed.id, { state: "ready", text: "let go" });
		expect((await postUpdate(w.url, pilot1bOther, filed.id, { state: "claimed", text: "reclaim" })).status).toBe(201);
		const done = await postUpdate(w.url, pilot1bOther, filed.id, { state: "done", text: "finished" });

		expect((await getNews(w.url, w.ctrl1, "t1")).body.updates.map(u => u.id)).toEqual([filedId]);
		expect((await getNews(w.url, ctrl1b, "t1b")).body.updates.map(u => u.id)).toEqual([
			filedId,
			blocked.body.update.id,
			released.body.update.id,
			done.body.update.id,
		]);
	});

	test("release-all for a tower's pilot surfaces as news via controller or human token, while deliberate returns and other towers stay silent", async () => {
		const w = await setupWorld();
		await mkTower(w.url, w.humanToken, "t1b", "/work/repo-t1b");
		const ctrl1b = await mintToken(w.url, w.humanToken, { role: "controller", tower_id: "t1b", terminal_key: "ctrl-1b" });
		const pilot1bOther = await mintToken(w.url, w.humanToken, {
			role: "pilot",
			tower_id: "t1b",
			flight_id: "fb",
			terminal_key: "term-1b",
		});
		expect((await getNews(w.url, w.ctrl1, "t1")).status).toBe(200);
		expect((await getNews(w.url, ctrl1b, "t1b")).status).toBe(200);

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
					holder: "t1/f1@term1",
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
					holder: "t1/f1@term1",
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

		// 5. Pilot of t1b claims tOtherTower in shared place repo-t1, then human calls release-all -> news for t1b, silent for t1.
		expect((await postUpdate(w.url, pilot1bOther, tOtherTower.id, { state: "claimed", text: "claim other" })).status).toBe(201);
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.humanToken), {
					holder: "t1b/fb@term-1b",
					reason: "the flight's session ended",
				})
			).status,
		).toBe(200);
		const otherRelId = (await api<TicketView>(w.url, `/api/v1/tickets/${tOtherTower.id}`, "GET", bearer(ctrl1b))).body.updates.at(-1)!.id;
		// 6. Controller self-claims tSelf, assigns to term1 (pilot takes over claimed -> claimed), then release-all -> news for t1.
		expect((await postUpdate(w.url, w.ctrl1, tSelf.id, { state: "claimed", text: "self claim 3" })).status).toBe(201);
		expect(
			(
				await api(w.url, `/api/v1/tickets/${tSelf.id}/assignment`, "PUT", bearer(w.ctrl1), {
					terminal_key: "term1",
					seen_holder: "controller:t1",
				})
			).status,
		).toBe(200);
		expect((await postUpdate(w.url, w.pilot1a, tSelf.id, { state: "claimed", text: "takeover" })).status).toBe(201);
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
					holder: "t1/f1@term1",
					reason: "the flight was closed",
				})
			).status,
		).toBe(200);
		const takeoverRelId = (await api<TicketView>(w.url, `/api/v1/tickets/${tSelf.id}`, "GET", bearer(w.ctrl1))).body.updates.at(-1)!.id;

		const newsT1 = await getNews(w.url, w.ctrl1, "t1");
		expect(newsT1.status).toBe(200);
		expect(newsT1.body.updates.map(u => u.id)).toEqual([
			ctrlRelId,
			blockHumanRel.body.update.id,
			humanRelId,
			pilotDone.body.update.id,
			takeoverRelId,
		]);
		const newsT1b = await getNews(w.url, ctrl1b, "t1b");
		expect(newsT1b.status).toBe(200);
		expect(newsT1b.body.updates.map(u => u.id)).toEqual([otherRelId]);
	});
});
