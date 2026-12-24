import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { api, bearer, createTicketHarness, flightId, mintToken, mkTicket, postUpdate, setFlightTerminal } from "./tickets-fixture.ts";

type ErrBody = components["schemas"]["ErrorResponse"];
type TicketListResponse = components["schemas"]["TicketListResponse"];
type TicketView = components["schemas"]["TicketView"];

const { setupWorld, cleanup } = createTicketHarness("airport-tickets-close-");
afterEach(cleanup);

describe("tickets close and done transitions", () => {
	test("closing a held ticket succeeds for the holding tower's controller and any human, and is refused for another tower's controller", async () => {
		const w = await setupWorld();
		// Create a third tower t1b in its own place whose controller still cannot close a ticket held by t1.
		const t1bRes = await api<{ id: string }>(w.url, "/api/v1/towers", "POST", bearer(w.humanToken), {
			place_key: "/work/repo-t1b",
			label: "Repo T1B",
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
		const f1Id = await flightId(w.url, w.ctrl1, w.t1, "f1");
		const f2Id = await flightId(w.url, w.ctrl1, w.t1, "f2");
		const preDoneAssign = await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl1), { flight_id: f2Id, seen_holding_flight_id: f1Id, text: "handover" });
		expect(preDoneAssign.status).toBe(200);
		expect(preDoneAssign.body).toMatchObject({ recorded: true, ticket: { assigned_to: "f2", assigned_flight_id: f2Id } });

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
		await setFlightTerminal(w.url, w.humanToken, w.t1, "f1", "term1b");
		expect((await postUpdate(w.url, w.pilot1a2, t1.id, { state: "claimed", text: "stale assign" })).status).toBe(409);
		await setFlightTerminal(w.url, w.humanToken, w.t1, "f1", "term1");
		expect((await postUpdate(w.url, w.pilot1b, t1.id, { state: "claimed", text: "other claim" })).status).toBe(409);

		// Controller and human may note on a done ticket.
		expect((await postUpdate(w.url, w.ctrl1, t1.id, { state: "done", text: "controller note" })).status).toBe(201);
		expect((await postUpdate(w.url, w.humanToken, t1.id, { state: "done", text: "human note" })).status).toBe(201);

		const assigned = await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl1), {
			flight_id: f2Id,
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
			flight_id: f1Id,
			seen_holding_flight_id: f2Id,
			text: "queued handover",
		});
		expect(preCloseAssign.status).toBe(200);
		expect(preCloseAssign.body).toMatchObject({ recorded: true, ticket: { assigned_to: "f1", assigned_flight_id: f1Id } });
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
					(await api(w.url, `/api/v1/tickets/${t.id}/assignment`, "PUT", bearer(w.ctrl1), { flight_id: await flightId(w.url, w.ctrl1, w.t1, "f1") })).status,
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

	test("blocked->done clears holder, claimed_at, and assigned_to, and list_tickets returns done_by ignoring controller notes", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1, { title: "Blocked to done" });
		await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "" });
		await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "" });
		await postUpdate(w.url, w.pilot1a, t.id, { state: "blocked", text: "waiting" });
		const f1Id = await flightId(w.url, w.ctrl1, w.t1, "f1");
		const f2Id = await flightId(w.url, w.ctrl1, w.t1, "f2");
		const preAssign = await api(w.url, `/api/v1/tickets/${t.id}/assignment`, "PUT", bearer(w.ctrl1), { flight_id: f2Id, seen_holding_flight_id: f1Id });
		expect(preAssign.status).toBe(200);
		expect(preAssign.body).toMatchObject({ recorded: true, ticket: { assigned_to: "f2", assigned_flight_id: f2Id } });

		const done = await postUpdate(w.url, w.pilot1a, t.id, { state: "done", text: "resolved" });
		expect(done.status).toBe(201);
		expect(done.body.ticket).toMatchObject({ state: "done", holder: null, claimed_at: null, assigned_to: null });
		await postUpdate(w.url, w.ctrl1, t.id, { state: "done", text: "controller review note" });

		const listed = await api<TicketListResponse>(w.url, "/api/v1/tickets", "GET", bearer(w.ctrl1));
		expect(listed.status).toBe(200);
		expect(listed.body.tickets.find(item => item.ticket.id === t.id)?.done_by).toBe(`${w.t1}/f1@term1`);
	});
});
