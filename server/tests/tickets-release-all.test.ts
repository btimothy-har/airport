import { Database } from "bun:sqlite";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { api, bearer, createTicketHarness, flightId, mintToken, mkFlight, mkTicket, mkTower, openSse, postUpdate, setFlightTerminal } from "./tickets-fixture.ts";

type ErrBody = components["schemas"]["ErrorResponse"];
type ReleaseAllTicketsResponse = components["schemas"]["ReleaseAllTicketsResponse"];
type Ticket = components["schemas"]["Ticket"];
type TicketUpdatedEventData = components["schemas"]["TicketUpdatedEventData"];
type TicketView = components["schemas"]["TicketView"];

const { startServer, setupWorld, cleanup } = createTicketHarness("airport-tickets-rel-");
afterEach(cleanup);

describe("tickets release-all and lifecycle role matrix", () => {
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
			const f1Id = await flightId(w.url, w.ctrl1, w.t1, "f1");
			const res = await api<ReleaseAllTicketsResponse>(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
				flight_id: f1Id,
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
			db.query("UPDATE agents SET tower_id = ?1 WHERE tower_id = ?2").run(tAB, tABOrig);
			db.query("UPDATE tower_state SET tower_id = ?1 WHERE tower_id = ?2").run(tAB, tABOrig);
			db.query("UPDATE towers SET id = ?1 WHERE id = ?2").run(tAB, tABOrig);
		} finally {
			db.close();
		}
		const ctrlA = await mintToken(s.url, s.humanToken, {
			role: "controller",
			tower_id: tA,
			terminal_key: "ctrl-a",
		});
		const fA = await mkFlight(s.url, s.humanToken, tA, "f1", "p", "/work/demo-a");
		const fAB = await mkFlight(s.url, s.humanToken, tAB, "f1", "p", "/work/demo-ab");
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
			{ flight_id: fAB.id, reason: "cross-tower release" },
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
			{ flight_id: fA.id, reason: "own release" },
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
		const f1Id = await flightId(w.url, w.ctrl1, w.t1, "f1");
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.pilot1a), {
					flight_id: f1Id,
					reason: "nope",
				})
			).status,
		).toBe(403);
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl2), {
					flight_id: f1Id,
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

	test("release-all keeps an assignment to another flight and clears one to the released holder's own flight", async () => {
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

		const f1Id = await flightId(w.url, w.ctrl1, w.t1, "f1");
		const f2Id = await flightId(w.url, w.ctrl1, w.t1, "f2");
		const assignRes = await api<{ recorded: boolean; ticket: Ticket }>(
			w.url,
			`/api/v1/tickets/${tReassigned.id}/assignment`,
			"PUT",
			bearer(w.ctrl1),
			{
				flight_id: f2Id,
				seen_holder: `${w.t1}/f1@term1`,
				text: "take over from ended session",
			},
		);
		expect(assignRes.status).toBe(200);
		expect(assignRes.body.recorded).toBe(true);

		// Ticket 2: claimed by pilot1a (term1), then assigned to f1 itself so assigned_to is set before release-all.
		const tOwn = await fileTicket("Assigned to own flight");
		expect((await postUpdate(w.url, w.ctrl1, tOwn.id, { state: "ready", text: "go" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a, tOwn.id, { state: "claimed", text: "start" })).status).toBe(201);
		const assignOwn = await api<{ recorded: boolean; ticket: Ticket }>(
			w.url,
			`/api/v1/tickets/${tOwn.id}/assignment`,
			"PUT",
			bearer(w.ctrl1),
			{ flight_id: f1Id },
		);
		expect(assignOwn.status).toBe(200);
		expect(assignOwn.body.ticket.assigned_to).toBe("f1");
		expect(assignOwn.body.ticket.assigned_flight_id).toBe(f1Id);
		// Release everything held by t1/f1@term1.
		const relRes = await api<{ tickets: Ticket[] }>(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
			flight_id: f1Id,
			reason: "session ended",
		});
		expect(relRes.status).toBe(200);
		expect(relRes.body.tickets.find(t => t.id === tReassigned.id)?.assigned_to).toBe("f2");
		expect(relRes.body.tickets.find(t => t.id === tOwn.id)?.assigned_to).toBeNull();

		// Second flight (pilot1b on term2) can claim the reassigned ticket.
		const claimRes = await postUpdate(w.url, w.pilot1b, tReassigned.id, { state: "claimed", text: "taking over" });
		expect(claimRes.status).toBe(201);
		expect(claimRes.body.ticket.holder).toBe(`${w.t1}/f2@term2`);
	});
});
