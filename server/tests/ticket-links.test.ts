import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { api, bearer, createTicketHarness, mkTicket, postUpdate } from "./tickets-fixture.ts";

type TicketListResponse = components["schemas"]["TicketListResponse"];
type TicketView = components["schemas"]["TicketView"];
type ReleaseAllTicketsResponse = components["schemas"]["ReleaseAllTicketsResponse"];

const { setupWorld, cleanup } = createTicketHarness("airport-ticket-links-");
afterEach(cleanup);

describe("ticket links and note state separation", () => {
	test("ticket_links stores multiple pull requests and branches, projects latest of each kind, and preserves links across release-all", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1, { title: "Multi-link ticket" });
		await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "" });
		const claim1 = await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "start", branch: "feat/a" });
		const note1 = await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "switching", branch: "feat/b" });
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
		const f1Id = (
			await api<{ flights: Array<{ id: string; callsign: string }> }>(
				w.url,
				`/api/v1/towers/${w.t1}/flights`,
				"GET",
				bearer(w.ctrl1),
			)
		).body.flights.find(f => f.callsign === "f1")!.id;
		const relAll = await api<ReleaseAllTicketsResponse>(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
			flight_id: f1Id,
			reason: "session ended",
		});
		expect(relAll.status).toBe(200);
		expect(relAll.body.tickets[0]!.branch).toBe("feat/two");
		const afterRel = await api<TicketView>(w.url, `/api/v1/tickets/${t.id}`, "GET", bearer(w.ctrl1));
		expect(afterRel.body.links.length).toBe(linkCountBefore);
		expect(afterRel.body.updates.at(-1)!.kind).toBe("release_session_end");
		expect(afterRel.body.updates.at(-1)!.state).toBe("ready");
	});

	test("same-state notes store kind='note' and state=null, and validate link values", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1, { title: "Note state separation" });
		await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "" });
		await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "" });

		// Missing state is rejected with 400; invalid branch/pull return 400; whitespace-only branch/pull insert 0 links.
		expect((await postUpdate(w.url, w.pilot1a, t.id, { text: "missing state" })).status).toBe(400);
		expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "long branch", branch: "a".repeat(301) })).status).toBe(400);
		expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "multiline pull", pull: "https://example.test/pull/1\nline2" })).status).toBe(400);

		const sameState = await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "same state", branch: "   ", pull: "" });
		expect(sameState.status).toBe(201);
		expect(sameState.body.update.kind).toBe("note");
		expect(sameState.body.update.state).toBeNull();

		const view = await api<TicketView>(w.url, `/api/v1/tickets/${t.id}`, "GET", bearer(w.ctrl1));
		expect(view.body.links).toEqual([]);
	});
});
