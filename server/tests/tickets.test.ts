import { Database } from "bun:sqlite";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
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
type ServerEvent = components["schemas"]["ServerEvent"];
type Ticket = components["schemas"]["Ticket"];
type TicketListResponse = components["schemas"]["TicketListResponse"];
type TicketPlaceListResponse = components["schemas"]["TicketPlaceListResponse"];
type TicketUpdatedEventData = components["schemas"]["TicketUpdatedEventData"];
type TicketCreatedEventData = components["schemas"]["TicketCreatedEventData"];
type TicketUpdateKind = components["schemas"]["TicketUpdateKind"];
type TicketView = components["schemas"]["TicketView"];
type ReleaseAllTicketsResponse = components["schemas"]["ReleaseAllTicketsResponse"];
const { startServer, setupWorld, cleanup } = createTicketHarness("airport-tickets-");
afterEach(cleanup);

async function openSse(url: string, tok: string, scope?: string) {
	const ac = new AbortController();
	const qs = scope ? `?scope=${encodeURIComponent(scope)}` : "";
	const res = await fetch(`${url}/api/v1/events${qs}`, {
		headers: { authorization: `Bearer ${tok}` },
		signal: ac.signal,
	});
	expect(res.status).toBe(200);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";

	async function nextEvent(timeoutMs = 3000): Promise<ServerEvent> {
		const timer = setTimeout(() => ac.abort(), timeoutMs);
		try {
			while (true) {
				const sep = buf.indexOf("\n\n");
				if (sep !== -1) {
					const raw = buf.slice(0, sep);
					buf = buf.slice(sep + 2);
					if (!raw.trim() || raw.startsWith(":")) continue;
					for (const line of raw.split("\n")) {
						if (line.startsWith("data:")) return JSON.parse(line.slice(5).trim()) as ServerEvent;
					}
				}
				const { value, done } = await reader.read();
				if (done) throw new Error("SSE stream closed before expected event");
				buf += dec.decode(value, { stream: true });
			}
		} finally {
			clearTimeout(timer);
		}
	}

	return {
		nextEvent,
		close: () => {
			ac.abort();
			reader.cancel().catch(() => {
				// Best-effort cleanup: stream may already be aborted.
			});
		},
	};
}

