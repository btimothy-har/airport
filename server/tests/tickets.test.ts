import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";

type ErrBody = components["schemas"]["ErrorResponse"];
type MintResp = components["schemas"]["MintTokenResponse"];
type ServerEvent = components["schemas"]["ServerEvent"];
type Ticket = components["schemas"]["Ticket"];
type TicketListResponse = components["schemas"]["TicketListResponse"];
type TicketPlaceListResponse = components["schemas"]["TicketPlaceListResponse"];
type TicketUpdatedEventData = components["schemas"]["TicketUpdatedEventData"];
type TicketCreatedEventData = components["schemas"]["TicketCreatedEventData"];
type TicketMetadataUpdatedEventData = components["schemas"]["TicketMetadataUpdatedEventData"];
type TicketAssignedEventData = components["schemas"]["TicketAssignedEventData"];
type AssignTicketResponse = components["schemas"]["AssignTicketResponse"];
type LabelListResponse = components["schemas"]["LabelListResponse"];
type TicketLabel = components["schemas"]["TicketLabel"];
type DeliveryCreatedData = components["schemas"]["DeliveryCreatedData"];
type TicketView = components["schemas"]["TicketView"];
type PostTicketUpdateResponse = components["schemas"]["PostTicketUpdateResponse"];
type ReleaseAllTicketsResponse = components["schemas"]["ReleaseAllTicketsResponse"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../target/debug/airport");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];

afterEach(async () => {
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup: process may already have exited.
		}
	}
	while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

async function startServer() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-tickets-"));
	temps.push(home);
	const urlFile = path.join(home, "server.url");
	const proc = Bun.spawn([BIN, "serve"], {
		env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_BIND: "127.0.0.1:0" },
		stdout: "pipe",
		stderr: "pipe",
	});
	procs.push(proc);
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				try {
					if ((await fetch(`${url}/api/v1/health`)).ok) {
						const humanToken = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, humanToken };
					}
				} catch {
					// Server socket not accepting connections yet.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20); // Poll subprocess startup until server.url and /health respond.
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

const bearer = (tok: string) => ({ "content-type": "application/json", authorization: `Bearer ${tok}` });

async function api<T>(url: string, p: string, method = "GET", headers: Record<string, string> = {}, body?: unknown) {
	const res = await fetch(`${url}${p}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	return { status: res.status, body: (res.status === 204 ? undefined : await res.json()) as T };
}

async function mintToken(url: string, adminTok: string, body: Record<string, unknown>): Promise<string> {
	const r = await api<MintResp>(url, "/api/v1/tokens", "POST", bearer(adminTok), body);
	expect(r.status).toBe(201);
	return fs.readFileSync(r.body.token_file, "utf8").trim();
}

async function mkTower(url: string, tok: string, id: string, placeKey = `repo-${id}`) {
	const r = await api(url, "/api/v1/towers", "POST", bearer(tok), {
		id,
		place_key: placeKey,
		place_path: `/tmp/${id}`,
	});
	expect(r.status).toBe(201);
}

async function mkTicket(url: string, tok: string, overrides: Record<string, unknown> = {}): Promise<Ticket> {
	const r = await api<Ticket>(url, "/api/v1/tickets", "POST", bearer(tok), {
		place_key: "repo-t1",
		place_label: "Repo T1",
		title: "Work item",
		body: "Details",
		...overrides,
	});
	expect(r.status).toBe(201);
	return r.body;
}

async function postUpdate(
	url: string,
	tok: string,
	id: number,
	body: Record<string, unknown>,
): Promise<{ status: number; body: PostTicketUpdateResponse & ErrBody }> {
	return api(url, `/api/v1/tickets/${id}/updates`, "POST", bearer(tok), body);
}

async function openSse(url: string, tok: string) {
	const ac = new AbortController();
	const res = await fetch(`${url}/api/v1/events`, {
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

async function setupWorld() {
	const s = await startServer();
	await mkTower(s.url, s.humanToken, "t1", "repo-t1");
	await mkTower(s.url, s.humanToken, "t2", "repo-t2");
	const ctrl1 = await mintToken(s.url, s.humanToken, {
		role: "controller",
		tower_id: "t1",
		terminal_key: "ctrl1",
	});
	const pilot1a = await mintToken(s.url, s.humanToken, {
		role: "pilot",
		tower_id: "t1",
		flight_id: "f1",
		terminal_key: "term1",
	});
	const pilot1a2 = await mintToken(s.url, s.humanToken, {
		role: "pilot",
		tower_id: "t1",
		flight_id: "f1",
		terminal_key: "term1b",
	});
	const pilot1b = await mintToken(s.url, s.humanToken, {
		role: "pilot",
		tower_id: "t1",
		flight_id: "f2",
		terminal_key: "term2",
	});
	const ctrl2 = await mintToken(s.url, s.humanToken, {
		role: "controller",
		tower_id: "t2",
		terminal_key: "ctrl2",
	});
	const pilot2 = await mintToken(s.url, s.humanToken, {
		role: "pilot",
		tower_id: "t2",
		flight_id: "f9",
		terminal_key: "term9",
	});
	return { ...s, ctrl1, pilot1a, pilot1a2, pilot1b, ctrl2, pilot2 };
}

describe("tickets lifecycle HTTP behaviour", () => {
	test("creating a ticket trims fields, normalizes labels, writes initial update, and emits ticket_created", async () => {
		const w = await setupWorld();
		const sse = await openSse(w.url, w.ctrl1);
		try {
			const created = await api<Ticket>(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl1), {
				place_key: "repo-t1",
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
			expect(created.body.filed_by).toBe("controller:t1");
			expect(created.body.holder).toBeNull();
			expect(created.body.assigned_to).toBeNull();
			expect(created.body.rank).toBeNull();

			const ev = await sse.nextEvent();
			expect(ev.type).toBe("ticket_created");
			expect(ev.tower_id).toBe("t1");
			expect(ev.data as TicketCreatedEventData).toEqual({
				ticket_id: 1,
				state: "new",
				place_key: "repo-t1",
			});

			const view = await api<TicketView>(w.url, "/api/v1/tickets/1", "GET", bearer(w.ctrl1));
			expect(view.status).toBe(200);
			expect(view.body.updates).toHaveLength(1);
			expect(view.body.updates[0]?.state).toBe("new");
			expect(view.body.updates[0]?.author).toBe("controller:t1");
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
			expect(updEv.tower_id).toBe("t1");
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
			place_key: "repo-t1",
			place_label: "Repo T1",
			title: "Imported",
			body: "From old db",
		});
		expect(first.status).toBe(201);
		expect(first.body.id).toBe(42);

		const dup = await api<ErrBody>(w.url, "/api/v1/tickets", "POST", bearer(w.humanToken), {
			id: 42,
			place_key: "repo-t1",
			place_label: "Repo T1",
			title: "Duplicate",
			body: "Body",
		});
		expect(dup.status).toBe(409);

		const ctrlExplicit = await api<ErrBody>(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl1), {
			id: 43,
			place_key: "repo-t1",
			place_label: "Repo T1",
			title: "Forbidden id",
			body: "Body",
		});
		expect(ctrlExplicit.status).toBe(403);

		const zero = await api<ErrBody>(w.url, "/api/v1/tickets", "POST", bearer(w.humanToken), {
			id: 0,
			place_key: "repo-t1",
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
			place_key: "repo-t1",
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
			place_key: "repo-t2",
			place_label: "Repo T2",
			title: "Other",
		});
		const closed = await mkTicket(w.url, w.ctrl1, { title: "Closed parent" });
		expect(
			(await postUpdate(w.url, w.ctrl1, closed.id, { state: "closed", text: "done", closed_as: "dropped" })).status,
		).toBe(201);

		for (const badParent of [otherPlace.id, closed.id, 9999]) {
			const r = await api<ErrBody>(w.url, "/api/v1/tickets", "POST", bearer(w.humanToken), {
				place_key: "repo-t1",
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
		expect(
			(await postUpdate(w.url, w.ctrl1, t.id, { state: "closed", text: "force", closed_as: "dropped" })).status,
		).toBe(409);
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
		expect(noteByCtrl.body.ticket.holder).toBe("t1/f1@term1");
		expect(noteByCtrl.body.ticket.claimed_at).toBe(claimedAt);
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
		expect(takeover.body.ticket.holder).toBe("t1/f1@term1b");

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
		expect(done.body.ticket.pull).toBe("https://example.com/pr/1");
		expect((await postUpdate(w.url, w.pilot1b, child.id, { state: "done", text: "not mine" })).status).toBe(403);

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

		const sse = await openSse(w.url, w.ctrl1);
		try {
			const res = await api<ReleaseAllTicketsResponse>(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
				holder: "t1/f1@term1",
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
			expect([ev1.tower_id, ev2.tower_id]).toEqual(["t1", "t1"]);
			expect([ev1.data as TicketUpdatedEventData, ev2.data as TicketUpdatedEventData]).toEqual([
				{ ticket_id: t1.id, state: "ready", update_id: v1.body.updates.at(-1)!.id },
				{ ticket_id: t2.id, state: "ready", update_id: v2.body.updates.at(-1)!.id },
			]);
		} finally {
			sse.close();
		}
	});

	test("places endpoint returns newest label overall and earliest label per filed_by", async () => {
		const w = await setupWorld();
		await mkTicket(w.url, w.humanToken, { place_key: "repo-t1", place_label: "Old Label", title: "A" });
		await mkTicket(w.url, w.humanToken, { place_key: "repo-t1", place_label: "New Label", title: "B" });
		await mkTicket(w.url, w.ctrl1, { place_key: "repo-t1", place_label: "Newest", title: "C" });

		const all = await api<TicketPlaceListResponse>(w.url, "/api/v1/tickets/places", "GET", bearer(w.humanToken));
		expect(all.status).toBe(200);
		expect(all.body.places).toEqual([{ key: "repo-t1", label: "Newest" }]);

		const byHuman = await api<TicketPlaceListResponse>(
			w.url,
			"/api/v1/tickets/places?filed_by=human",
			"GET",
			bearer(w.humanToken),
		);
		expect(byHuman.status).toBe(200);
		expect(byHuman.body.places).toEqual([{ key: "repo-t1", label: "Old Label" }]);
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
		expect((await api(w.url, `/api/v1/tickets/${t.id}`, "GET", bearer(w.ctrl2))).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t.id}`, "GET", bearer(w.pilot2))).status).toBe(403);
		expect((await postUpdate(w.url, w.ctrl2, t.id, { state: "ready", text: "cross" })).status).toBe(403);
		expect((await postUpdate(w.url, w.pilot2, t.id, { state: "claimed", text: "cross" })).status).toBe(403);
		expect((await api(w.url, "/api/v1/tickets?place=repo-t1", "GET", bearer(w.ctrl2))).status).toBe(403);
		expect((await api(w.url, "/api/v1/tickets?tower_id=t1", "GET", bearer(w.pilot2))).status).toBe(403);
		expect(
			(
				await api(w.url, "/api/v1/tickets", "POST", bearer(w.pilot1a), {
					id: 99,
					place_key: "repo-t1",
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
					place_key: "repo-t1",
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
					place_key: "repo-t1",
					place_label: "Repo T1",
					title: "Pilot cross-place",
					body: "No",
				})
			).status,
		).toBe(403);
		expect(
			(
				await api(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl2), {
					place_key: "repo-t1",
					place_label: "Repo T1",
					title: "Cross",
					body: "No",
				})
			).status,
		).toBe(403);
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.pilot1a), {
					holder: "t1/f1@term1",
					reason: "nope",
				})
			).status,
		).toBe(403);
		expect(
			(
				await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl2), {
					holder: "t1/f1@term1",
					reason: "cross tower",
				})
			).status,
		).toBe(403);
		expect(
			(
				await api(w.url, "/api/v1/tickets", "POST", bearer(w.ctrl2), {
					place_key: "repo-t2",
					place_label: "Repo T2",
					title: "Cross waits_for",
					body: "No",
					waits_for: [t.id],
				})
			).status,
		).toBe(403);
	});
});

