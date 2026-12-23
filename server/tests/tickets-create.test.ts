import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { api, bearer, createTicketHarness, mkTicket, openSse, postUpdate } from "./tickets-fixture.ts";

type ErrBody = components["schemas"]["ErrorResponse"];
type Ticket = components["schemas"]["Ticket"];
type TicketCreatedEventData = components["schemas"]["TicketCreatedEventData"];
type TicketListResponse = components["schemas"]["TicketListResponse"];
type TicketPlaceListResponse = components["schemas"]["TicketPlaceListResponse"];
type TicketView = components["schemas"]["TicketView"];
type TicketUpdatedEventData = components["schemas"]["TicketUpdatedEventData"];

const { setupWorld, cleanup } = createTicketHarness("airport-tickets-create-");
afterEach(cleanup);

describe("tickets creation, parents, queue ordering, and places", () => {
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

			let ev = await sse.nextEvent();
			while (ev.type === "inbox_unread_updated") ev = await sse.nextEvent();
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

	test("update text rejects more than 8000 characters with 400", async () => {
		const w = await setupWorld();
		const t = await mkTicket(w.url, w.ctrl1, { title: "Long update text" });
		expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "x".repeat(8001) })).status).toBe(400);
		expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "x".repeat(8000) })).status).toBe(201);
	});
});