describe("tickets lifecycle HTTP behaviour", () => {
	test("creating a ticket trims fields, normalizes labels, writes initial update, and emits ticket_created", async () => {
		const w = await setupWorld();
		const sse = await openSse(w.url, w.ctrl1);
		try {
			const created = await api<Ticket>(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl1), {
				place_key: "/work/repo-t1",
				place_label: "Repo T1",
				title: "  Fix parser  ",
				body: "  Details  ",
				labels: ["Bug", "bug", "P1"],
			});
			expect(created.status).toBe(201);
			expect(created.body.id).toBe(1);
			expect(created.body.state).toBe("new");
			expect(created.body.title).toBe("Fix parser");
			expect(created.body.body).toBe("Details");
			expect(created.body.filed_by).toBe(`controller:${w.t1}`);
			expect(created.body.holder).toBeNull();
			expect(created.body.assigned_to).toBeNull();
			expect(created.body.rank).toBeNull();

			const ev = await sse.nextEvent();
			expect(ev.type).toBe("ticket_created");
			expect(ev.tower_id).toBe(w.t1);
			expect(ev.data as TicketCreatedEventData).toEqual({
				ticket_id: 1,
				state: "new",
				place_key: "/work/repo-t1",
			});

			const view = await api<TicketView>(w.url, "/api/v1/tickets/1", "GET", bearer(w.ctrl1));
			expect(view.status).toBe(200);
			expect(view.body.updates).toHaveLength(1);
			expect(view.body.updates[0]?.state).toBe("new");
			expect(view.body.updates[0]?.author).toBe(`controller:${w.t1}`);
			expect(view.body.updates[0]?.text).toBe("filed");
			expect(view.body.labels.map(l => l.name)).toEqual(["bug", "p1"]);
			const validColours = ["red", "green", "yellow", "blue", "magenta", "cyan"];
			expect(view.body.labels.every(l => validColours.includes(l.colour))).toBe(true);

			const listed = await api<TicketListResponse>(w.url, "/api/v1/tickets", "GET", bearer(w.ctrl1));
			expect(listed.status).toBe(200);
			const lastUpdate = view.body.updates.at(-1);
			expect(lastUpdate).toBeDefined();
			expect(listed.body.tickets[0]?.latest_update).toEqual(lastUpdate!);

			const promoted = await postUpdate(w.url, w.ctrl1, 1, { state: "ready", text: "promote" });
			expect(promoted.status).toBe(201);
			const updEv = await sse.nextEvent();
			expect(updEv.type).toBe("ticket_updated");
			expect(updEv.tower_id).toBe(w.t1);
			expect(updEv.data as TicketUpdatedEventData).toEqual({
				ticket_id: 1,
				state: "ready",
				update_id: promoted.body.update.id,
			});
		} finally {
			sse.close();
		}
	});

	test("explicit ticket id is human-only, rejects non-positive values, and rejects duplicates with 409", async () => {
		const w = await setupWorld();
		const first = await api<Ticket>(w.url, "/api/v1/tickets", "POST", bearer(w.humanToken), {
			id: 42,
			place_key: "/work/repo-t1",
			place_label: "Repo T1",
			title: "Imported",
			body: "From old db",
		});
		expect(first.status).toBe(201);
		expect(first.body.id).toBe(42);

		const dup = await api<ErrBody>(w.url, "/api/v1/tickets", "POST", bearer(w.humanToken), {
			id: 42,
			place_key: "/work/repo-t1",
			place_label: "Repo T1",
			title: "Duplicate",
			body: "Body",
		});
		expect(dup.status).toBe(409);

		const ctrlExplicit = await api<ErrBody>(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl1), {
			id: 43,
			place_key: "/work/repo-t1",
			place_label: "Repo T1",
			title: "Forbidden id",
			body: "Body",
		});
		expect(ctrlExplicit.status).toBe(403);

		const zero = await api<ErrBody>(w.url, "/api/v1/tickets", "POST", bearer(w.humanToken), {
			id: 0,
			place_key: "/work/repo-t1",
			place_label: "Repo T1",
			title: "Zero",
			body: "Body",
		});
		expect(zero.status).toBe(400);
	});

	test.each([
		["blank title", { title: "   " }],
		["multiline title", { title: "line1\nline2" }],
		["oversized title", { title: "x".repeat(121) }],
		["blank body", { body: "  " }],
		["oversized body", { body: "y".repeat(8001) }],
		["label with space", { labels: ["bad label"] }],
		["label with Kelvin sign", { labels: ["\u212a"] }],
		["more than 8 labels", { labels: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] }],
	])("creating a ticket rejects %s with 400", async (_label, patch) => {
		const w = await setupWorld();
		const r = await api<ErrBody>(w.url, "/api/v1/tickets", "POST", bearer(w.humanToken), {
			place_key: "/work/repo-t1",
			place_label: "Repo T1",
			title: "Valid title",
			body: "Valid body",
			...patch,
		});
		expect(r.status).toBe(400);
		expect(r.body.error).toBe("bad_request");
	});

	test("creating a ticket flattens a grandchild parent to the top parent and rejects cross-place, closed, or missing parents", async () => {
		const w = await setupWorld();
		const p1 = await mkTicket(w.url, w.ctrl1, { title: "Parent" });
		const child = await mkTicket(w.url, w.ctrl1, { title: "Child", parent: p1.id });
		const grandchild = await mkTicket(w.url, w.ctrl1, { title: "Grandchild", parent: child.id });
		expect(grandchild.parent).toBe(p1.id);

		const otherPlace = await mkTicket(w.url, w.ctrl2, {
			place_key: "/work/repo-t2",
			place_label: "Repo T2",
			title: "Other",
		});
		const closed = await mkTicket(w.url, w.ctrl1, { title: "Closed parent" });
		expect(
			(await postUpdate(w.url, w.ctrl1, closed.id, { state: "closed", text: "done", closed_as: "dropped" })).status,
		).toBe(201);

		for (const badParent of [otherPlace.id, closed.id, 9999]) {
			const r = await api<ErrBody>(w.url, "/api/v1/tickets", "POST", bearer(w.humanToken), {
				place_key: "/work/repo-t1",
				place_label: "Repo T1",
				title: "Bad parent",
				body: "Body",
				parent: badParent,
			});
			expect(r.status).toBe(400);
		}
	});

	test("queue ordering puts promoted ready tickets at the top and supports explicit re-ranking", async () => {
		const w = await setupWorld();
		const t1 = await mkTicket(w.url, w.ctrl1, { title: "First" });
		const t2 = await mkTicket(w.url, w.ctrl1, { title: "Second" });
		const t3 = await mkTicket(w.url, w.ctrl1, { title: "Third" });

		expect((await postUpdate(w.url, w.ctrl1, t1.id, { state: "ready", text: "promote 1" })).status).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, t2.id, { state: "ready", text: "promote 2" })).status).toBe(201);

		const afterPromote = await api<TicketListResponse>(w.url, "/api/v1/tickets", "GET", bearer(w.ctrl1));
		expect(afterPromote.status).toBe(200);
		expect(afterPromote.body.tickets.map(x => [x.ticket.id, x.ticket.rank])).toEqual([
			[t2.id, 1],
			[t1.id, 2],
			[t3.id, null],
		]);

		expect((await postUpdate(w.url, w.ctrl1, t1.id, { state: "ready", text: "move top", rank: 1 })).status).toBe(201);
		const afterRerank = await api<TicketListResponse>(w.url, "/api/v1/tickets", "GET", bearer(w.ctrl1));
		expect(afterRerank.body.tickets.map(x => [x.ticket.id, x.ticket.rank])).toEqual([
			[t1.id, 1],
			[t2.id, 2],
			[t3.id, null],
		]);
	});

	test("two pilots racing to claim a ready ticket produce one 201 winner and one 409 loser", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1, { title: "Race" });
		expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "ready" })).status).toBe(201);

		const [r1, r2] = await Promise.all([
			postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "pilot A claims" }),
			postUpdate(w.url, w.pilot1b, t.id, { state: "claimed", text: "pilot B claims" }),
		]);
		expect([r1.status, r2.status].sort()).toEqual([201, 409]);

		const winnerHolder = r1.status === 201 ? r1.body.ticket.holder : r2.body.ticket.holder;
		const view = await api<TicketView>(w.url, `/api/v1/tickets/${t.id}`, "GET", bearer(w.ctrl1));
		expect(view.body.ticket.state).toBe("claimed");
		expect(view.body.ticket.holder).toBe(winnerHolder);
		expect(view.body.updates.map(u => u.state)).toEqual(["new", "ready", "claimed"]);
		expect(view.body.updates.map(u => u.id)).toEqual([...view.body.updates.map(u => u.id)].sort((a, b) => a - b));
	});

	test("pilots cannot claim a new ticket or promote new to ready", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1, { title: "New only" });

		expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "claim" })).status).toBe(409);
		expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "ready", text: "promote" })).status).toBe(403);
	});

	test("held ticket cannot be moved by controller or another pilot, while same-state progress notes preserve holder", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1, { title: "Held" });
		await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "ready" });
		const claimed = await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "mine" });
		expect(claimed.status).toBe(201);
		const claimedAt = claimed.body.ticket.claimed_at;

		expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "bounce" })).status).toBe(409);
		expect((await postUpdate(w.url, w.pilot1b, t.id, { state: "claimed", text: "steal" })).status).toBe(409);
		expect((await postUpdate(w.url, w.pilot1b, t.id, { state: "blocked", text: "block" })).status).toBe(403);

		const noteByHolder = await postUpdate(w.url, w.pilot1a, t.id, {
			state: "claimed",
			text: "halfway",
			branch: "feat/x",
		});
		expect(noteByHolder.status).toBe(201);
		expect(noteByHolder.body.ticket.branch).toBe("feat/x");
		expect(noteByHolder.body.ticket.claimed_at).toBe(claimedAt);

		const noteByCtrl = await postUpdate(w.url, w.ctrl1, t.id, {
			state: "claimed",
			text: "keep scope tight",
		});
		expect(noteByCtrl.status).toBe(201);
		expect(noteByCtrl.body.ticket.holder).toBe(`${w.t1}/f1@term1`);
		expect(noteByCtrl.body.ticket.claimed_at).toBe(claimedAt);

		// Blocked ticket is also held: controller cannot bounce to ready (409), and unblock preserves claimed_at.
		expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "blocked", text: "waiting" })).status).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "bounce blocked" })).status).toBe(409);
		const unblocked = await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "back" });
		expect(unblocked.status).toBe(201);
		expect(unblocked.body.ticket.claimed_at).toBe(claimedAt);

		// Done clears holder and claimed_at; controller can return done -> ready (201) with rank.
		const done = await postUpdate(w.url, w.pilot1a, t.id, { state: "done", text: "finished" });
		expect(done.status).toBe(201);
		expect(done.body.ticket.holder).toBeNull();
		expect(done.body.ticket.claimed_at).toBeNull();
		const returned = await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "take back" });
		expect(returned.status).toBe(201);
		expect(returned.body.ticket).toMatchObject({ state: "ready", holder: null, rank: 1 });
	});

	test("same-flight session takeover, blocked/done/release transitions, open-child close guard, and terminal closed state", async () => {
		const w = await setupWorld();
		const parent = await mkTicket(w.url, w.ctrl1, { title: "Parent" });
		const child = await mkTicket(w.url, w.ctrl1, { title: "Child", parent: parent.id });
		await postUpdate(w.url, w.ctrl1, child.id, { state: "ready", text: "ready" });
		await postUpdate(w.url, w.pilot1a, child.id, { state: "claimed", text: "start" });

		// Same-flight second session takes over
		const takeover = await postUpdate(w.url, w.pilot1a2, child.id, { state: "claimed", text: "continuing" });
		expect(takeover.status).toBe(201);
		expect(takeover.body.ticket.holder).toBe(`${w.t1}/f1@term1b`);

		// blocked -> claimed -> done -> re-claim -> release -> claim -> done
		expect((await postUpdate(w.url, w.pilot1a2, child.id, { state: "blocked", text: "waiting" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a2, child.id, { state: "claimed", text: "unblocked" })).status).toBe(201);
		const done = await postUpdate(w.url, w.pilot1a2, child.id, {
			state: "done",
			text: "finished",
			pull: "https://example.com/pr/1",
		});
		expect(done.status).toBe(201);
		expect(done.body.ticket.state).toBe("done");
		expect(done.body.ticket.holder).toBeNull();
		expect(done.body.ticket.claimed_at).toBeNull();
		expect(done.body.ticket.pull).toBe("https://example.com/pr/1");
		expect((await postUpdate(w.url, w.pilot1b, child.id, { state: "done", text: "not mine" })).status).toBe(403);

		expect((await postUpdate(w.url, w.pilot1a2, child.id, { state: "claimed", text: "unassigned" })).status).toBe(409);
		expect(
			(
				await api(w.url, `/api/v1/tickets/${child.id}/assignment`, "PUT", bearer(w.ctrl1), {
					terminal_key: "term1b",
					text: "rework",
				})
			).status,
		).toBe(200);
		expect((await postUpdate(w.url, w.pilot1a2, child.id, { state: "claimed", text: "rework" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a2, child.id, { state: "blocked", text: "pause" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1b, child.id, { state: "blocked", text: "nope" })).status).toBe(403);
		expect((await postUpdate(w.url, w.pilot1b, child.id, { state: "claimed", text: "steal blocked" })).status).toBe(409);
		const released = await postUpdate(w.url, w.pilot1a2, child.id, { state: "ready", text: "letting go" });
		expect(released.status).toBe(201);
		expect(released.body.ticket.holder).toBeNull();
		expect(released.body.ticket.claimed_at).toBeNull();
		expect(released.body.ticket.rank).toBe(1);

		// Missing closed_as -> 400; closed_as on non-closed -> 400
		expect((await postUpdate(w.url, w.ctrl1, child.id, { state: "closed", text: "no reason" })).status).toBe(400);
		expect(
			(await postUpdate(w.url, w.ctrl1, child.id, { state: "ready", text: "bad", closed_as: "dropped" })).status,
		).toBe(400);

		// Open-child close guard on parent -> 409 mentioning child id
		const closeParentEarly = await postUpdate(w.url, w.ctrl1, parent.id, {
			state: "closed",
			text: "close parent",
			closed_as: "completed",
		});
		expect(closeParentEarly.status).toBe(409);
		expect(closeParentEarly.body.message).toContain(`#${child.id}`);

		// Close child then parent -> 201; further update on closed -> 409
		expect(
			(await postUpdate(w.url, w.ctrl1, child.id, { state: "closed", text: "done", closed_as: "merged" })).status,
		).toBe(201);
		expect(
			(await postUpdate(w.url, w.ctrl1, parent.id, { state: "closed", text: "done", closed_as: "completed" })).status,
		).toBe(201);
		expect(
			(await postUpdate(w.url, w.ctrl1, parent.id, { state: "closed", text: "again", closed_as: "completed" })).status,
		).toBe(409);
	});

	test("release-all releases both claimed and blocked tickets of a holder and skips done tickets", async () => {
		const w = await setupWorld();
		const t1 = await mkTicket(w.url, w.ctrl1, { title: "Claimed" });
		const t2 = await mkTicket(w.url, w.ctrl1, { title: "Blocked" });
		const t3 = await mkTicket(w.url, w.ctrl1, { title: "Done" });
		await postUpdate(w.url, w.ctrl1, t1.id, { state: "ready", text: "r" });
		await postUpdate(w.url, w.ctrl1, t2.id, { state: "ready", text: "r" });
		await postUpdate(w.url, w.ctrl1, t3.id, { state: "ready", text: "r" });
		await postUpdate(w.url, w.pilot1a, t1.id, { state: "claimed", text: "c" });
		await postUpdate(w.url, w.pilot1a, t2.id, { state: "claimed", text: "c" });
		await postUpdate(w.url, w.pilot1a, t2.id, { state: "blocked", text: "b" });
		await postUpdate(w.url, w.pilot1a, t3.id, { state: "claimed", text: "c" });
		await postUpdate(w.url, w.pilot1a, t3.id, { state: "done", text: "d" });

		const sse = await openSse(w.url, w.ctrl1, "ticket_updated");
		try {
			const res = await api<ReleaseAllTicketsResponse>(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
				holder: `${w.t1}/f1@term1`,
				reason: "session exited",
			});
			expect(res.status).toBe(200);
			expect(res.body.tickets.map(t => t.id)).toEqual([t1.id, t2.id]);
			expect(res.body.tickets.every(t => t.state === "ready" && t.holder === null && t.claimed_at === null)).toBe(true);
			expect(res.body.tickets.map(t => t.rank)).toEqual([3, 2]);

			const v1 = await api<TicketView>(w.url, `/api/v1/tickets/${t1.id}`, "GET", bearer(w.ctrl1));
			const v2 = await api<TicketView>(w.url, `/api/v1/tickets/${t2.id}`, "GET", bearer(w.ctrl1));
			expect(v1.body.updates.at(-1)?.state).toBe("ready");
			expect(v1.body.updates.at(-1)?.text).toBe("session exited");
			expect(v2.body.updates.at(-1)?.state).toBe("ready");
			expect(v2.body.updates.at(-1)?.text).toBe("session exited");

			const ev1 = await sse.nextEvent();
			const ev2 = await sse.nextEvent();
			expect([ev1.type, ev2.type]).toEqual(["ticket_updated", "ticket_updated"]);
			expect([ev1.tower_id, ev2.tower_id]).toEqual([w.t1, w.t1]);
			expect([ev1.data as TicketUpdatedEventData, ev2.data as TicketUpdatedEventData]).toEqual([
				{ ticket_id: t1.id, state: "ready", update_id: v1.body.updates.at(-1)!.id },
				{ ticket_id: t2.id, state: "ready", update_id: v2.body.updates.at(-1)!.id },
			]);
		} finally {
			sse.close();
		}
	});

	test("release-all rejects another tower whose ID shares a prefix and releases only its own holder", async () => {
		const s = await startServer();
		const tA = await mkTower(s.url, s.humanToken, "/work/demo-a");
		const tABOrig = await mkTower(s.url, s.humanToken, "/work/demo-ab");
		const tAB = `${tA}x`;
		const db = new Database(path.join(s.home, "airport.db"));
		try {
			db.exec("PRAGMA foreign_keys = OFF;");
			db.query("UPDATE controller_state SET tower_id = ?1 WHERE tower_id = ?2").run(tAB, tABOrig);
			db.query("UPDATE towers SET id = ?1 WHERE id = ?2").run(tAB, tABOrig);
		} finally {
			db.close();
		}
		const ctrlA = await mintToken(s.url, s.humanToken, {
			role: "controller",
			tower_id: tA,
			terminal_key: "ctrl-a",
		});
		const pilotA = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: tA,
			flight_id: "f1",
			terminal_key: "p",
		});
		const pilotAB = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: tAB,
			flight_id: "f1",
			terminal_key: "p",
		});

		const ticketA = await mkTicket(s.url, ctrlA, { place_key: "/work/demo-a", place_label: "Demo A", title: "Tower a work" });
		const ticketAB = await mkTicket(s.url, s.humanToken, { place_key: "/work/demo-ab", place_label: "Demo AB", title: "Tower ab work" });
		await postUpdate(s.url, ctrlA, ticketA.id, { state: "ready", text: "ready" });
		await postUpdate(s.url, s.humanToken, ticketAB.id, { state: "ready", text: "ready" });
		await postUpdate(s.url, pilotA, ticketA.id, { state: "claimed", text: "claim a" });
		await postUpdate(s.url, pilotAB, ticketAB.id, { state: "claimed", text: "claim ab" });

		const crossRes = await api<ReleaseAllTicketsResponse & ErrBody>(
			s.url,
			"/api/v1/tickets/release-all",
			"POST",
			bearer(ctrlA),
			{ holder: `${tAB}/f1@p`, reason: "cross-tower release" },
		);
		expect(crossRes.status).toBe(403);

		const afterCrossA = await api<TicketView>(s.url, `/api/v1/tickets/${ticketA.id}`, "GET", bearer(ctrlA));
		const afterCrossAB = await api<TicketView>(s.url, `/api/v1/tickets/${ticketAB.id}`, "GET", bearer(ctrlA));
		expect(afterCrossA.body.ticket.state).toBe("claimed");
		expect(afterCrossA.body.ticket.holder).toBe(`${tA}/f1@p`);
		expect(afterCrossAB.body.ticket.state).toBe("claimed");
		expect(afterCrossAB.body.ticket.holder).toBe(`${tAB}/f1@p`);

		const ownRes = await api<ReleaseAllTicketsResponse>(
			s.url,
			"/api/v1/tickets/release-all",
			"POST",
			bearer(ctrlA),
			{ holder: `${tA}/f1@p`, reason: "own release" },
		);
		expect(ownRes.status).toBe(200);
		expect(ownRes.body.tickets.map(t => t.id)).toEqual([ticketA.id]);
		expect(ownRes.body.tickets[0]?.state).toBe("ready");
		expect(ownRes.body.tickets[0]?.holder).toBeNull();

		const afterOwnA = await api<TicketView>(s.url, `/api/v1/tickets/${ticketA.id}`, "GET", bearer(ctrlA));
		const afterOwnAB = await api<TicketView>(s.url, `/api/v1/tickets/${ticketAB.id}`, "GET", bearer(ctrlA));
		expect(afterOwnA.body.ticket.state).toBe("ready");
		expect(afterOwnA.body.ticket.holder).toBeNull();
		expect(afterOwnAB.body.ticket.state).toBe("claimed");
		expect(afterOwnAB.body.ticket.holder).toBe(`${tAB}/f1@p`);
	});

	test("places endpoint returns newest label overall and earliest label per filed_by", async () => {
		const w = await setupWorld();
		await mkTicket(w.url, w.humanToken, { place_key: "/work/repo-t1", place_label: "Old Label", title: "A" });
		await mkTicket(w.url, w.humanToken, { place_key: "/work/repo-t1", place_label: "New Label", title: "B" });
		await mkTicket(w.url, w.ctrl1, { place_key: "/work/repo-t1", place_label: "Newest", title: "C" });

		const all = await api<TicketPlaceListResponse>(w.url, "/api/v1/tickets/places", "GET", bearer(w.humanToken));
		expect(all.status).toBe(200);
		expect(all.body.places).toEqual([{ key: "/work/repo-t1", label: "Newest" }]);

		const byHuman = await api<TicketPlaceListResponse>(
			w.url,
			"/api/v1/tickets/places?filed_by=human",
			"GET",
			bearer(w.humanToken),
		);
		expect(byHuman.status).toBe(200);
		expect(byHuman.body.places).toEqual([{ key: "/work/repo-t1", label: "Old Label" }]);
	});

	test("lifecycle role matrix enforces 401 unauthenticated and 403 cross-tower / pilot restrictions", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1, { title: "Scoped" });

		for (const [method, route] of [
			["GET", "/api/v1/tickets"],
			["POST", "/api/v1/tickets"],
			["GET", "/api/v1/tickets/places"],
			["GET", `/api/v1/tickets/${t.id}`],
			["POST", `/api/v1/tickets/${t.id}/updates`],
			["POST", "/api/v1/tickets/release-all"],
		] as const) {
			expect((await api(w.url, route, method)).status, `401 ${method} ${route}`).toBe(401);
		}
		// Reading any ticket by id is allowed for controllers and pilots (for cross-place waits_for).
		expect((await api(w.url, `/api/v1/tickets/${t.id}`, "GET", bearer(w.ctrl2))).status).toBe(200);
		expect((await api(w.url, `/api/v1/tickets/${t.id}`, "GET", bearer(w.pilot2))).status).toBe(200);
		// Pilots are still refused cross-place writes and cross-tower list; controllers are refused cross-tower list.
		expect((await postUpdate(w.url, w.pilot2, t.id, { state: "claimed", text: "cross" })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets?tower_id=${w.t1}`, "GET", bearer(w.ctrl2))).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets?tower_id=${w.t1}`, "GET", bearer(w.pilot2))).status).toBe(403);
		expect(
			(
				await api(w.url, "/api/v1/tickets", "POST", bearer(w.pilot1a), {
					id: 99,
					place_key: "/work/repo-t1",
					place_label: "Repo T1",
					title: "Pilot explicit id",
					body: "No",
				})
			).status,
		).toBe(403);
		expect(
			(await postUpdate(w.url, w.pilot1a, t.id, { state: "closed", text: "nope", closed_as: "dropped" })).status,
		).toBe(403);
		expect(
			(
				await api(w.url, "/api/v1/tickets", "POST", bearer(w.pilot1a), {
					place_key: "/work/repo-t1",
					place_label: "Repo T1",
					title: "Pilot own place",
					body: "Allowed",
				})
			).status,
		).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "new", text: "pilot same-state new" })).status).toBe(403);
		expect(
			(
				await api(w.url, "/api/v1/tickets", "POST", bearer(w.pilot2), {
					place_key: "/work/repo-t1",
					place_label: "Repo T1",
					title: "Pilot cross-place",
					body: "No",
				})
			).status,
		).toBe(403);
		expect(
			(
				await api(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl2), {
					place_key: "/work/repo-t1",
					place_label: "Repo T1",
					title: "Controller files in another place",
					body: "Allowed",
				})
			).status,
		).toBe(201);
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.pilot1a), {
					holder: `${w.t1}/f1@term1`,
					reason: "nope",
				})
			).status,
		).toBe(403);
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl2), {
					holder: `${w.t1}/f1@term1`,
					reason: "cross tower",
				})
			).status,
		).toBe(403);
		expect(
			(
				await api(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl2), {
					place_key: "/work/repo-t2",
					place_label: "Repo T2",
					title: "Cross waits_for",
					body: "Allowed",
					waits_for: [t.id],
				})
			).status,
		).toBe(201);
	});

	test("release-all keeps an assignment to another terminal and clears one to the released holder's own terminal", async () => {
		const w = await setupWorld();
		const fileTicket = async (title: string): Promise<Ticket> => {
			const res = await api<Ticket>(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl1), {
				place_key: "/work/repo-t1",
				place_label: "Repo T1",
				title,
				body: "Body",
			});
			expect(res.status).toBe(201);
			return res.body;
		};

		// Ticket 1: claimed by ended session pilot1a (term1), then reassigned to pilot1b (term2) before release-all.
		const tReassigned = await fileTicket("Reassigned while ended");
		expect((await postUpdate(w.url, w.ctrl1, tReassigned.id, { state: "ready", text: "go" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a, tReassigned.id, { state: "claimed", text: "start" })).status).toBe(201);

		const assignRes = await api<{ recorded: boolean; ticket: Ticket }>(
			w.url,
			`/api/v1/tickets/${tReassigned.id}/assignment`,
			"PUT",
			bearer(w.ctrl1),
			{
				terminal_key: "term2",
				seen_holder: `${w.t1}/f1@term1`,
				text: "take over from ended session",
			},
		);
		expect(assignRes.status).toBe(200);
		expect(assignRes.body.recorded).toBe(true);

		// Ticket 2: claimed by pilot1a (term1), then assigned to term1 itself so assigned_to is set before release-all.
		const tOwn = await fileTicket("Assigned to own terminal");
		expect((await postUpdate(w.url, w.ctrl1, tOwn.id, { state: "ready", text: "go" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a, tOwn.id, { state: "claimed", text: "start" })).status).toBe(201);
		const assignOwn = await api<{ recorded: boolean; ticket: Ticket }>(
			w.url,
			`/api/v1/tickets/${tOwn.id}/assignment`,
			"PUT",
			bearer(w.ctrl1),
			{ terminal_key: "term1" },
		);
		expect(assignOwn.status).toBe(200);
		expect(assignOwn.body.ticket.assigned_to).toBe("term1");
		// Release everything held by t1/f1@term1.
		const relRes = await api<{ tickets: Ticket[] }>(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
			holder: `${w.t1}/f1@term1`,
			reason: "session ended",
		});
		expect(relRes.status).toBe(200);
		expect(relRes.body.tickets.find(t => t.id === tReassigned.id)?.assigned_to).toBe("term2");
		expect(relRes.body.tickets.find(t => t.id === tOwn.id)?.assigned_to).toBeNull();

		// Second flight (pilot1b on term2) can claim the reassigned ticket.
		const claimRes = await postUpdate(w.url, w.pilot1b, tReassigned.id, { state: "claimed", text: "taking over" });
		expect(claimRes.status).toBe(201);
		expect(claimRes.body.ticket.holder).toBe(`${w.t1}/f2@term2`);
	});

	test("updates and list_tickets record explicit kind for all 12 kinds without previous_state", async () => {
		const w = await setupWorld();
		const getListed = async (id: number) => {
			const res = await api<{
				tickets: Array<{
					ticket: Ticket;
					latest_update: { state: string; kind: string; author: string; text: string; at: number } | null;
					previous_state?: unknown;
				}>;
			}>(w.url, "/api/v1/tickets", "GET", bearer(w.ctrl1));
			expect(res.status).toBe(200);
			const row = res.body.tickets.find(t => t.ticket.id === id);
			expect(row).toBeDefined();
			expect("previous_state" in row!).toBe(false);
			return row!;
		};

		const t = await mkTicket(w.url, w.ctrl1, { title: "All 12 kinds" });
		expect((await getListed(t.id)).latest_update?.kind).toBe("filed");

		const post = async (tok: string, body: Record<string, unknown>, expectedKind: TicketUpdateKind) => {
			const res = await postUpdate(w.url, tok, t.id, body);
			expect(res.status).toBe(201);
			expect(res.body.update.kind).toBe(expectedKind);
			expect((await getListed(t.id)).latest_update?.kind).toBe(expectedKind);
		};
		const releaseAll = async (tok: string, reason: string) => {
			await post(w.pilot1a, { state: "claimed", text: "" }, "claim");
			expect((await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(tok), { holder: `${w.t1}/f1@term1`, reason })).status).toBe(200);
			expect((await getListed(t.id)).latest_update?.kind).toBe("release_session_end");
		};

		await post(w.ctrl1, { state: "new", text: "clarify" }, "note");
		await post(w.ctrl1, { state: "ready", text: "" }, "promote");
		await post(w.ctrl1, { state: "ready", rank: 1, text: "" }, "rerank");
		await post(w.ctrl1, { state: "ready", text: "context" }, "note");
		await post(w.pilot1a, { state: "claimed", text: "" }, "claim");
		await post(w.pilot1a, { state: "claimed", text: "progress" }, "note");
		await post(w.pilot1a2, { state: "claimed", text: "taking over" }, "takeover");
		await post(w.pilot1a2, { state: "claimed", text: "note right after takeover" }, "note");
		await post(w.pilot1a2, { state: "blocked", text: "waiting" }, "block");
		await post(w.pilot1a2, { state: "claimed", text: "resumed" }, "claim");
		await post(w.pilot1a2, { state: "blocked", text: "waiting again" }, "block");
		await post(w.pilot1a, { state: "claimed", text: "takeover blocked" }, "takeover");
		await post(w.pilot1a, { state: "done", text: "finished" }, "done");
		await post(w.ctrl1, { state: "ready", text: "reopen" }, "return");
		await post(w.pilot1a, { state: "claimed", text: "" }, "claim");
		await post(w.pilot1a, { state: "ready", text: "letting go" }, "release");
		await releaseAll(w.ctrl1, "session ended");
		await releaseAll(w.humanToken, "closed flight manually");
		await post(w.ctrl1, { state: "closed", closed_as: "completed", text: "" }, "close");
	});

	test("closing a held ticket succeeds for the holding tower's controller and any human, and is refused for another tower's controller", async () => {
		const w = await setupWorld();
		// Create a third tower t1b in its own place whose controller still cannot close a ticket held by t1.
		const t1bRes = await api<{ id: string }>(w.url, "/api/v1/towers", "POST", bearer(w.humanToken), {
			place_key: "/work/repo-t1b",
			repo_label: "Repo T1B",
			place_path: "/tmp/t1b",
		});
		expect(t1bRes.status).toBe(201);
		const t1b = t1bRes.body.id;
		const ctrl1b = await mintToken(w.url, w.humanToken, {
			role: "controller",
			tower_id: t1b,
			terminal_key: "ctrl1b",
		});

		const mkHeld = async (title: string, state: "claimed" | "blocked") => {
			const t = await mkTicket(w.url, w.ctrl1, { title });
			expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "ready" })).status).toBe(201);
			expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "claim" })).status).toBe(201);
			if (state === "blocked") {
				expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "blocked", text: "wait" })).status).toBe(201);
			}
			return t;
		};

		// Another tower's controller is refused (403) on both claimed and blocked tickets.
		const tClaimed = await mkHeld("Claimed by t1", "claimed");
		expect(
			(await postUpdate(w.url, ctrl1b, tClaimed.id, { state: "closed", text: "cross", closed_as: "dropped" })).status,
		).toBe(403);
		// Own tower's controller closes the claimed ticket.
		const closedClaimed = await postUpdate(w.url, w.ctrl1, tClaimed.id, {
			state: "closed",
			text: "merged",
			closed_as: "merged",
		});
		expect(closedClaimed.status).toBe(201);
		expect(closedClaimed.body.ticket.state).toBe("closed");

		// Own tower's controller closes a blocked ticket; another tower's controller is refused first.
		const tBlocked = await mkHeld("Blocked by t1", "blocked");
		expect(
			(await postUpdate(w.url, ctrl1b, tBlocked.id, { state: "closed", text: "cross", closed_as: "dropped" })).status,
		).toBe(403);
		const closedBlocked = await postUpdate(w.url, w.ctrl1, tBlocked.id, {
			state: "closed",
			text: "done",
			closed_as: "completed",
		});
		expect(closedBlocked.status).toBe(201);
		expect(closedBlocked.body.ticket.state).toBe("closed");

		// Human can close any tower's held ticket.
		const tHuman = await mkHeld("Human closes held", "claimed");
		const closedByHuman = await postUpdate(w.url, w.humanToken, tHuman.id, {
			state: "closed",
			text: "dropped by human",
			closed_as: "dropped",
		});
		expect(closedByHuman.status).toBe(201);

		// A controller closing a ticket it holds itself also succeeds.
		const tSelf = await mkTicket(w.url, w.ctrl1, { title: "Held by ctrl1 itself" });
		expect((await postUpdate(w.url, w.ctrl1, tSelf.id, { state: "ready", text: "ready" })).status).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, tSelf.id, { state: "claimed", text: "self" })).status).toBe(201);
		const closedSelf = await postUpdate(w.url, w.ctrl1, tSelf.id, {
			state: "closed",
			text: "done",
			closed_as: "completed",
		});
		expect(closedSelf.status).toBe(201);
		expect(closedSelf.body.ticket.state).toBe("closed");
		expect(closedByHuman.body.ticket.state).toBe("closed");

		// A human-held ticket cannot be closed by a controller (409), only by a human.
		const tHumanHeld = await mkTicket(w.url, w.humanToken, { title: "Held by human" });
		expect((await postUpdate(w.url, w.humanToken, tHumanHeld.id, { state: "ready", text: "ready" })).status).toBe(201);
		expect((await postUpdate(w.url, w.humanToken, tHumanHeld.id, { state: "claimed", text: "mine" })).status).toBe(201);
		expect(
			(await postUpdate(w.url, w.ctrl1, tHumanHeld.id, { state: "closed", text: "nope", closed_as: "dropped" })).status,
		).toBe(409);
		expect(
			(await postUpdate(w.url, w.humanToken, tHumanHeld.id, { state: "closed", text: "done", closed_as: "completed" })).status,
		).toBe(201);
	});

	test("done and close clear holder, claimed_at, and assigned_to; pilot claims done only when assigned, while controller/human may note, assign, return, or close", async () => {
		const w = await setupWorld();
		const t1 = await mkTicket(w.url, w.ctrl1, { title: "Done lifecycle" });
		await postUpdate(w.url, w.ctrl1, t1.id, { state: "ready", text: "ready" });
		await postUpdate(w.url, w.pilot1a, t1.id, { state: "claimed", text: "start" });
		const preDoneAssign = await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl1), {
			terminal_key: "term1b",
			seen_holder: `${w.t1}/f1@term1`,
			text: "handover",
		});
		expect(preDoneAssign.status).toBe(200);
		expect(preDoneAssign.body).toMatchObject({ recorded: true, ticket: { assigned_to: "term1b" } });

		const done = await postUpdate(w.url, w.pilot1a, t1.id, { state: "done", text: "shipped" });
		expect(done.status).toBe(201);
		expect(done.body.ticket).toMatchObject({
			state: "done",
			holder: null,
			claimed_at: null,
			assigned_to: null,
		});

		// Pilot writes nothing on a done ticket except claiming when assigned to its flight (and prior assignment was cleared).
		expect((await postUpdate(w.url, w.pilot1a, t1.id, { state: "done", text: "afterthought" })).status).toBe(403);
		expect((await postUpdate(w.url, w.pilot1b, t1.id, { state: "done", text: "other note" })).status).toBe(403);
		expect((await postUpdate(w.url, w.pilot1a, t1.id, { state: "ready", text: "release done" })).status).toBe(403);
		expect((await postUpdate(w.url, w.pilot1a, t1.id, { state: "claimed", text: "self reclaim" })).status).toBe(409);
		expect((await postUpdate(w.url, w.pilot1a2, t1.id, { state: "claimed", text: "stale assign" })).status).toBe(409);
		expect((await postUpdate(w.url, w.pilot1b, t1.id, { state: "claimed", text: "other claim" })).status).toBe(409);

		// Controller and human may note on a done ticket.
		expect((await postUpdate(w.url, w.ctrl1, t1.id, { state: "done", text: "controller note" })).status).toBe(201);
		expect((await postUpdate(w.url, w.humanToken, t1.id, { state: "done", text: "human note" })).status).toBe(201);

		// Controller assigns done ticket to another flight without closing pilot1a; assigned pilot claims it.
		const assigned = await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl1), {
			terminal_key: "term2",
			text: "follow-up",
		});
		expect(assigned.status).toBe(200);
		expect((await postUpdate(w.url, w.pilot1a, t1.id, { state: "claimed", text: "wrong flight" })).status).toBe(409);
		const claimed = await postUpdate(w.url, w.pilot1b, t1.id, { state: "claimed", text: "taking over" });
		expect(claimed.status).toBe(201);
		expect(claimed.body.ticket.holder).toBe(`${w.t1}/f2@term2`);
		expect(claimed.body.ticket.assigned_to).toBeNull();

		// Human may return a done ticket to ready.
		expect((await postUpdate(w.url, w.pilot1b, t1.id, { state: "done", text: "done again" })).status).toBe(201);
		const humanReturned = await postUpdate(w.url, w.humanToken, t1.id, { state: "ready", text: "requeue" });
		expect(humanReturned.status).toBe(201);
		expect(humanReturned.body.ticket).toMatchObject({ state: "ready", holder: null });
		expect((await postUpdate(w.url, w.pilot1b, t1.id, { state: "claimed", text: "reclaim" })).status).toBe(201);

		// Closing a claimed ticket clears holder, claimed_at, and assigned_to.
		const preCloseAssign = await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl1), {
			terminal_key: "term1",
			seen_holder: `${w.t1}/f2@term2`,
			text: "queued handover",
		});
		expect(preCloseAssign.status).toBe(200);
		expect(preCloseAssign.body).toMatchObject({ recorded: true, ticket: { assigned_to: "term1" } });
		const closed = await postUpdate(w.url, w.ctrl1, t1.id, {
			state: "closed",
			text: "merged",
			closed_as: "merged",
		});
		expect(closed.status).toBe(201);
		expect(closed.body.ticket).toMatchObject({
			state: "closed",
			holder: null,
			claimed_at: null,
			assigned_to: null,
		});
	});

	test.each([
		["promote new->ready", "new", "ctrl", "ready", undefined, undefined, 201],
		["claim ready->claimed", "ready", "pilot", "claimed", undefined, undefined, 201],
		["unblock blocked->claimed", "blocked", "pilot", "claimed", undefined, undefined, 201],
		["claim assigned done->claimed", "done_assigned", "pilot", "claimed", undefined, undefined, 201],
		["close claimed->closed", "claimed", "ctrl", "closed", "merged", undefined, 201],
		["re-rank ready->ready with rank", "ready", "ctrl", "ready", undefined, 1, 201],
		["return done->ready by controller", "done", "ctrl", "ready", undefined, undefined, 201],
		["same-state note on ready without rank", "ready", "ctrl", "ready", undefined, undefined, 400],
		["same-state note on claimed by controller", "claimed", "ctrl", "claimed", undefined, undefined, 400],
		["same-state note on blocked", "blocked", "pilot", "blocked", undefined, undefined, 400],
		["same-state note on done", "done", "ctrl", "done", undefined, undefined, 400],
		["block claimed->blocked", "claimed", "pilot", "blocked", undefined, undefined, 400],
		["done claimed->done", "claimed", "pilot", "done", undefined, undefined, 400],
		["release claimed->ready by pilot", "claimed", "pilot", "ready", undefined, undefined, 400],
	] as const)(
		"empty update text on %s returns %d",
		async (_label, startState, callerKind, nextState, closedAs, rank, expectedStatus) => {
			const w = await setupWorld();
			const t = await mkTicket(w.url, w.ctrl1, { title: "Empty text test" });
			if (startState !== "new") {
				expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "" })).status).toBe(201);
			}
			if (startState === "claimed" || startState === "blocked" || startState === "done" || startState === "done_assigned") {
				expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "" })).status).toBe(201);
			}
			if (startState === "blocked") {
				expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "blocked", text: "waiting" })).status).toBe(201);
			}
			if (startState === "done" || startState === "done_assigned") {
				expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "done", text: "finished" })).status).toBe(201);
			}
			if (startState === "done_assigned") {
				expect(
					(await api(w.url, `/api/v1/tickets/${t.id}/assignment`, "PUT", bearer(w.ctrl1), { terminal_key: "term1" })).status,
				).toBe(200);
			}
			const tok = callerKind === "ctrl" ? w.ctrl1 : w.pilot1a;
			const res = await postUpdate(w.url, tok, t.id, {
				state: nextState,
				text: "   ",
				...(closedAs ? { closed_as: closedAs } : {}),
				...(rank !== undefined ? { rank } : {}),
			});
			expect(res.status).toBe(expectedStatus);
			if (expectedStatus === 201) {
				expect(res.body.update.text).toBe("");
			}
		},
	);

	test("exact-holder claimed->claimed with empty text is a no-op that returns the ticket without writing an update", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1, { title: "No-op reclaim" });
		await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "" });
		const claimed = await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "first claim" });
		expect(claimed.status).toBe(201);
		const before = await api<{ ticket: typeof claimed.body.ticket; updates: unknown[] }>(w.url, `/api/v1/tickets/${t.id}`, "GET", bearer(w.ctrl1));
		expect(before.status).toBe(200);

		const noop = await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "  " });
		expect(noop.status).toBe(201);
		expect(noop.body.ticket).toEqual(before.body.ticket);
		expect(noop.body.update.id).toBe(claimed.body.update.id);

		const after = await api<{ ticket: typeof claimed.body.ticket; updates: unknown[] }>(w.url, `/api/v1/tickets/${t.id}`, "GET", bearer(w.ctrl1));
		expect(after.body.ticket).toEqual(before.body.ticket);
		expect(after.body.updates).toHaveLength(before.body.updates.length);

		// Carrying a branch with empty text is not silently dropped (refused 400).
		const withBranch = await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: " ", branch: "feat/x" });
		expect(withBranch.status).toBe(400);

		// Another terminal of the same flight claiming with empty text is a real takeover, not a no-op.
		const takeover = await postUpdate(w.url, w.pilot1a2, t.id, { state: "claimed", text: "  " });
		expect(takeover.status).toBe(201);
		expect(takeover.body.ticket.holder).toBe(`${w.t1}/f1@term1b`);
		expect(takeover.body.update.id).not.toBe(claimed.body.update.id);
	});

	test("blocked->done clears holder, claimed_at, and assigned_to, and list_tickets returns done_by ignoring controller notes", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1, { title: "Blocked to done" });
		await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "" });
		await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "" });
		await postUpdate(w.url, w.pilot1a, t.id, { state: "blocked", text: "waiting" });
		const preAssign = await api(w.url, `/api/v1/tickets/${t.id}/assignment`, "PUT", bearer(w.ctrl1), {
			terminal_key: "term1b",
			seen_holder: `${w.t1}/f1@term1`,
		});
		expect(preAssign.status).toBe(200);
		expect(preAssign.body).toMatchObject({ recorded: true, ticket: { assigned_to: "term1b" } });

		const done = await postUpdate(w.url, w.pilot1a, t.id, { state: "done", text: "resolved" });
		expect(done.status).toBe(201);
		expect(done.body.ticket).toMatchObject({ state: "done", holder: null, claimed_at: null, assigned_to: null });
		await postUpdate(w.url, w.ctrl1, t.id, { state: "done", text: "controller review note" });

		const listed = await api<TicketListResponse>(w.url, "/api/v1/tickets", "GET", bearer(w.ctrl1));
		expect(listed.status).toBe(200);
		expect(listed.body.tickets.find(item => item.ticket.id === t.id)?.done_by).toBe(`${w.t1}/f1@term1`);
	});

	test("update text rejects more than 8000 characters with 400", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1, { title: "Long update text" });
		expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "x".repeat(8001) })).status).toBe(400);
		expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "x".repeat(8000) })).status).toBe(201);
	});

	test("ticket_links stores multiple pull requests and branches, projects latest of each kind, and preserves links across release-all", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1, { title: "Multi-link ticket" });
		await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "" });
		const claim1 = await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "start", branch: "feat/a" });
		const note1 = await postUpdate(w.url, w.pilot1a, t.id, { text: "switching", branch: "feat/b" });
		const done1 = await postUpdate(w.url, w.pilot1a, t.id, {
			state: "done",
			text: "first pr",
			branch: "feat/a",
			pull: "https://example.test/pull/1",
		});
		expect(done1.status).toBe(201);
		expect(done1.body.ticket.branch).toBe("feat/a");
		expect(done1.body.ticket.pull).toBe("https://example.test/pull/1");
		expect(done1.body.update.state).toBe("done");
		expect("branch" in done1.body.update).toBe(false);
		expect("pull" in done1.body.update).toBe(false);

		await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "reopen" });
		await postUpdate(w.url, w.pilot1b, t.id, { state: "claimed", text: "follow-up" });
		const done2 = await postUpdate(w.url, w.pilot1b, t.id, {
			state: "done",
			text: "second pr",
			branch: "feat/two",
			pull: "https://example.test/pull/2",
		});
		expect(done2.status).toBe(201);
		expect(done2.body.ticket.branch).toBe("feat/two");
		expect(done2.body.ticket.pull).toBe("https://example.test/pull/2");

		const view = await api<TicketView>(w.url, `/api/v1/tickets/${t.id}`, "GET", bearer(w.ctrl1));
		expect(view.status).toBe(200);
		expect(view.body.links.map(l => [l.kind, l.value, l.author, l.update_id])).toEqual([
			["branch", "feat/a", `${w.t1}/f1@term1`, claim1.body.update.id],
			["branch", "feat/b", `${w.t1}/f1@term1`, note1.body.update.id],
			["branch", "feat/a", `${w.t1}/f1@term1`, done1.body.update.id],
			["pull", "https://example.test/pull/1", `${w.t1}/f1@term1`, done1.body.update.id],
			["branch", "feat/two", `${w.t1}/f2@term2`, done2.body.update.id],
			["pull", "https://example.test/pull/2", `${w.t1}/f2@term2`, done2.body.update.id],
		]);
		expect(view.body.links.map(l => l.id)).toEqual([...view.body.links.map(l => l.id)].sort((a, b) => a - b));

		const listed = await api<TicketListResponse>(w.url, "/api/v1/tickets", "GET", bearer(w.ctrl1));
		const row = listed.body.tickets.find(item => item.ticket.id === t.id)!;
		expect(row.ticket.branch).toBe("feat/two");
		expect(row.ticket.pull).toBe("https://example.test/pull/2");

		// release-all preserves existing links without adding duplicate rows.
		await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "back to queue" });
		await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "" });
		const linkCountBefore = (await api<TicketView>(w.url, `/api/v1/tickets/${t.id}`, "GET", bearer(w.ctrl1))).body.links.length;
		const relAll = await api<ReleaseAllTicketsResponse>(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
			holder: `${w.t1}/f1@term1`,
			reason: "session ended",
		});
		expect(relAll.status).toBe(200);
		expect(relAll.body.tickets[0]!.branch).toBe("feat/two");
		const afterRel = await api<TicketView>(w.url, `/api/v1/tickets/${t.id}`, "GET", bearer(w.ctrl1));
		expect(afterRel.body.links.length).toBe(linkCountBefore);
		expect(afterRel.body.updates.at(-1)!.kind).toBe("release_session_end");
		expect(afterRel.body.updates.at(-1)!.state).toBe("ready");
	});

	test("notes with omitted, null, or same state store kind='note' and state=null, and validate optional-state edge cases", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1, { title: "Note state separation" });
		await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "" });

		// Pilot cannot note on a ready ticket with omitted state (403); rank requires explicit state='ready' (400).
		expect((await postUpdate(w.url, w.pilot1a, t.id, { text: "pilot note" })).status).toBe(403);
		expect((await postUpdate(w.url, w.ctrl1, t.id, { text: "bad rank", rank: 1 })).status).toBe(400);
		expect((await postUpdate(w.url, w.ctrl1, t.id, { text: "bad close", closed_as: "dropped" })).status).toBe(400);

		await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "" });

		// Omitted state with empty text on claimed returns 400 (not ClaimNoOp).
		expect((await postUpdate(w.url, w.pilot1a, t.id, { text: "" })).status).toBe(400);
		// Invalid branch/pull return 400; whitespace-only branch/pull are ignored (0 links).
		expect((await postUpdate(w.url, w.pilot1a, t.id, { text: "long branch", branch: "a".repeat(301) })).status).toBe(400);
		expect((await postUpdate(w.url, w.pilot1a, t.id, { text: "multiline pull", pull: "https://example.test/pull/1\nline2" })).status).toBe(400);

		const omitted = await postUpdate(w.url, w.pilot1a, t.id, { text: "omitted state", branch: "   ", pull: "" });
		expect(omitted.status).toBe(201);
		expect(omitted.body.update.kind).toBe("note");
		expect(omitted.body.update.state).toBeNull();

		const explicitNull = await postUpdate(w.url, w.pilot1a, t.id, { state: null, text: "null state" });
		expect(explicitNull.status).toBe(201);
		expect(explicitNull.body.update.kind).toBe("note");
		expect(explicitNull.body.update.state).toBeNull();

		const sameState = await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "same state" });
		expect(sameState.status).toBe(201);
		expect(sameState.body.update.kind).toBe("note");
		expect(sameState.body.update.state).toBeNull();

		const viewBeforeTakeover = await api<TicketView>(w.url, `/api/v1/tickets/${t.id}`, "GET", bearer(w.ctrl1));
		expect(viewBeforeTakeover.body.links).toEqual([]);

		// Same-flight second session noting with omitted state keeps existing takeover behaviour.
		const takeover = await postUpdate(w.url, w.pilot1a2, t.id, { text: "second terminal" });
		expect(takeover.status).toBe(201);
		expect(takeover.body.update.kind).toBe("takeover");
		expect(takeover.body.update.state).toBe("claimed");

		await postUpdate(w.url, w.ctrl1, t.id, { state: "closed", closed_as: "dropped", text: "" });
		expect((await postUpdate(w.url, w.ctrl1, t.id, { text: "after close" })).status).toBe(409);
	});
});
