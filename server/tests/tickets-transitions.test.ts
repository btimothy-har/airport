import { Database } from "bun:sqlite";
import * as path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { api, bearer, createTicketHarness, flightId, mkTicket, openSse, postUpdate } from "./tickets-fixture.ts";

type ErrBody = components["schemas"]["ErrorResponse"];
type Ticket = components["schemas"]["Ticket"];
type TicketListResponse = components["schemas"]["TicketListResponse"];
type TicketUpdateKind = components["schemas"]["TicketUpdateKind"];
type TicketUpdatedEventData = components["schemas"]["TicketUpdatedEventData"];
type TicketView = components["schemas"]["TicketView"];

const { setupWorld, cleanup } = createTicketHarness("airport-tickets-trans-");
afterEach(cleanup);

describe("tickets claims, notes, takeover, and explicit update kinds", () => {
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

		// Same-flight second session is the same holder; a non-empty claimed update is a note, keeping holder.
		const sameFlight = await postUpdate(w.url, w.pilot1a2, child.id, { state: "claimed", text: "continuing" });
		expect(sameFlight.status).toBe(201);
		expect(sameFlight.body.ticket.holder).toBe(`${w.t1}/f1@term1`);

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
		expect((await api(w.url, `/api/v1/tickets/${child.id}/assignment`, "PUT", bearer(w.ctrl1), { flight_id: await flightId(w.url, w.ctrl1, w.t1, "f1"), text: "rework" })).status).toBe(200);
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
		const f1Id = await flightId(w.url, w.ctrl1, w.t1, "f1");
		const releaseAll = async (tok: string, reason: string) => {
			await post(w.pilot1a, { state: "claimed", text: "" }, "claim");
			expect((await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(tok), { flight_id: f1Id, reason })).status).toBe(200);
			expect((await getListed(t.id)).latest_update?.kind).toBe("release_session_end");
		};

		await post(w.ctrl1, { state: "new", text: "clarify" }, "note");
		await post(w.ctrl1, { state: "ready", text: "" }, "promote");
		await post(w.ctrl1, { state: "ready", rank: 1, text: "" }, "rerank");
		await post(w.ctrl1, { state: "ready", text: "context" }, "note");
		await post(w.pilot1a, { state: "claimed", text: "" }, "claim");
		await post(w.pilot1a, { state: "claimed", text: "progress" }, "note");
		const f2Id = await flightId(w.url, w.ctrl1, w.t1, "f2");
		expect((await api(w.url, `/api/v1/tickets/${t.id}/assignment`, "PUT", bearer(w.ctrl1), { flight_id: f2Id, seen_holding_flight_id: f1Id })).status).toBe(200);
		await post(w.pilot1b, { state: "claimed", text: "taking over" }, "takeover");
		await post(w.pilot1b, { state: "claimed", text: "note right after takeover" }, "note");
		await post(w.pilot1b, { state: "blocked", text: "waiting" }, "block");
		await post(w.pilot1b, { state: "claimed", text: "resumed" }, "claim");
		await post(w.pilot1b, { state: "blocked", text: "waiting again" }, "block");
		expect((await api(w.url, `/api/v1/tickets/${t.id}/assignment`, "PUT", bearer(w.ctrl1), { flight_id: f1Id, seen_holding_flight_id: f2Id })).status).toBe(200);
		await post(w.pilot1a, { state: "claimed", text: "takeover blocked" }, "takeover");
		await post(w.pilot1a, { state: "done", text: "finished" }, "done");
		await post(w.ctrl1, { state: "ready", text: "reopen" }, "return");
		await post(w.pilot1a, { state: "claimed", text: "" }, "claim");
		await post(w.pilot1a, { state: "ready", text: "letting go" }, "release");
		await releaseAll(w.ctrl1, "session ended");
		await releaseAll(w.humanToken, "closed flight manually");
		await post(w.ctrl1, { state: "closed", closed_as: "completed", text: "" }, "close");
	});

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

		// Another session of the same flight claiming with empty text is also a no-op (same flight holder).
		const sameFlightNoop = await postUpdate(w.url, w.pilot1a2, t.id, { state: "claimed", text: "  " });
		expect(sameFlightNoop.status).toBe(201);
		expect(sameFlightNoop.body.ticket.holder).toBe(`${w.t1}/f1@term1`);
		expect(sameFlightNoop.body.update.id).toBe(claimed.body.update.id);
		// A different assigned flight claiming with empty text is a real takeover.
		expect((await api(w.url, `/api/v1/tickets/${t.id}/assignment`, "PUT", bearer(w.ctrl1), { flight_id: await flightId(w.url, w.ctrl1, w.t1, "f2"), seen_holding_flight_id: await flightId(w.url, w.ctrl1, w.t1, "f1") })).status).toBe(200);
		const takeover = await postUpdate(w.url, w.pilot1b, t.id, { state: "claimed", text: "  " });
		expect(takeover.status).toBe(201);
		expect(takeover.body.ticket.holder).toBe(`${w.t1}/f2@term2`);
		expect(takeover.body.update.id).not.toBe(claimed.body.update.id);
	});
});