describe("tickets metadata, assignment, and labels HTTP behaviour", () => {
	test("metadata update mutates parent, waits_for, and labels without adding history, skips no-ops, and clears parent", async () => {
		const w = await setupWorld();
		const p1 = await mkTicket(w.url, w.ctrl1, { title: "Parent" });
		const t2 = await mkTicket(w.url, w.ctrl1, { title: "Child" });
		await postUpdate(w.url, w.ctrl1, t2.id, { state: "ready", text: "ready" });
		await postUpdate(w.url, w.pilot1a, t2.id, { state: "claimed", text: "mine" });
		await api(w.url, `/api/v1/tickets/${p1.id}/assignment`, "PUT", bearer(w.ctrl1), { terminal_key: "term2" });
		const sse = await openSse(w.url, w.ctrl1);
		try {
			const first = await api<TicketView>(w.url, `/api/v1/tickets/${t2.id}/metadata`, "PATCH", bearer(w.ctrl1), {
				parent: p1.id,
				waits_for: [p1.id],
				labels: ["Ops"],
			});
			expect(first.status).toBe(200);
			expect(first.body.ticket.parent).toBe(p1.id);
			expect(first.body.ticket.state).toBe("claimed");
			expect(first.body.ticket.holder).toBe("t1/f1@term1");
			expect(first.body.parent_ref?.id).toBe(p1.id);
			expect(first.body.waits_for.map(x => x.id)).toEqual([p1.id]);
			expect(first.body.labels.map(l => l.name)).toEqual(["ops"]);
			expect(first.body.updates).toHaveLength(3);
			const ev = await sse.nextEvent();
			expect(ev.type).toBe("ticket_metadata_updated");
			expect(ev.tower_id).toBe("t1");
			expect(ev.data as TicketMetadataUpdatedEventData).toEqual({ ticket_id: t2.id });

			// Patching p1 leaves assigned_to untouched.
			const p1Patched = await api<TicketView>(w.url, `/api/v1/tickets/${p1.id}/metadata`, "PATCH", bearer(w.ctrl1), {
				labels: ["root"],
			});
			expect(p1Patched.status).toBe(200);
			expect(p1Patched.body.ticket.assigned_to).toBe("term2");
			expect((await sse.nextEvent()).type).toBe("ticket_metadata_updated");

			// Identical repeat is a no-op: updated_at unchanged and sentinel ticket_created arrives next (no metadata SSE).
			const repeat = await api<TicketView>(w.url, `/api/v1/tickets/${t2.id}/metadata`, "PATCH", bearer(w.ctrl1), {
				parent: p1.id,
				waits_for: [p1.id],
				labels: ["ops"],
			});
			expect(repeat.status).toBe(200);
			expect(repeat.body.ticket.updated_at).toBe(first.body.ticket.updated_at);
			const sentinel = await mkTicket(w.url, w.ctrl1, { title: "Sentinel" });
			const nextEv = await sse.nextEvent();
			expect(nextEv.type).toBe("ticket_created");
			expect((nextEv.data as TicketCreatedEventData).ticket_id).toBe(sentinel.id);

			const cleared = await api<TicketView>(w.url, `/api/v1/tickets/${t2.id}/metadata`, "PATCH", bearer(w.ctrl1), {
				clear_parent: true,
			});
			expect(cleared.status).toBe(200);
			expect(cleared.body.ticket.parent).toBeNull();
			expect(cleared.body.parent_ref).toBeNull();
			expect((await sse.nextEvent()).type).toBe("ticket_metadata_updated");

			expect(
				(await api<ErrBody>(w.url, `/api/v1/tickets/${t2.id}/metadata`, "PATCH", bearer(w.ctrl1), {
					parent: p1.id,
					clear_parent: true,
				})).status,
			).toBe(400);
		} finally {
			sse.close();
		}
	});

	test("metadata update rejects invalid parent and waits_for structures with 400", async () => {
		const w = await setupWorld();
		const p1 = await mkTicket(w.url, w.ctrl1, { title: "Top" });
		const c1 = await mkTicket(w.url, w.ctrl1, { title: "Child", parent: p1.id });
		const t3 = await mkTicket(w.url, w.ctrl1, { title: "Standalone" });
		const other = await mkTicket(w.url, w.ctrl2, {
			place_key: "repo-t2",
			place_label: "Repo T2",
			title: "Other place",
		});
		const closedParent = await mkTicket(w.url, w.ctrl1, { title: "Closed" });
		await postUpdate(w.url, w.ctrl1, closedParent.id, { state: "closed", text: "done", closed_as: "dropped" });

		const cases: [string, number, Record<string, unknown>][] = [
			["self parent", p1.id, { parent: p1.id }],
			["self waits_for", c1.id, { waits_for: [c1.id] }],
			["reparent ticket with children", p1.id, { parent: t3.id }],
			["two-level parent", t3.id, { parent: c1.id }],
			["cross-place parent", t3.id, { parent: other.id }],
			["open ticket under closed parent", t3.id, { parent: closedParent.id }],
		];
		for (const [name, id, body] of cases) {
			const r = await api<ErrBody>(w.url, `/api/v1/tickets/${id}/metadata`, "PATCH", bearer(w.humanToken), body);
			expect(r.status, name).toBe(400);
		}
	});

	test("assignment with wait=true records on ack and rolls back when delivery is withdrawn", async () => {
		const w = await setupWorld();
		const t1 = await mkTicket(w.url, w.ctrl1, { title: "Assign ack" });
		const t2 = await mkTicket(w.url, w.ctrl1, { title: "Assign withdraw" });
		await postUpdate(w.url, w.ctrl1, t1.id, { state: "ready", text: "ready" });
		await postUpdate(w.url, w.ctrl1, t2.id, { state: "ready", text: "ready" });

		const pilotSse = await openSse(w.url, w.pilot1a);
		const ctrlSse = await openSse(w.url, w.ctrl1);
		try {
			const assignPromise = api<AssignTicketResponse>(
				w.url,
				`/api/v1/tickets/${t1.id}/assignment?wait=true`,
				"PUT",
				bearer(w.ctrl1),
				{ terminal_key: "term1", text: "take this" },
			);
			const delivEv = await pilotSse.nextEvent();
			expect(delivEv.type).toBe("delivery_created");
			const did = (delivEv.data as DeliveryCreatedData).delivery_id;
			expect((await api(w.url, `/api/v1/deliveries/${did}/claim`, "POST", bearer(w.pilot1a))).status).toBe(200);
			expect(
				(await api(w.url, `/api/v1/deliveries/${did}/ack`, "POST", bearer(w.pilot1a), { mode: "idle_started" }))
					.status,
			).toBe(200);

			const assigned = await assignPromise;
			expect(assigned.status).toBe(200);
			expect(assigned.body.recorded).toBe(true);
			expect(assigned.body.ticket.assigned_to).toBe("term1");
			expect(assigned.body.delivery_id).toBe(did);
			expect(assigned.body.delivery_outcome).toBe("idle_started");

			const assignedEv = await ctrlSse.nextEvent();
			expect(assignedEv.type).toBe("ticket_assigned");
			expect(assignedEv.data as TicketAssignedEventData).toEqual({ ticket_id: t1.id, assigned_to: "term1" });

			// Now trigger wait=true and withdraw the pending delivery deterministically -> rollback assigned_to to null.
			const withdrawPromise = api<AssignTicketResponse>(
				w.url,
				`/api/v1/tickets/${t2.id}/assignment?wait=true`,
				"PUT",
				bearer(w.ctrl1),
				{ terminal_key: "term1", text: "will withdraw" },
			);
			const delivEv2 = await pilotSse.nextEvent();
			const did2 = (delivEv2.data as DeliveryCreatedData).delivery_id;
			expect((await api(w.url, `/api/v1/deliveries/${did2}/withdraw`, "POST", bearer(w.ctrl1))).status).toBe(200);
			const rolledBack = await withdrawPromise;
			expect(rolledBack.status).toBe(200);
			expect(rolledBack.body.recorded).toBe(false);
			expect(rolledBack.body.ticket.assigned_to).toBeNull();
			expect(rolledBack.body.delivery_outcome).toBe("withdrawn");
			// Drain delivery events and verify ticket_assigned rollback event { ticket_id: t2.id, assigned_to: null }.
			const assignedEvents: TicketAssignedEventData[] = [];
			while (assignedEvents.length < 2) {
				const e = await ctrlSse.nextEvent();
				if (e.type === "ticket_assigned") assignedEvents.push(e.data as TicketAssignedEventData);
			}
			expect(assignedEvents).toEqual([
				{ ticket_id: t2.id, assigned_to: "term1" },
				{ ticket_id: t2.id, assigned_to: null },
			]);
		} finally {
			pilotSse.close();
			ctrlSse.close();
		}
	});

	test("withdrawing assignment blocks pilot claim with 403 until re-assigned, and seen_holder/closed guards hold", async () => {
		const w = await setupWorld();
		const t1 = await mkTicket(w.url, w.ctrl1, { title: "Withdraw test" });
		const t2 = await mkTicket(w.url, w.ctrl1, { title: "Closed test" });
		await postUpdate(w.url, w.ctrl1, t1.id, { state: "ready", text: "ready" });
		await postUpdate(w.url, w.ctrl1, t2.id, { state: "closed", text: "done", closed_as: "dropped" });

		const sse = await openSse(w.url, w.ctrl1);
		try {
			const a1 = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl1), {
				terminal_key: "term1",
			});
			expect(a1.status).toBe(200);
			expect(a1.body.recorded).toBe(true);
			let ev = await sse.nextEvent();
			while (ev.type !== "ticket_assigned") ev = await sse.nextEvent();
			expect(ev.data as TicketAssignedEventData).toEqual({ ticket_id: t1.id, assigned_to: "term1" });

			const w1 = await api<Ticket>(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(w.ctrl1));
			expect(w1.status).toBe(200);
			expect(w1.body.assigned_to).toBeNull();
			ev = await sse.nextEvent();
			while (ev.type !== "ticket_assigned") ev = await sse.nextEvent();
			expect(ev.data as TicketAssignedEventData).toEqual({ ticket_id: t1.id, assigned_to: null });
			expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(w.ctrl1))).status).toBe(200);

			expect((await postUpdate(w.url, w.pilot1a, t1.id, { state: "claimed", text: "try" })).status).toBe(403);

			const a2 = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl1), {
				terminal_key: "term1",
			});
			expect(a2.status).toBe(200);
			expect(a2.body.recorded).toBe(true);
			const claimed = await postUpdate(w.url, w.pilot1a, t1.id, { state: "claimed", text: "claimed" });
			expect(claimed.status).toBe(201);
			expect(claimed.body.ticket.state).toBe("claimed");
			expect(claimed.body.ticket.holder).toBe("t1/f1@term1");
			expect(claimed.body.ticket.assigned_to).toBeNull();
		} finally {
			sse.close();
		}

		// seen_holder mismatch returns recorded: false; matching seen_holder records and lets term2 take over
		const mismatch = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl1), {
			terminal_key: "term2",
			seen_holder: null,
		});
		expect(mismatch.status).toBe(200);
		expect(mismatch.body.recorded).toBe(false);
		expect(mismatch.body.delivery_id).toBeNull();

		const handoff = await api<AssignTicketResponse>(
			w.url,
			`/api/v1/tickets/${t1.id}/assignment`,
			"PUT",
			bearer(w.ctrl1),
			{ terminal_key: "term2", seen_holder: "t1/f1@term1", sent_back: true },
		);
		expect(handoff.status).toBe(200);
		expect(handoff.body.recorded).toBe(true);
		expect(handoff.body.ticket.assigned_to).toBe("term2");
		expect((await postUpdate(w.url, w.pilot1b, t1.id, { state: "claimed", text: "takeover" })).status).toBe(201);

		// Closed ticket assignment returns 409
		expect(
			(
				await api(w.url, `/api/v1/tickets/${t2.id}/assignment`, "PUT", bearer(w.ctrl1), {
					terminal_key: "term1",
				})
			).status,
		).toBe(409);
	});

	test("labels list counts open tickets only, preserves colours across untag/retag, and recolours without echoing missing names", async () => {
		const w = await setupWorld();
		const open = await mkTicket(w.url, w.ctrl1, { title: "Open", labels: ["bug"] });
		const closed = await mkTicket(w.url, w.ctrl1, { title: "Closed", labels: ["bug", "old"] });
		await postUpdate(w.url, w.ctrl1, closed.id, { state: "closed", text: "done", closed_as: "completed" });

		const listed = await api<LabelListResponse>(w.url, "/api/v1/labels", "GET", bearer(w.ctrl1));
		expect(listed.status).toBe(200);
		expect(listed.body.labels).toHaveLength(1);
		expect(listed.body.labels[0]?.name).toBe("bug");
		expect(listed.body.labels[0]?.open).toBe(1);

		const recoloured = await api<TicketLabel>(w.url, "/api/v1/labels/Bug", "PATCH", bearer(w.ctrl1), {
			colour: "red",
		});
		expect(recoloured.status).toBe(200);
		expect(recoloured.body).toEqual({ name: "bug", colour: "red" });

		// Untag then retag preserves colour "red"
		expect((await api(w.url, `/api/v1/tickets/${open.id}/metadata`, "PATCH", bearer(w.ctrl1), { labels: [] })).status).toBe(200);
		const retagged = await api<TicketView>(
			w.url,
			`/api/v1/tickets/${open.id}/metadata`,
			"PATCH",
			bearer(w.ctrl1),
			{ labels: ["bug"] },
		);
		expect(retagged.status).toBe(200);
		expect(retagged.body.labels).toEqual([{ name: "bug", colour: "red" }]);

		const missing = await api<ErrBody>(w.url, "/api/v1/labels/missing-label", "PATCH", bearer(w.ctrl1), {
			colour: "blue",
		});
		expect(missing.status).toBe(404);
		expect(missing.body.message).not.toContain("missing-label");
	});

	test("metadata, assignment, and labels role matrix enforces 401/403 and allows pilot own-place reads and labels", async () => {
		const w = await setupWorld();
		const t1 = await mkTicket(w.url, w.ctrl1, { title: "T1", labels: ["only-t1"] });
		const t2 = await mkTicket(w.url, w.ctrl2, { place_key: "repo-t2", place_label: "Repo T2", title: "T2" });

		for (const [method, route] of [
			["PATCH", `/api/v1/tickets/${t1.id}/metadata`],
			["PUT", `/api/v1/tickets/${t1.id}/assignment`],
			["DELETE", `/api/v1/tickets/${t1.id}/assignment`],
			["GET", "/api/v1/labels"],
			["PATCH", "/api/v1/labels/only-t1"],
		] as const) {
			expect((await api(w.url, route, method)).status, `401 ${method} ${route}`).toBe(401);
		}

		// Pilot A allowed: own-place GET list, GET view, GET labels, PATCH metadata labels-only
		expect((await api(w.url, "/api/v1/tickets?open=true", "GET", bearer(w.pilot1a))).status).toBe(200);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}`, "GET", bearer(w.pilot1a))).status).toBe(200);
		expect((await api(w.url, "/api/v1/labels", "GET", bearer(w.pilot1a))).status).toBe(200);
		expect(
			(await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.pilot1a), { labels: ["only-t1", "ui"] }))
				.status,
		).toBe(200);

		// Pilot A forbidden: parent/clear_parent/waits_for, assign/withdraw, recolour
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.pilot1a), { parent: t1.id })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.pilot1a), { clear_parent: true })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.pilot1a), { waits_for: [] })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.pilot1a), { terminal_key: "term1" })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(w.pilot1a))).status).toBe(403);
		expect((await api(w.url, "/api/v1/labels/only-t1", "PATCH", bearer(w.pilot1a), { colour: "green" })).status).toBe(403);

		// Cross-tower Controller B & Pilot B forbidden on Tower A's metadata, assignment, labels, and cross-place waits_for
		for (const tok of [w.ctrl2, w.pilot2]) {
			expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(tok), { labels: ["x"] })).status).toBe(403);
			expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(tok), { terminal_key: "term9" })).status).toBe(403);
			expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(tok))).status).toBe(403);
			expect((await api(w.url, "/api/v1/labels?place=repo-t1", "GET", bearer(tok))).status).toBe(403);
			expect((await api(w.url, "/api/v1/labels/only-t1", "PATCH", bearer(tok), { colour: "cyan" })).status).toBe(403);
		}
		expect((await api(w.url, `/api/v1/tickets/${t2.id}/metadata`, "PATCH", bearer(w.ctrl2), { waits_for: [t1.id] })).status).toBe(403);
	});

	test("list tickets filters by open=true, repeated state, and repeated place", async () => {
		const w = await setupWorld();
		const tNew = await mkTicket(w.url, w.ctrl1, { title: "New" });
		const tReady = await mkTicket(w.url, w.ctrl1, { title: "Ready" });
		const tClosed = await mkTicket(w.url, w.ctrl1, { title: "Closed" });
		const tOther = await mkTicket(w.url, w.ctrl2, { place_key: "repo-t2", place_label: "Repo T2", title: "T2" });
		const tThird = await mkTicket(w.url, w.humanToken, { place_key: "repo-t3", place_label: "Repo T3", title: "T3" });
		await postUpdate(w.url, w.ctrl1, tReady.id, { state: "ready", text: "ready" });
		await postUpdate(w.url, w.ctrl1, tClosed.id, { state: "closed", text: "done", closed_as: "dropped" });

		const openOnly = await api<TicketListResponse>(w.url, "/api/v1/tickets?open=true", "GET", bearer(w.ctrl1));
		expect(openOnly.body.tickets.map(x => x.ticket.id)).toEqual([tReady.id, tNew.id]);

		const multiState = await api<TicketListResponse>(
			w.url,
			"/api/v1/tickets?state=new&state=closed",
			"GET",
			bearer(w.ctrl1),
		);
		expect(multiState.body.tickets.map(x => x.ticket.id)).toEqual([tNew.id, tClosed.id]);

		const multiPlace = await api<TicketListResponse>(
			w.url,
			"/api/v1/tickets?place=repo-t1&place=repo-t2&open=true",
			"GET",
			bearer(w.humanToken),
		);
		expect(multiPlace.body.tickets.map(x => x.ticket.id)).toEqual([tReady.id, tNew.id, tOther.id]);
		expect(multiPlace.body.tickets.some(x => x.ticket.id === tThird.id)).toBe(false);
	});
});
