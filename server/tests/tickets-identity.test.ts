import { afterEach, describe, expect, test } from "bun:test";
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
	setFlightTerminal,
} from "./tickets-fixture.ts";

type AssignTicketResponse = components["schemas"]["AssignTicketResponse"];
type ErrBody = components["schemas"]["ErrorResponse"];
type ReleaseAllTicketsResponse = components["schemas"]["ReleaseAllTicketsResponse"];
type TicketListResponse = components["schemas"]["TicketListResponse"];
type TicketView = components["schemas"]["TicketView"];

const { startServer, setupWorld, cleanup } = createTicketHarness("airport-tickets-id-");
afterEach(cleanup);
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


describe("tickets holder, assignee, and withdrawals by flight and agent id", () => {
	test("closed flight whose callsign a new flight reuses is a different holder, assignee, and withdrawal target", async () => {
		const s = await startServer();
		const t1 = await mkTower(s.url, s.humanToken, "/work/repo-reuse");
		const ctrl = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t1, terminal_key: "ctrl1" });

		const first = await mkFlight(s.url, ctrl, t1, "falcon-1", "term-a", "/work/repo-reuse");
		expect(first.id).toMatch(/^fl_[0-9a-f]{16}$/);
		expect(first.id).not.toBe(first.callsign);
		expect(first.id).not.toBe("term-a");
		const pilotFirst = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: t1,
			flight_id: "falcon-1",
			terminal_key: "term-a",
		});

		// Ticket 1: claimed by first flight (returns to ready on flight close).
		const tkHeld = await mkTicket(s.url, ctrl, { place_key: "/work/repo-reuse", title: "Held by first" });
		await postUpdate(s.url, ctrl, tkHeld.id, { state: "ready", text: "go" });
		const claimed = await postUpdate(s.url, pilotFirst, tkHeld.id, { state: "claimed", text: "start" });
		expect(claimed.status).toBe(201);
		expect(claimed.body.ticket.holder).toBe(`${t1}/falcon-1@term-a`);

		// Ticket 2: assigned to first flight then withdrawn (withdrawal must bind to first.id, not callsign).
		const tkWithdrawn = await mkTicket(s.url, ctrl, { place_key: "/work/repo-reuse", title: "Withdrawn from first" });
		await postUpdate(s.url, ctrl, tkWithdrawn.id, { state: "ready", text: "go" });
		expect(
			(await api(s.url, `/api/v1/tickets/${tkWithdrawn.id}/assignment`, "PUT", bearer(ctrl), { flight_id: first.id })).status,
		).toBe(200);
		expect(
			(await api(s.url, `/api/v1/tickets/${tkWithdrawn.id}/assignment`, "DELETE", bearer(ctrl))).status,
		).toBe(200);
		expect((await postUpdate(s.url, pilotFirst, tkWithdrawn.id, { state: "claimed", text: "blocked" })).status).toBe(403);

		// Ticket 3: done ticket assigned to first flight (reused callsign must NOT inherit assignment).
		const tkDone = await mkTicket(s.url, ctrl, { place_key: "/work/repo-reuse", title: "Done assigned to first" });
		await postUpdate(s.url, ctrl, tkDone.id, { state: "ready", text: "go" });
		await postUpdate(s.url, pilotFirst, tkDone.id, { state: "claimed", text: "work" });
		await postUpdate(s.url, pilotFirst, tkDone.id, { state: "done", text: "finished" });
		expect(
			(await api(s.url, `/api/v1/tickets/${tkDone.id}/assignment`, "PUT", bearer(ctrl), { flight_id: first.id })).status,
		).toBe(200);
		// Close first flight via HTTP; first pilot's token is revoked on close and returns 401.
		const closed = await api(s.url, `/api/v1/towers/${t1}/flights/${first.id}`, "DELETE", bearer(ctrl));
		expect(closed.status).toBe(204);
		expect((await postUpdate(s.url, pilotFirst, tkHeld.id, { state: "blocked", text: "after close" })).status).toBe(401);
		// Create a new flight reusing the exact same callsign "falcon-1" and terminal "term-a".
		const second = await mkFlight(s.url, ctrl, t1, "falcon-1", "term-a", "/work/repo-reuse");
		expect(second.id).toMatch(/^fl_[0-9a-f]{16}$/);
		expect(second.id).not.toBe(first.id);
		const pilotSecond = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: t1,
			flight_id: "falcon-1",
			terminal_key: "term-a",
		});


		// Second flight is a DIFFERENT holder: it cannot block, complete, or release tkHeld held by closed first.
		expect((await postUpdate(s.url, pilotSecond, tkHeld.id, { state: "blocked", text: "not mine" })).status).toBe(403);
		expect((await postUpdate(s.url, pilotSecond, tkHeld.id, { state: "done", text: "not mine" })).status).toBe(403);
		expect((await postUpdate(s.url, pilotSecond, tkHeld.id, { state: "ready", text: "not mine" })).status).toBe(409);
		// Second flight is NOT blocked by first flight's withdrawal on tkWithdrawn.
		const claimSecond = await postUpdate(s.url, pilotSecond, tkWithdrawn.id, { state: "claimed", text: "fresh flight" });
		expect(claimSecond.status).toBe(201);
		expect(claimSecond.body.ticket.holder).toBe(`${t1}/falcon-1@term-a`);
		// List holder filter separates closed first and open second despite identical callsign and terminal.
		const heldByFirst = await api<TicketListResponse>(s.url, `/api/v1/tickets?holder=${encodeURIComponent(first.id)}`, "GET", bearer(s.humanToken));
		expect(heldByFirst.status).toBe(200);
		expect(heldByFirst.body.tickets.map(r => r.ticket.id)).toEqual([tkHeld.id]);
		const heldBySecond = await api<TicketListResponse>(s.url, `/api/v1/tickets?holder=${encodeURIComponent(second.id)}`, "GET", bearer(s.humanToken));
		expect(heldBySecond.status).toBe(200);
		expect(heldBySecond.body.tickets.map(r => r.ticket.id)).toEqual([tkWithdrawn.id]);

		// Second flight does NOT inherit first flight's assignment on tkDone (refused 409).
		expect((await postUpdate(s.url, pilotSecond, tkDone.id, { state: "claimed", text: "stale assign" })).status).toBe(409);
	});

	test("second session of holding flight is a no-op on empty claim, different assigned flight takes over, and release-all preserves other-flight assignment", async () => {
		const w = await setupWorld();
		const f1Id = await flightId(w.url, w.ctrl1, w.t1, "f1");
		const f2Id = await flightId(w.url, w.ctrl1, w.t1, "f2");
		const tk = await mkTicket(w.url, w.ctrl1, { title: "Session continuity" });
		await postUpdate(w.url, w.ctrl1, tk.id, { state: "ready", text: "go" });
		const firstClaim = await postUpdate(w.url, w.pilot1a, tk.id, { state: "claimed", text: "start" });
		expect(firstClaim.status).toBe(201);

		// Second session of same flight f1 claiming with empty text is a no-op (not a takeover).
		const noop = await postUpdate(w.url, w.pilot1a2, tk.id, { state: "claimed", text: "" });
		expect(noop.status).toBe(201);
		expect(noop.body.update.id).toBe(firstClaim.body.update.id);

		// Assign to a different flight f2, then release-all f1: ticket returns to ready and preserves f2's assignment.
		const asg = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${tk.id}/assignment`, "PUT", bearer(w.ctrl1), {
			flight_id: f2Id,
			seen_holder: `${w.t1}/f1@term1`,
		});
		expect(asg.status).toBe(200);
		expect(asg.body.recorded).toBe(true);

		const rel = await api<ReleaseAllTicketsResponse>(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
			flight_id: f1Id,
			reason: "session ended",
		});
		expect(rel.status).toBe(200);
		expect(rel.body.tickets.map(t => t.id)).toEqual([tk.id]);
		expect(rel.body.tickets[0]).toMatchObject({ state: "ready", holder: null, assigned_to: "f2", assigned_flight_id: f2Id });

		// f2 claims, then assign back to f1 and verify f1 performs a real takeover.
		const f2Claim = await postUpdate(w.url, w.pilot1b, tk.id, { state: "claimed", text: "f2 starts" });
		expect(f2Claim.status).toBe(201);
		expect(
			(
				await api(w.url, `/api/v1/tickets/${tk.id}/assignment`, "PUT", bearer(w.ctrl1), {
					flight_id: f1Id,
					seen_holder: `${w.t1}/f2@term2`,
				})
			).status,
		).toBe(200);
		const takeover = await postUpdate(w.url, w.pilot1a, tk.id, { state: "claimed", text: "f1 takes over" });
		expect(takeover.status).toBe(201);
		expect(takeover.body.update.kind).toBe("takeover");
		expect(takeover.body.ticket.holder).toBe(`${w.t1}/f1@term1`);
	});

	test("assigning to a nonexistent or closed flight returns 404, and HTTP sessions list returns held tickets when an earlier session exists", async () => {
		const s = await startServer();
		const t1 = await mkTower(s.url, s.humanToken, "/work/repo-filter");
		const ctrl = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t1, terminal_key: "ctrl1" });
		const f1 = await mkFlight(s.url, ctrl, t1, "heron-7", "term-h7", "/work/repo-filter");
		const f2 = await mkFlight(s.url, ctrl, t1, "osprey-8", "term-o8", "/work/repo-filter");
		const pilot1 = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: t1, flight_id: "heron-7", terminal_key: "term-h7" });

		const tk = await mkTicket(s.url, ctrl, { place_key: "/work/repo-filter", title: "Filter me" });
		await postUpdate(s.url, ctrl, tk.id, { state: "ready", text: "go" });

		// Assigning to a nonexistent flight returns 404.
		const missing = await api<ErrBody>(s.url, `/api/v1/tickets/${tk.id}/assignment`, "PUT", bearer(ctrl), {
			flight_id: "fl_0000000000000000",
		});
		expect(missing.status).toBe(404);

		// Close f2 -> assigning to f2.id returns 404.
		expect((await api(s.url, `/api/v1/towers/${t1}/flights/${f2.id}`, "DELETE", bearer(ctrl))).status).toBe(204);
		const closedTarget = await api<ErrBody>(s.url, `/api/v1/tickets/${tk.id}/assignment`, "PUT", bearer(ctrl), {
			flight_id: f2.id,
		});
		expect(closedTarget.status).toBe(404);

		// Register an earlier session + current session for f1 while tk is claimed, then list sessions over HTTP.
		await postUpdate(s.url, pilot1, tk.id, { state: "claimed", text: "working" });
		expect(
			(
				await api(s.url, `/api/v1/towers/${t1}/sessions`, "POST", bearer(ctrl), {
					key: `${t1}/heron-7@term-h7-old`,
					terminal: "term-h7-old",
					run_id: "run-old",
				})
			).status,
		).toBe(201);
		expect(
			(
				await api(s.url, `/api/v1/towers/${t1}/sessions`, "POST", bearer(ctrl), {
					key: `${t1}/heron-7@term-h7`,
					terminal: "term-h7",
					run_id: "run-cur",
				})
			).status,
		).toBe(201);

		const sess = await api<{ sessions: Array<{ name: string; held_tickets: number[] }> }>(
			s.url,
			`/api/v1/machine/towers/${t1}/sessions`,
			"GET",
			bearer(ctrl),
		);
		expect(sess.status).toBe(200);
		expect(sess.body.sessions.some(row => row.name === "heron-7" && row.held_tickets.includes(tk.id))).toBe(true);

		// List holder filter matches by FlightId, AgentId, or "human" and refuses key/callsign text with 400.
		const byFlightId = await api<TicketListResponse>(
			s.url,
			`/api/v1/tickets?holder=${encodeURIComponent(f1.id)}`,
			"GET",
			bearer(ctrl),
		);
		expect(byFlightId.status).toBe(200);
		expect(byFlightId.body.tickets.map(r => r.ticket.id)).toEqual([tk.id]);

		const byOtherFlightId = await api<TicketListResponse>(
			s.url,
			`/api/v1/tickets?holder=${encodeURIComponent(f2.id)}`,
			"GET",
			bearer(ctrl),
		);
		expect(byOtherFlightId.status).toBe(200);
		expect(byOtherFlightId.body.tickets).toEqual([]);

		const agents = await api<{ agents: Array<{ id: string; kind: string; flight_id: string | null }> }>(
			s.url,
			`/api/v1/towers/${t1}/agents`,
			"GET",
			bearer(ctrl),
		);
		const f1AgentId = agents.body.agents.find(a => a.kind === "pilot" && a.flight_id === f1.id)!.id;
		const ctrlAgentId = agents.body.agents.find(a => a.kind === "controller")!.id;

		const tkCtrl = await mkTicket(s.url, ctrl, { place_key: "/work/repo-id", title: "Ctrl held" });
		await postUpdate(s.url, ctrl, tkCtrl.id, { state: "ready", text: "go" });
		await postUpdate(s.url, ctrl, tkCtrl.id, { state: "claimed", text: "taking" });
		const tkHuman = await mkTicket(s.url, s.humanToken, { place_key: "/work/repo-id", title: "Human held" });
		await postUpdate(s.url, s.humanToken, tkHuman.id, { state: "ready", text: "go" });
		await postUpdate(s.url, s.humanToken, tkHuman.id, { state: "claimed", text: "taking" });

		const byPilotAgent = await api<TicketListResponse>(s.url, `/api/v1/tickets?holder=${encodeURIComponent(f1AgentId)}`, "GET", bearer(s.humanToken));
		expect(byPilotAgent.status).toBe(200);
		expect(byPilotAgent.body.tickets.map(r => r.ticket.id)).toEqual([tk.id]);

		const byCtrlAgent = await api<TicketListResponse>(s.url, `/api/v1/tickets?holder=${encodeURIComponent(ctrlAgentId)}`, "GET", bearer(s.humanToken));
		expect(byCtrlAgent.status).toBe(200);
		expect(byCtrlAgent.body.tickets.map(r => r.ticket.id)).toEqual([tkCtrl.id]);

		const byHuman = await api<TicketListResponse>(s.url, "/api/v1/tickets?holder=human", "GET", bearer(s.humanToken));
		expect(byHuman.status).toBe(200);
		expect(byHuman.body.tickets.map(r => r.ticket.id)).toEqual([tkHuman.id]);

		const byEmpty = await api<TicketListResponse>(s.url, "/api/v1/tickets?holder=", "GET", bearer(s.humanToken));
		expect(byEmpty.status).toBe(200);
		expect(byEmpty.body.tickets.map(r => r.ticket.id)).toEqual([tk.id, tkCtrl.id, tkHuman.id]);

		for (const bad of [`${t1}/heron-7@term-h7`, "heron-7", `controller:${t1}`, "nobody"]) {
			const res = await api<ErrBody>(s.url, `/api/v1/tickets?holder=${encodeURIComponent(bad)}`, "GET", bearer(s.humanToken));
			expect(res.status).toBe(400);
			expect(res.body.error).toBe("bad_request");
		}
		expect(f2.id).toMatch(/^fl_[0-9a-f]{16}$/);
	});

	test("release-all by flight_id or agent_id releases claims after terminal change and refuses text holder", async () => {
		const w = await setupWorld();
		const f1Id = await flightId(w.url, w.ctrl1, w.t1, "f1");
		const tk = await mkTicket(w.url, w.ctrl1, { title: "Terminal moved claim" });
		await postUpdate(w.url, w.ctrl1, tk.id, { state: "ready", text: "go" });
		expect((await postUpdate(w.url, w.pilot1a, tk.id, { state: "claimed", text: "start" })).status).toBe(201);

		// Change f1's terminal so the old display text no longer matches.
		await setFlightTerminal(w.url, w.humanToken, w.t1, "f1", "term1-moved");

		const byText = await api<ErrBody>(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
			holder: `${w.t1}/f1@term1`,
			reason: "stale text",
		});
		expect(byText.status).toBe(400);

		const byFlightId = await api<ReleaseAllTicketsResponse>(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
			flight_id: f1Id,
			reason: "terminal changed",
		});
		expect(byFlightId.status).toBe(200);
		expect(byFlightId.body.tickets.map(t => t.id)).toEqual([tk.id]);
		expect(byFlightId.body.tickets[0]).toMatchObject({ state: "ready", holder: null });

		// Releasing by agent_id covers both pilot and controller agents and enforces tower scope.
		const agents = await api<{ agents: Array<{ id: string; kind: string; flight_id: string | null }> }>(
			w.url,
			`/api/v1/towers/${w.t1}/agents`,
			"GET",
			bearer(w.ctrl1),
		);
		const pilotAgentId = agents.body.agents.find(a => a.kind === "pilot" && a.flight_id === f1Id)!.id;
		const ctrlAgentId = agents.body.agents.find(a => a.kind === "controller")!.id;
		expect((await postUpdate(w.url, w.pilot1a, tk.id, { state: "claimed", text: "reclaim" })).status).toBe(201);
		expect((await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl2), { agent_id: pilotAgentId, reason: "other" })).status).toBe(403);
		const byPilotAgent = await api<ReleaseAllTicketsResponse>(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
			agent_id: pilotAgentId,
			reason: "by pilot agent",
		});
		expect(byPilotAgent.status).toBe(200);
		expect(byPilotAgent.body.tickets.map(t => t.id)).toEqual([tk.id]);

		expect((await postUpdate(w.url, w.ctrl1, tk.id, { state: "claimed", text: "ctrl claim" })).status).toBe(201);
		expect((await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl2), { agent_id: ctrlAgentId, reason: "other" })).status).toBe(403);
		const byCtrlAgent = await api<ReleaseAllTicketsResponse>(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.humanToken), {
			agent_id: ctrlAgentId,
			reason: "by controller agent",
		});
		expect(byCtrlAgent.status).toBe(200);
		expect(byCtrlAgent.body.tickets.map(t => t.id)).toEqual([tk.id]);
	});
});
