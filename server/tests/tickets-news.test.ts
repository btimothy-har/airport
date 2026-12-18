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
		repo: { key: repoKey, label: repoKey, main: `/tmp/${repoKey}`, folder: null },
		effort: "med",
		terminal: `term-${flightId}`,
		launched: 1700000000000,
		copy: { path: `/tmp/wt/${flightId}`, branch: `wt/${flightId}`, base: "refs/remotes/origin/main", custom: null },
	});
	expect(r.status).toBe(200);
}

function setFiledBy(home: string, ticketId: number, filedBy: string) {
	const db = new Database(path.join(home, "airport.db"));
	try {
		db.query("UPDATE tickets SET filed_by = ?1 WHERE id = ?2").run(filedBy, ticketId);
	} finally {
		db.close();
	}
}

function setTicketPlace(home: string, ticketId: number, placeKey: string) {
	const db = new Database(path.join(home, "airport.db"));
	try {
		db.query("UPDATE tickets SET place_key = ?1 WHERE id = ?2").run(placeKey, ticketId);
	} finally {
		db.close();
	}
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
	test("controllers of prefix-sharing towers hear only their own pilot's done update", async () => {
		const { url, humanToken } = await startServer();
		const holders: { tower: string; controller: string; pilot: string; ticketId: number }[] = [];
		for (const tower of ["a", "ab"]) {
			await mkTower(url, humanToken, tower, "demo");
			const controller = await mintToken(url, humanToken, { role: "controller", tower_id: tower, terminal_key: "c" });
			const pilot = await mintToken(url, humanToken, { role: "pilot", tower_id: tower, flight_id: "f1", terminal_key: "p" });
			const ticket = await mkTicket(url, controller, { place_key: "demo", place_label: "Demo" });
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

	test("news includes own pilot reports and filings, eligible foreign filings, and gone-workspace releases on open tickets", async () => {
		const w = await setupWorld();
		await mkTower(w.url, w.humanToken, "t1b", "repo-t1");
		const ctrl1b = await mintToken(w.url, w.humanToken, { role: "controller", tower_id: "t1b", terminal_key: "ctrl1b" });
		const pilot1bOther = await mintToken(w.url, w.humanToken, {
			role: "pilot",
			tower_id: "t1b",
			flight_id: "fb",
			terminal_key: "termb",
		});

		const openA = await mkTicket(w.url, w.ctrl1, { title: "Open A" });
		expect((await postUpdate(w.url, w.ctrl1, openA.id, { state: "ready", text: "ready A" })).status).toBe(201);
		const openB = await mkTicket(w.url, w.ctrl1, { title: "Open B" });
		expect((await postUpdate(w.url, w.ctrl1, openB.id, { state: "ready", text: "ready B" })).status).toBe(201);
		expect((await getNews(w.url, w.ctrl1)).body).toEqual({ updates: [], cursor: 4, conditions: [] });

		// Own pilot: claim excluded; blocked, done, and same-state done included.
		expect((await postUpdate(w.url, w.pilot1a, openA.id, { state: "claimed", text: "claiming" })).status).toBe(201);
		const ownBlocked = await postUpdate(w.url, w.pilot1a, openA.id, { state: "blocked", text: "waiting" });
		const ownDone = await postUpdate(w.url, w.pilot1a, openA.id, { state: "done", text: "finished" });
		const ownDone2 = await postUpdate(w.url, w.pilot1a, openA.id, { state: "done", text: "added PR" });
		expect([ownBlocked.status, ownDone.status, ownDone2.status]).toEqual([201, 201, 201]);

		// Other tower's pilot claim, done and release in repo-t1 are excluded.
		expect((await postUpdate(w.url, pilot1bOther, openB.id, { state: "claimed", text: "other claim" })).status).toBe(201);
		expect((await postUpdate(w.url, pilot1bOther, openB.id, { state: "done", text: "other done" })).status).toBe(201);
		expect((await postUpdate(w.url, pilot1bOther, openB.id, { state: "ready", text: "other release" })).status).toBe(201);

		// Own pilot release and filing included; other pilot filing in repo-t1 included, repo-t2 excluded.
		expect((await postUpdate(w.url, w.pilot1a, openB.id, { state: "claimed", text: "reclaim" })).status).toBe(201);
		const ownRelease = await postUpdate(w.url, w.pilot1a, openB.id, { state: "ready", text: "letting go" });
		expect(ownRelease.status).toBe(201);
		const ownFiled = await mkTicket(w.url, w.pilot1a, { title: "Own pilot filing" });
		const ownFiledId = await firstUpdateId(w.url, w.ctrl1, ownFiled.id);
		const otherFiled = await mkTicket(w.url, pilot1bOther, { title: "Other pilot filing" });
		const otherFiledId = await firstUpdateId(w.url, w.ctrl1, otherFiled.id);
		await mkTicket(w.url, w.pilot2, { place_key: "repo-t2", place_label: "Repo T2", title: "Unrelated filing" });

		// Own controller: ordinary ready, gone-prefixed non-ready, and non-prefix gone excluded; prefix gone ready included.
		expect(
			(await postUpdate(w.url, w.ctrl1, ownFiled.id, { state: "new", text: `${WORKSPACE_GONE}: non-ready note` }))
				.status,
		).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, ownFiled.id, { state: "ready", text: "promote" })).status).toBe(201);
		expect(
			(await postUpdate(w.url, w.ctrl1, ownFiled.id, { state: "ready", text: `note: ${WORKSPACE_GONE}` })).status,
		).toBe(201);
		const gone = await postUpdate(w.url, w.ctrl1, ownFiled.id, {
			state: "ready",
			text: `${WORKSPACE_GONE}: flight f0 was closed`,
		});
		expect(gone.status).toBe(201);

		// Other controller and human activity excluded even with gone-workspace prefix.
		const otherCtrlT = await mkTicket(w.url, ctrl1b, { title: "Other ctrl filed" });
		expect(
			(await postUpdate(w.url, ctrl1b, otherCtrlT.id, { state: "ready", text: `${WORKSPACE_GONE}: other` })).status,
		).toBe(201);
		const humanT = await mkTicket(w.url, w.humanToken, { title: "Human filed" });
		expect(
			(await postUpdate(w.url, w.humanToken, humanT.id, { state: "ready", text: `${WORKSPACE_GONE}: human` }))
				.status,
		).toBe(201);

		// Closed ticket exclusion: own pilot done then controller closes ticket.
		const toClose = await mkTicket(w.url, w.ctrl1, { title: "Will close" });
		expect((await postUpdate(w.url, w.ctrl1, toClose.id, { state: "ready", text: "ready" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a, toClose.id, { state: "claimed", text: "claim" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a, toClose.id, { state: "done", text: "done" })).status).toBe(201);
		const closedRes = await postUpdate(w.url, w.ctrl1, toClose.id, { state: "closed", text: "closing", closed_as: "merged" });
		expect(closedRes.status).toBe(201);

		const news = await getNews(w.url, w.ctrl1);
		expect(news.status).toBe(200);
		expect(news.body.updates.map(u => u.id)).toEqual([
			ownBlocked.body.update.id,
			ownDone.body.update.id,
			ownDone2.body.update.id,
			ownRelease.body.update.id,
			ownFiledId,
			otherFiledId,
			gone.body.update.id,
		]);
		expect(news.body.cursor).toBe(closedRes.body.update.id);
		expect(news.body.conditions).toEqual([]);
	});

	test("own-pilot and workspace-gone updates bypass known places and explicit place filter while foreign-pilot filings stay place-scoped", async () => {
		const w = await setupWorld();
		await mkTower(w.url, w.humanToken, "t1b", "repo-t1");
		const pilot1bOther = await mintToken(w.url, w.humanToken, {
			role: "pilot",
			tower_id: "t1b",
			flight_id: "fb",
			terminal_key: "termb",
		});

		// Pre-cursor tickets owned by human so moving them to repo-t2 does not add repo-t2 to t1's known places.
		const tDone = await mkTicket(w.url, w.humanToken, { title: "Away done" });
		expect((await postUpdate(w.url, w.humanToken, tDone.id, { state: "ready", text: "ready" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a, tDone.id, { state: "claimed", text: "claim" })).status).toBe(201);

		const tBlock = await mkTicket(w.url, w.humanToken, { title: "Home blocked" });
		expect((await postUpdate(w.url, w.humanToken, tBlock.id, { state: "ready", text: "ready" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a, tBlock.id, { state: "claimed", text: "claim" })).status).toBe(201);

		const tReady = await mkTicket(w.url, w.humanToken, { title: "Away ready" });
		expect((await postUpdate(w.url, w.humanToken, tReady.id, { state: "ready", text: "ready" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a, tReady.id, { state: "claimed", text: "claim" })).status).toBe(201);

		const tGone = await mkTicket(w.url, w.humanToken, { title: "Away gone" });

		const tOtherBlock = await mkTicket(w.url, w.humanToken, { title: "Other blocked" });
		expect((await postUpdate(w.url, w.humanToken, tOtherBlock.id, { state: "ready", text: "ready" })).status).toBe(201);
		expect((await postUpdate(w.url, pilot1bOther, tOtherBlock.id, { state: "claimed", text: "claim" })).status).toBe(201);

		const tClaim = await mkTicket(w.url, w.humanToken, { title: "Home claim" });
		expect((await postUpdate(w.url, w.humanToken, tClaim.id, { state: "ready", text: "ready" })).status).toBe(201);

		const tClosed = await mkTicket(w.url, w.humanToken, { title: "Closed done" });
		expect((await postUpdate(w.url, w.humanToken, tClosed.id, { state: "ready", text: "ready" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a, tClosed.id, { state: "claimed", text: "claim" })).status).toBe(201);

		expect((await getNews(w.url, w.ctrl1)).status).toBe(200);

		const ownDoneAway = await postUpdate(w.url, w.pilot1a, tDone.id, { state: "done", text: "finished" });
		expect(ownDoneAway.status).toBe(201);

		const ownBlockedHome = await postUpdate(w.url, w.pilot1a, tBlock.id, { state: "blocked", text: "waiting" });
		expect(ownBlockedHome.status).toBe(201);

		const ownFiledTicket = await mkTicket(w.url, w.pilot1a, { title: "Own pilot away filing" });
		const ownFiledAwayId = await firstUpdateId(w.url, w.humanToken, ownFiledTicket.id);
		setTicketPlace(w.home, ownFiledTicket.id, "repo-t2");

		const ownReadyAway = await postUpdate(w.url, w.pilot1a, tReady.id, { state: "ready", text: "releasing" });
		expect(ownReadyAway.status).toBe(201);
		setTicketPlace(w.home, tReady.id, "repo-t2");

		const ownGoneAway = await postUpdate(w.url, w.ctrl1, tGone.id, {
			state: "ready",
			text: `${WORKSPACE_GONE}: flight f1 was closed`,
		});
		expect(ownGoneAway.status).toBe(201);
		setTicketPlace(w.home, tGone.id, "repo-t2");

		const otherFiledHome = await mkTicket(w.url, pilot1bOther, { title: "Other pilot home filing" });
		const otherFiledHomeId = await firstUpdateId(w.url, w.humanToken, otherFiledHome.id);

		await mkTicket(w.url, w.pilot2, { place_key: "repo-t2", place_label: "Repo T2", title: "Other pilot away filing" });

		const ownDoneAway2 = await postUpdate(w.url, w.pilot1a, tDone.id, { state: "done", text: "same-state done" });
		expect(ownDoneAway2.status).toBe(201);
		setTicketPlace(w.home, tDone.id, "repo-t2");

		expect((await postUpdate(w.url, pilot1bOther, tOtherBlock.id, { state: "blocked", text: "other waiting" })).status).toBe(201);

		expect((await postUpdate(w.url, w.pilot1a, tClaim.id, { state: "claimed", text: "claiming" })).status).toBe(201);

		expect((await postUpdate(w.url, w.pilot1a, tClosed.id, { state: "done", text: "done before close" })).status).toBe(201);
		const closedRes = await postUpdate(w.url, w.humanToken, tClosed.id, {
			state: "closed",
			text: "closing",
			closed_as: "merged",
		});
		expect(closedRes.status).toBe(201);
		const newestId = closedRes.body.update.id;

		const expectedAll = [
			ownDoneAway.body.update.id,
			ownBlockedHome.body.update.id,
			ownFiledAwayId,
			ownReadyAway.body.update.id,
			ownGoneAway.body.update.id,
			otherFiledHomeId,
			ownDoneAway2.body.update.id,
		];
		const expectedAway = [
			ownDoneAway.body.update.id,
			ownBlockedHome.body.update.id,
			ownFiledAwayId,
			ownReadyAway.body.update.id,
			ownGoneAway.body.update.id,
			ownDoneAway2.body.update.id,
		];

		for (const [place, expectedIds] of [
			[undefined, expectedAll],
			["repo-t2", expectedAway],
			["repo-t1", expectedAll],
			["", expectedAll],
			["   ", expectedAll],
		] as const) {
			const res = await getNews(w.url, w.ctrl1, "t1", place);
			expect(res.status).toBe(200);
			expect(res.body.updates.map(u => u.id)).toEqual(expectedIds);
			expect(res.body.cursor).toBe(newestId);
			expect(res.body.conditions).toEqual([]);
		}
	});

	test("seeding sets first pull and explicit start_news to newest update id while repeated start leaves initialized cursor alone", async () => {
		const w = await setupWorld();
		await mkTower(w.url, w.humanToken, "t3", "repo-t1");
		const ctrl3 = await mintToken(w.url, w.humanToken, { role: "controller", tower_id: "t3", terminal_key: "ctrl3" });

		expect((await getNews(w.url, w.ctrl1)).body).toEqual({ updates: [], cursor: 0, conditions: [] });

		// Create eligible historical news for both t2 (repo-t2) and t3 (repo-t1) before either initializes.
		await mkTicket(w.url, w.pilot2, { place_key: "repo-t2", place_label: "Repo T2", title: "History t2" });
		const histT3 = await mkTicket(w.url, w.pilot1a, { title: "History t3" });
		const histCursor = await firstUpdateId(w.url, w.ctrl1, histT3.id);

		// Untouched tower t2 seeds to newest update id on first GET, skipping eligible history; second pull stays seeded.
		expect((await getNews(w.url, w.ctrl2, "t2")).body).toEqual({ updates: [], cursor: histCursor, conditions: [] });
		expect((await getNews(w.url, w.ctrl2, "t2")).body).toEqual({ updates: [], cursor: histCursor, conditions: [] });

		// Uninitialized tower t3 with prior watch_seconds seeds to newest update id on explicit start_news.
		expect((await patchCtrl(w.url, ctrl3, { watch_seconds: 60 }, "t3")).status).toBe(200);
		const started = await patchCtrl(w.url, ctrl3, { start_news: true }, "t3");
		expect(started.status).toBe(200);
		expect(started.body).toEqual({ tower_id: "t3", watch_seconds: 60, log_cursor: histCursor, conditions: [] });

		// Further eligible updates arrive; t2 sees only post-seed news, and repeated start_news leaves t3's cursor alone.
		const t2After = await mkTicket(w.url, w.pilot2, { place_key: "repo-t2", place_label: "Repo T2", title: "After seed" });
		const t2AfterId = await firstUpdateId(w.url, w.ctrl2, t2After.id);
		const t3After = await mkTicket(w.url, w.pilot1a, { title: "After start" });
		const t3AfterId = await firstUpdateId(w.url, w.ctrl1, t3After.id);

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
			conditions: [],
		});

		// Future cursor stays unchanged on subsequent news reads.
		expect((await markRead(w.url, w.ctrl1, { cursor: u2 + 50 })).status).toBe(204);
		expect((await getNews(w.url, w.ctrl1)).body).toEqual({
			updates: [],
			cursor: u2 + 50,
			conditions: [],
		});
	});

	test("known places include own tower, flight, and open controller-filed places only, and place filter narrows foreign filings without expanding scope", async () => {
		const w = await setupWorld();
		await putFlight(w.url, w.ctrl1, "t1", "falcon-1", "repo-flight");
		await putFlight(w.url, w.ctrl2, "t2", "heron-2", "repo-other-flight");
		for (const [tid, pk] of [
			["t1b", "repo-t1"],
			["tf", "repo-flight"],
			["tc", "repo-ctrl"],
			["tcc", "repo-ctrl-closed"],
			["tof", "repo-other-flight"],
			["toc", "repo-other-ctrl"],
		] as const) {
			await mkTower(w.url, w.humanToken, tid, pk);
		}
		const pOwnPlace = await mintToken(w.url, w.humanToken, { role: "pilot", tower_id: "t1b", flight_id: "f1", terminal_key: "p1b" });
		const pf = await mintToken(w.url, w.humanToken, { role: "pilot", tower_id: "tf", flight_id: "f1", terminal_key: "pf" });
		const pc = await mintToken(w.url, w.humanToken, { role: "pilot", tower_id: "tc", flight_id: "f1", terminal_key: "pc" });
		const pcc = await mintToken(w.url, w.humanToken, { role: "pilot", tower_id: "tcc", flight_id: "f1", terminal_key: "pcc" });
		const pof = await mintToken(w.url, w.humanToken, { role: "pilot", tower_id: "tof", flight_id: "f1", terminal_key: "pof" });
		const poc = await mintToken(w.url, w.humanToken, { role: "pilot", tower_id: "toc", flight_id: "f1", terminal_key: "poc" });

		const ctrlOpen = await mkTicket(w.url, w.humanToken, { place_key: "repo-ctrl", place_label: "Ctrl", title: "Ctrl open" });
		setFiledBy(w.home, ctrlOpen.id, "controller:t1");
		const ctrlClosed = await mkTicket(w.url, w.humanToken, { place_key: "repo-ctrl-closed", place_label: "CC", title: "Ctrl closed" });
		setFiledBy(w.home, ctrlClosed.id, "controller:t1");
		expect((await postUpdate(w.url, w.humanToken, ctrlClosed.id, { state: "closed", text: "done", closed_as: "completed" })).status).toBe(201);
		const otherCtrlOpen = await mkTicket(w.url, w.humanToken, { place_key: "repo-other-ctrl", place_label: "Other Ctrl", title: "Other ctrl open" });
		setFiledBy(w.home, otherCtrlOpen.id, "controller:t2");
		expect((await getNews(w.url, w.ctrl1)).status).toBe(200);

		const uOwn = (await mkTicket(w.url, pOwnPlace, { title: "In tower place" })).id;
		const uFlight = (await mkTicket(w.url, pf, { place_key: "repo-flight", place_label: "Flight", title: "In flight" })).id;
		const uCtrl = (await mkTicket(w.url, pc, { place_key: "repo-ctrl", place_label: "Ctrl", title: "In ctrl place" })).id;
		await mkTicket(w.url, pcc, { place_key: "repo-ctrl-closed", place_label: "Closed", title: "In closed ctrl place" });
		await mkTicket(w.url, pof, { place_key: "repo-other-flight", place_label: "Other Flight", title: "In other tower flight" });
		await mkTicket(w.url, poc, { place_key: "repo-other-ctrl", place_label: "Other Ctrl", title: "In other tower ctrl place" });
		const otherTicket = await mkTicket(w.url, w.pilot2, { place_key: "repo-t2", place_label: "Other", title: "Unrelated" });
		const newestId = await firstUpdateId(w.url, w.humanToken, otherTicket.id);

		const all = await getNews(w.url, w.ctrl1);
		expect(all.body.updates.map(u => u.ticket_id)).toEqual([uOwn, uFlight, uCtrl]);
		expect(all.body.cursor).toBe(newestId);

		const onlyFlight = await getNews(w.url, w.ctrl1, "t1", "repo-flight");
		expect(onlyFlight.body.updates.map(u => u.ticket_id)).toEqual([uFlight]);
		expect(onlyFlight.body.cursor).toBe(newestId);

		const onlyCtrl = await getNews(w.url, w.ctrl1, "t1", "repo-ctrl");
		expect(onlyCtrl.body.updates.map(u => u.ticket_id)).toEqual([uCtrl]);
		expect(onlyCtrl.body.cursor).toBe(newestId);

		for (const unknown of ["repo-t2", "repo-ctrl-closed", "repo-other-flight", "repo-other-ctrl"]) {
			const res = await getNews(w.url, w.ctrl1, "t1", unknown);
			expect(res.body.updates).toEqual([]);
			expect(res.body.cursor).toBe(newestId);
		}
	});

	test("scrub context lists open ticket titles across own tower, flight, and open controller-filed places by ascending id", async () => {
		const w = await setupWorld();
		expect((await getScrub(w.url, w.ctrl1)).body.ticket_titles).toEqual([]);

		await putFlight(w.url, w.ctrl1, "t1", "falcon-1", "repo-flight");
		await putFlight(w.url, w.ctrl2, "t2", "heron-2", "repo-other-flight");
		await mkTicket(w.url, w.ctrl1, { title: "Fix clock" });
		await mkTicket(w.url, w.humanToken, { place_key: "repo-flight", place_label: "Flight", title: "Check cache" });
		await mkTicket(w.url, w.humanToken, { place_key: "repo-other-flight", place_label: "Other Flight", title: "Other tower flight" });
		const closedOwn = await mkTicket(w.url, w.ctrl1, { title: "Closed in own place" });
		expect(
			(await postUpdate(w.url, w.ctrl1, closedOwn.id, { state: "closed", text: "done", closed_as: "dropped" })).status,
		).toBe(201);
		await mkTicket(w.url, w.humanToken, { place_key: "repo-other", place_label: "Other", title: "Unrelated open" });
		const ctrlFiled = await mkTicket(w.url, w.humanToken, { place_key: "repo-ctrl", place_label: "Ctrl", title: "Ctrl open" });
		setFiledBy(w.home, ctrlFiled.id, "controller:t1");
		await mkTicket(w.url, w.humanToken, { place_key: "repo-ctrl", place_label: "Ctrl", title: "Second in ctrl place" });
		const otherCtrlFiled = await mkTicket(w.url, w.humanToken, { place_key: "repo-other-ctrl", place_label: "Other Ctrl", title: "Other tower ctrl" });
		setFiledBy(w.home, otherCtrlFiled.id, "controller:t2");
		const closedCtrl = await mkTicket(w.url, w.humanToken, { place_key: "repo-ctrl-closed", place_label: "CC", title: "Closed ctrl" });
		setFiledBy(w.home, closedCtrl.id, "controller:t1");
		expect((await postUpdate(w.url, w.humanToken, closedCtrl.id, { state: "closed", text: "done", closed_as: "completed" })).status).toBe(201);
		await mkTicket(w.url, w.humanToken, { place_key: "repo-ctrl-closed", place_label: "CC", title: "After closed" });

		const expected = ["Fix clock", "Check cache", "Ctrl open", "Second in ctrl place"];
		expect((await getScrub(w.url, w.ctrl1)).body.ticket_titles).toEqual(expected);
		expect((await getScrub(w.url, w.pilot1a)).body.ticket_titles).toEqual(expected);
	});

	test("controller news, read, and start_news endpoints return 404 for a missing tower", async () => {
		const s = await startServer();
		expect((await getNews(s.url, s.humanToken, "missing")).status).toBe(404);
		expect((await markRead(s.url, s.humanToken, { cursor: 1 }, "missing")).status).toBe(404);
		expect((await patchCtrl(s.url, s.humanToken, { start_news: true }, "missing")).status).toBe(404);
	});
});
