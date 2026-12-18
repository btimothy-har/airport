import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { WORKSPACE_GONE } from "../../core/store/tickets/names.ts";

type ErrBody = components["schemas"]["ErrorResponse"];
type MintResp = components["schemas"]["MintTokenResponse"];
type ServerEvent = components["schemas"]["ServerEvent"];
type Ticket = components["schemas"]["Ticket"];
type TicketListResponse = components["schemas"]["TicketListResponse"];
type TicketPlaceListResponse = components["schemas"]["TicketPlaceListResponse"];
type TicketUpdatedEventData = components["schemas"]["TicketUpdatedEventData"];
type TicketCreatedEventData = components["schemas"]["TicketCreatedEventData"];
type TicketView = components["schemas"]["TicketView"];
type PostTicketUpdateResponse = components["schemas"]["PostTicketUpdateResponse"];
type ReleaseAllTicketsResponse = components["schemas"]["ReleaseAllTicketsResponse"];
type ControllerNewsResponse = components["schemas"]["ControllerNewsResponse"];
type ControllerState = components["schemas"]["ControllerState"];
type ScrubContextResponse = components["schemas"]["ScrubContextResponse"];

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
						return { url, proc, humanToken, home };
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

		// Blocked ticket is also held: controller cannot move to ready or closed (409), and unblock preserves claimed_at.
		expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "blocked", text: "waiting" })).status).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "bounce blocked" })).status).toBe(409);
		expect(
			(await postUpdate(w.url, w.ctrl1, t.id, { state: "closed", text: "close blocked", closed_as: "dropped" })).status,
		).toBe(409);
		const unblocked = await postUpdate(w.url, w.pilot1a, t.id, { state: "claimed", text: "back" });
		expect(unblocked.status).toBe(201);
		expect(unblocked.body.ticket.claimed_at).toBe(claimedAt);

		// Done ticket keeps its holder: controller cannot move done -> ready (409).
		expect((await postUpdate(w.url, w.pilot1a, t.id, { state: "done", text: "finished" })).status).toBe(201);
		expect((await postUpdate(w.url, w.ctrl1, t.id, { state: "ready", text: "take back" })).status).toBe(409);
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
	test("controller news selects own-pilot, other-pilot filing, and gone-workspace updates on open tickets in known places", async () => {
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

		// Own pilot: claim/block excluded; done and same-state done included.
		expect((await postUpdate(w.url, w.pilot1a, openA.id, { state: "claimed", text: "claiming" })).status).toBe(201);
		expect((await postUpdate(w.url, w.pilot1a, openA.id, { state: "blocked", text: "waiting" })).status).toBe(201);
		const ownDone = await postUpdate(w.url, w.pilot1a, openA.id, { state: "done", text: "finished" });
		const ownDone2 = await postUpdate(w.url, w.pilot1a, openA.id, { state: "done", text: "added PR" });
		expect([ownDone.status, ownDone2.status]).toEqual([201, 201]);

		// Other tower's pilot claim/done/release in repo-t1 excluded.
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

	test("known places include own tower, flight, and open controller-filed places only, and place filter narrows without expanding scope", async () => {
		const w = await setupWorld();
		await putFlight(w.url, w.ctrl1, "t1", "falcon-1", "repo-flight");
		await putFlight(w.url, w.ctrl2, "t2", "heron-2", "repo-other-flight");
		for (const [tid, pk] of [
			["tf", "repo-flight"],
			["tc", "repo-ctrl"],
			["tcc", "repo-ctrl-closed"],
			["tof", "repo-other-flight"],
			["toc", "repo-other-ctrl"],
		] as const) {
			await mkTower(w.url, w.humanToken, tid, pk);
		}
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

		const uOwn = (await mkTicket(w.url, w.pilot1a, { title: "In tower place" })).id;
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
		expect((await getNews(w.url, w.ctrl1, "t1", "")).body).toEqual(all.body);
		expect((await getNews(w.url, w.ctrl1, "t1", "   ")).body).toEqual(all.body);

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
