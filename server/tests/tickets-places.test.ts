import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";
import type { components } from "../../client/schema.d.ts";
import { mkFlight } from "./tickets-fixture.ts";

type Ticket = components["schemas"]["Ticket"];
type TicketListResponse = components["schemas"]["TicketListResponse"];
type TicketPlaceListResponse = components["schemas"]["TicketPlaceListResponse"];
type TicketView = components["schemas"]["TicketView"];
type LabelListResponse = components["schemas"]["LabelListResponse"];
type AssignTicketResponse = components["schemas"]["AssignTicketResponse"];
type ReleaseAllTicketsResponse = components["schemas"]["ReleaseAllTicketsResponse"];
type ServerEvent = components["schemas"]["ServerEvent"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];

afterEach(async () => {
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup.
		}
	}
	while (temps.length) {
		fs.rmSync(temps.pop()!, { recursive: true, force: true });
	}
});

async function startServer() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-tickets-places-"));
	temps.push(home);
	const urlFile = path.join(home, "server.url");
	const proc = Bun.spawn([BIN, "serve"], {
		env: testServerEnv(home),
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
					const r = await fetch(`${url}/api/v1/health`);
					if (r.ok) {
						const humanToken = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, home, humanToken };
					}
				} catch {
					// Wait until listener accepts connections.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20);
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

async function api<T = unknown>(
	url: string,
	route: string,
	method: string,
	headers: Record<string, string> = {},
	body?: unknown,
): Promise<{ status: number; body: T }> {
	const res = await fetch(`${url}${route}`, {
		method,
		headers: body !== undefined ? { "content-type": "application/json", ...headers } : headers,
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const text = await res.text();
	return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

function bearer(tok: string): Record<string, string> {
	return { authorization: `Bearer ${tok}` };
}

async function mkTower(url: string, humanToken: string, place_key: string): Promise<string> {
	const r = await api<{ id: string }>(url, "/api/v1/towers", "POST", bearer(humanToken), {
		place_key,
		folder: place_key,
	});
	expect(r.status).toBe(201);
	return r.body.id;
}

async function mintToken(
	url: string,
	humanToken: string,
	body: { role: "controller" | "pilot"; tower_id: string; flight_id?: string; terminal_key?: string },
): Promise<string> {
	const { terminal_key, ...reqBody } = body;
	if (reqBody.role === "pilot" && reqBody.flight_id) {
		const fl = await api<{ id: string }>(url, `/api/v1/towers/${reqBody.tower_id}/flights/${reqBody.flight_id}`, "PUT", bearer(humanToken), {
			callsign: reqBody.flight_id, title: reqBody.flight_id, charter: "c", terminal: terminal_key ?? "p1", launched: Date.now(),
			repo: { key: `/work/repo-${reqBody.tower_id}`, label: "repo", main: `/work/repo-${reqBody.tower_id}` },
			copy: { kind: "full", path: `/tmp/wt-${reqBody.flight_id}`, branch: `wt/${reqBody.flight_id}`, base: "main" },
		});
		expect(fl.status).toBe(200);
		reqBody.flight_id = fl.body.id;
	}
	const r = await api<{ token_file: string }>(url, "/api/v1/tokens", "POST", bearer(humanToken), reqBody);
	expect(r.status).toBe(201);
	return fs.readFileSync(r.body.token_file, "utf8").trim();
}

async function mkTicket(
	url: string,
	tok: string,
	body: { place_key: string; place_label?: string; title: string; body?: string; labels?: string[]; waits_for?: number[] },
): Promise<Ticket> {
	const r = await api<Ticket>(url, "/api/v1/tickets", "POST", bearer(tok), {
		place_key: body.place_key,
		place_label: body.place_label ?? body.place_key,
		title: body.title,
		body: body.body ?? "details",
		...(body.labels ? { labels: body.labels } : {}),
		...(body.waits_for ? { waits_for: body.waits_for } : {}),
	});
	expect(r.status).toBe(201);
	return r.body;
}

async function openSse(url: string, tok: string, query = "", extraHeaders: Record<string, string> = {}) {
	const ac = new AbortController();
	const res = await fetch(`${url}/api/v1/events${query}`, { headers: { ...bearer(tok), ...extraHeaders }, signal: ac.signal });
	expect(res.status).toBe(200);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";
	async function nextEvent(timeoutMs = 1500): Promise<ServerEvent | null> {
		const timer = setTimeout(() => ac.abort(), timeoutMs);
		try {
			while (true) {
				const sep = buf.indexOf("\n\n");
				if (sep !== -1) {
					const raw = buf.slice(0, sep);
					buf = buf.slice(sep + 2);
					if (!raw.trim() || raw.startsWith(":")) continue;
					for (const line of raw.split("\n")) {
						if (!line.startsWith("data:")) continue;
						const ev = JSON.parse(line.slice(5).trim()) as ServerEvent;
						if (ev.type !== "inbox_unread_updated") return ev;
					}
				}
				const { value, done } = await reader.read();
				if (done) return null;
				buf += dec.decode(value, { stream: true });
			}
		} catch {
			return null;
		} finally {
			clearTimeout(timer);
		}
	}
	return { nextEvent, close: () => ac.abort() };
}

async function setupPlacesWorld() {
	const s = await startServer();
	const t1 = await mkTower(s.url, s.humanToken, "/work/place-main");
	const t2 = await mkTower(s.url, s.humanToken, "/work/place-other");
	const t3 = await mkTower(s.url, s.humanToken, "/work/place-third");
	const ctrl1 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t1, terminal_key: "ctrl1" });
	await mkFlight(s.url, ctrl1, t1, "f1", "term1", "/work/place-main");
	const pilot1 = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: t1, flight_id: "f1", terminal_key: "term1" });
	const ctrl2 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t2, terminal_key: "ctrl2" });
	await mkFlight(s.url, ctrl2, t2, "f2", "term2", "/work/place-other");
	const pilot2 = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: t2, flight_id: "f2", terminal_key: "term2" });
	const ctrl3 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t3, terminal_key: "ctrl3" });
	return { ...s, t1, t2, t3, ctrl1, pilot1, ctrl2, pilot2, ctrl3 };
}

describe("single-place towers, cross-place controller access, and between-tower isolation", () => {
	test("controller defaults plain list, places list, and labels to the tower's own place (and human ?tower_id= matches)", async () => {
		const w = await setupPlacesWorld();
		const tMain = await mkTicket(w.url, w.ctrl1, { place_key: "/work/place-main", title: "Main", labels: ["core"] });
		await mkTicket(w.url, w.ctrl1, { place_key: "/work/place-filed", title: "Filed elsewhere", labels: ["extra"] });
		await mkTicket(w.url, w.humanToken, { place_key: "/work/place-other", title: "Other", labels: ["other"] });

		const listDefault = await api<TicketListResponse>(w.url, "/api/v1/tickets", "GET", bearer(w.ctrl1));
		expect(listDefault.status).toBe(200);
		expect(listDefault.body.tickets.map(t => t.ticket.id)).toEqual([tMain.id]);

		const places = await api<TicketPlaceListResponse>(w.url, "/api/v1/tickets/places", "GET", bearer(w.ctrl1));
		expect(places.body.places.map(p => p.key)).toEqual(["/work/place-main"]);

		const labels = await api<LabelListResponse>(w.url, "/api/v1/labels", "GET", bearer(w.ctrl1));
		expect(labels.body.labels.map(l => l.name)).toEqual(["core"]);

		const humanTower = await api<TicketListResponse>(w.url, `/api/v1/tickets?tower_id=${w.t1}`, "GET", bearer(w.humanToken));
		expect(humanTower.body.tickets.map(t => t.ticket.id)).toEqual([tMain.id]);
	});

	test("controller lists explicit ?place= for tickets and labels, and is refused cross-tower ?tower_id=", async () => {
		const w = await setupPlacesWorld();
		const tFiled = await mkTicket(w.url, w.ctrl1, { place_key: "/work/place-filed", title: "Filed elsewhere", labels: ["extra"] });

		const listExplicit = await api<TicketListResponse>(w.url, `/api/v1/tickets?place=${encodeURIComponent("/work/place-filed")}`, "GET", bearer(w.ctrl1));
		expect(listExplicit.status).toBe(200);
		expect(listExplicit.body.tickets.map(t => t.ticket.id)).toEqual([tFiled.id]);

		const labelsExplicit = await api<LabelListResponse>(w.url, `/api/v1/labels?place=${encodeURIComponent("/work/place-filed")}`, "GET", bearer(w.ctrl1));
		expect(labelsExplicit.status).toBe(200);
		expect(labelsExplicit.body.labels.map(l => l.name)).toEqual(["extra"]);

		expect((await api(w.url, `/api/v1/tickets?tower_id=${w.t2}`, "GET", bearer(w.ctrl1))).status).toBe(403);
	});

	test("controller files in another place and reaches tickets there by id (read, update, metadata, assign, withdraw, label colour)", async () => {
		const w = await setupPlacesWorld();
		const tMain = await mkTicket(w.url, w.ctrl1, { place_key: "/work/place-main", title: "Main" });
		const tElsewhere = await mkTicket(w.url, w.ctrl1, { place_key: "/work/place-other", title: "Elsewhere", labels: ["remote"] });

		expect((await api<TicketView>(w.url, `/api/v1/tickets/${tElsewhere.id}`, "GET", bearer(w.ctrl1))).status).toBe(200);
		expect((await api(w.url, `/api/v1/tickets/${tElsewhere.id}/updates`, "POST", bearer(w.ctrl1), { state: "ready", text: "go" })).status).toBe(201);
		expect((await api(w.url, `/api/v1/tickets/${tElsewhere.id}/metadata`, "PATCH", bearer(w.ctrl1), { waits_for: [tMain.id] })).status).toBe(200);

		const assigned = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${tElsewhere.id}/assignment`, "PUT", bearer(w.ctrl1), {
			terminal_key: "term1",
		});
		expect(assigned.status).toBe(200);
		expect(assigned.body.recorded).toBe(true);
		expect(assigned.body.ticket.assigned_to).toBe("term1");

		const withdrawn = await api<Ticket>(w.url, `/api/v1/tickets/${tElsewhere.id}/assignment`, "DELETE", bearer(w.ctrl1));
		expect(withdrawn.status).toBe(200);
		expect(withdrawn.body.assigned_to).toBeNull();

		expect((await api(w.url, "/api/v1/labels/remote", "PATCH", bearer(w.ctrl1), { colour: "cyan" })).status).toBe(200);
	});

	test("controller release-all releases its own tower's holder", async () => {
		const w = await setupPlacesWorld();
		const tMain = await mkTicket(w.url, w.ctrl1, { place_key: "/work/place-main", title: "Held" });
		await api(w.url, `/api/v1/tickets/${tMain.id}/updates`, "POST", bearer(w.ctrl1), { state: "ready", text: "go" });
		await api(w.url, `/api/v1/tickets/${tMain.id}/updates`, "POST", bearer(w.pilot1), { state: "claimed", text: "mine" });

		const rel = await api<ReleaseAllTicketsResponse>(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl1), {
			holder: `${w.t1}/f1@term1`,
			reason: "flight ended",
		});
		expect(rel.status).toBe(200);
		expect(rel.body.tickets.map(t => t.id)).toEqual([tMain.id]);
	});

	test("pilot is held to its tower's own place for list, labels, file, update, and label metadata", async () => {
		const w = await setupPlacesWorld();
		const tOwn = await mkTicket(w.url, w.ctrl1, { place_key: "/work/place-main", title: "Own", labels: ["tw"] });
		const tOther = await mkTicket(w.url, w.ctrl1, { place_key: "/work/place-other", title: "Other", labels: ["oth"] });
		await api(w.url, `/api/v1/tickets/${tOwn.id}/updates`, "POST", bearer(w.ctrl1), { state: "ready", text: "ready" });
		await api(w.url, `/api/v1/tickets/${tOther.id}/updates`, "POST", bearer(w.ctrl1), { state: "ready", text: "ready" });

		const listPilot = await api<TicketListResponse>(w.url, "/api/v1/tickets", "GET", bearer(w.pilot1));
		expect(listPilot.body.tickets.map(t => t.ticket.id)).toEqual([tOwn.id]);
		expect((await api(w.url, `/api/v1/tickets?place=${encodeURIComponent("/work/place-other")}`, "GET", bearer(w.pilot1))).status).toBe(403);
		expect((await api(w.url, "/api/v1/labels", "GET", bearer(w.pilot1))).body).toEqual({
			labels: [expect.objectContaining({ name: "tw", open: 1 })],
		});
		expect(
			(await api(w.url, "/api/v1/tickets", "POST", bearer(w.pilot1), { place_key: "/work/place-other", place_label: "O", title: "No", body: "No" })).status,
		).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${tOther.id}/updates`, "POST", bearer(w.pilot1), { state: "claimed", text: "no" })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${tOther.id}/metadata`, "PATCH", bearer(w.pilot1), { labels: ["x"] })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${tOwn.id}/updates`, "POST", bearer(w.pilot1), { state: "claimed", text: "yes" })).status).toBe(201);
	});

	test("pilot reads any ticket by id and files in its own place with waits_for pointing to another place", async () => {
		const w = await setupPlacesWorld();
		const tOther = await mkTicket(w.url, w.ctrl1, { place_key: "/work/place-other", title: "Upstream" });

		const readOther = await api<TicketView>(w.url, `/api/v1/tickets/${tOther.id}`, "GET", bearer(w.pilot1));
		expect(readOther.status).toBe(200);
		expect(readOther.body.ticket.id).toBe(tOther.id);

		const filed = await api<Ticket>(w.url, "/api/v1/tickets", "POST", bearer(w.pilot1), {
			place_key: "/work/place-main",
			place_label: "Main",
			title: "Waits on other place",
			body: "Yes",
			waits_for: [tOther.id],
		});
		expect(filed.status).toBe(201);
		const view = await api<TicketView>(w.url, `/api/v1/tickets/${filed.body.id}`, "GET", bearer(w.pilot1));
		expect(view.status).toBe(200);
		expect(view.body.waits_for.map(ref => ref.id)).toEqual([tOther.id]);
	});

	test.each([
		["pilot claim on claimed", "claimed", "pilot2", "POST", "/updates", { state: "claimed", text: "steal" }],
		["controller same-state claimed", "claimed", "ctrl2", "POST", "/updates", { state: "claimed", text: "intrude" }],
		["pilot block on claimed", "claimed", "pilot2", "POST", "/updates", { state: "blocked", text: "no" }],
		["pilot done on claimed", "claimed", "pilot2", "POST", "/updates", { state: "done", text: "no" }],
		["controller release on claimed", "claimed", "ctrl2", "POST", "/updates", { state: "ready", text: "release" }],
		["controller withdraw on claimed", "claimed", "ctrl2", "DELETE", "/assignment", undefined],
		["controller assign with seen_holder on claimed", "claimed", "ctrl2", "PUT", "/assignment", (t1: string) => ({ terminal_key: "term2", seen_holder: `${t1}/f1@term1` })],
		["controller same-state blocked", "blocked", "ctrl2", "POST", "/updates", { state: "blocked", text: "note" }],
		["pilot claim on human-assigned blocked", "blocked_assigned", "pilot2", "POST", "/updates", { state: "claimed", text: "hijack" }],
	] as const)(
		"between-tower isolation refuses %s with 403",
		async (_label, setupState, callerKey, method, suffix, body) => {
			const w = await setupPlacesWorld();
			const shared = await mkTicket(w.url, w.ctrl1, { place_key: "/work/place-main", title: "Shared" });
			await api(w.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(w.ctrl1), { state: "ready", text: "ready" });
			await api(w.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(w.pilot1), { state: "claimed", text: "t1 working" });
			if (setupState === "blocked" || setupState === "blocked_assigned") {
				await api(w.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(w.pilot1), { state: "blocked", text: "waiting" });
			}
			if (setupState === "blocked_assigned") {
				await api(w.url, `/api/v1/tickets/${shared.id}/assignment`, "PUT", bearer(w.humanToken), {
					terminal_key: "term2",
					seen_holder: `${w.t1}/f1@term1`,
				});
			}

			const tok = callerKey === "ctrl2" ? w.ctrl2 : w.pilot2;
			const payload = typeof body === "function" ? body(w.t1) : body;
			const res = await api(w.url, `/api/v1/tickets/${shared.id}${suffix}`, method, bearer(tok), payload);
			expect(res.status).toBe(403);
		},
	);

	test("another tower's controller may note on and close a done ticket", async () => {
		const w = await setupPlacesWorld();
		const shared = await mkTicket(w.url, w.ctrl1, { place_key: "/work/place-main", title: "Shared done" });
		await api(w.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(w.ctrl1), { state: "ready", text: "ready" });
		await api(w.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(w.pilot1), { state: "claimed", text: "working" });
		await api(w.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(w.pilot1), { state: "done", text: "finished" });

		const noted = await api(w.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(w.ctrl2), { state: "done", text: "noted" });
		expect(noted.status).toBe(201);
		const closed = await api(w.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(w.ctrl2), {
			state: "closed",
			closed_as: "completed",
			text: "close",
		});
		expect(closed.status).toBe(201);
	});

	test("controller cannot release-all another tower's holder or assign to another tower's terminal", async () => {
		const w = await setupPlacesWorld();
		const unheld = await mkTicket(w.url, w.ctrl1, { place_key: "/work/place-main", title: "Unheld" });

		const rel = await api(w.url, "/api/v1/tickets/release-all", "POST", bearer(w.ctrl2), {
			holder: `${w.t1}/f1@term1`,
			reason: "cross tower",
		});
		expect(rel.status).toBe(403);

		const badAssign = await api(w.url, `/api/v1/tickets/${unheld.id}/assignment`, "PUT", bearer(w.ctrl2), {
			terminal_key: "term1",
		});
		expect(badAssign.status).toBe(403);
	});

	test.each([
		["ticket_created", "create"],
		["ticket_updated", "update"],
		["ticket_metadata_updated", "metadata"],
		["ticket_assigned", "assign"],
	] as const)(
		"cross-place actions: live SSE delivers %s to owning tower (?tower_id=t1) and never to third tower",
		async (expectedType, action) => {
			const w = await setupPlacesWorld();
			const base = action === "create" ? null : await mkTicket(w.url, w.ctrl2, { place_key: "/work/place-main", title: "Base" });
			if (action === "assign") {
				await api(w.url, `/api/v1/tickets/${base!.id}/updates`, "POST", bearer(w.ctrl2), { state: "ready", text: "ready" });
			}
			const sse1 = await openSse(w.url, w.ctrl1, `?tower_id=${w.t1}`);
			const sse3 = await openSse(w.url, w.ctrl3, `?tower_id=${w.t3}`);
			try {
				if (action === "create") {
					await mkTicket(w.url, w.ctrl2, { place_key: "/work/place-main", title: "New" });
				} else if (action === "update") {
					await api(w.url, `/api/v1/tickets/${base!.id}/updates`, "POST", bearer(w.ctrl2), { state: "ready", text: "ready" });
				} else if (action === "metadata") {
					await api(w.url, `/api/v1/tickets/${base!.id}/metadata`, "PATCH", bearer(w.ctrl2), { labels: ["shared"] });
				} else {
					await api(w.url, `/api/v1/tickets/${base!.id}/assignment`, "PUT", bearer(w.ctrl2), { terminal_key: "term2" });
				}

				const ev1 = await sse1.nextEvent();
				expect(ev1?.type).toBe(expectedType);

				// Positive control for t3: ctrl3 files in place-third and sse3's very first event is that ticket.
				const t3Own = await mkTicket(w.url, w.ctrl3, { place_key: "/work/place-third", title: "T3 own" });
				const ev3First = await sse3.nextEvent();
				expect(ev3First?.type).toBe("ticket_created");
				expect(ev3First?.data).toMatchObject({ ticket_id: t3Own.id });
			} finally {
				sse1.close();
				sse3.close();
			}
		},
	);

	test("cross-place actions: Last-Event-ID SSE replay delivers all four ticket event types to owning tower (?tower_id=t1)", async () => {
		const w = await setupPlacesWorld();
		const sseLive = await openSse(w.url, w.ctrl1, `?tower_id=${w.t1}`);
		let firstId = 0;
		try {
			const shared = await mkTicket(w.url, w.ctrl2, { place_key: "/work/place-main", title: "Replay" });
			const ev1 = await sseLive.nextEvent();
			expect(ev1?.type).toBe("ticket_created");
			firstId = ev1!.id;

			await api(w.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(w.ctrl2), { state: "ready", text: "ready" });
			await api(w.url, `/api/v1/tickets/${shared.id}/metadata`, "PATCH", bearer(w.ctrl2), { labels: ["shared"] });
			await api(w.url, `/api/v1/tickets/${shared.id}/assignment`, "PUT", bearer(w.ctrl2), { terminal_key: "term2" });
		} finally {
			sseLive.close();
		}

		const sseReplay = await openSse(w.url, w.ctrl1, `?tower_id=${w.t1}`, { "last-event-id": String(firstId - 1) });
		try {
			const replayed: string[] = [];
			for (let i = 0; i < 4; i++) {
				const ev = await sseReplay.nextEvent();
				if (ev) replayed.push(ev.type);
			}
			expect(replayed).toEqual(["ticket_created", "ticket_updated", "ticket_metadata_updated", "ticket_assigned"]);
		} finally {
			sseReplay.close();
		}
	});

	test.each([
		["a .git segment", "/work/repo/.git"],
		["a nested .git segment", "/work/repo/.git/modules/sub"],
		["a legacy folder: prefix", "folder:/work/notes"],
		["a bare non-path name", "repo-a"],
		["a trailing slash", "/work/repo/"],
		["the filesystem root", "/"],
		["an empty path segment", "/work//repo"],
		["a parent-directory segment", "/work/../repo"],
		["leading whitespace", " /work/repo"],
		["trailing whitespace", "/work/repo "],
	] as const)("refuses malformed place_key (%s) with 400 on tower and ticket creation without creating rows", async (_label, badPlaceKey) => {
		const s = await startServer();
		const towerRes = await api<{ error: string }>(s.url, "/api/v1/towers", "POST", bearer(s.humanToken), {
			place_key: badPlaceKey,
			folder: "/tmp/bad",
		});
		expect(towerRes.status).toBe(400);
		expect(towerRes.body.error).toBe("bad_request");

		const ticketRes = await api<{ error: string }>(s.url, "/api/v1/tickets", "POST", bearer(s.humanToken), {
			place_key: badPlaceKey,
			place_label: "Bad",
			title: "Bad place",
			body: "Details",
		});
		expect(ticketRes.status).toBe(400);
		expect(ticketRes.body.error).toBe("bad_request");

		const towers = await api<{ towers: unknown[] }>(s.url, "/api/v1/towers", "GET", bearer(s.humanToken));
		expect(towers.status).toBe(200);
		expect(towers.body.towers).toEqual([]);

		const tickets = await api<TicketListResponse>(s.url, "/api/v1/tickets", "GET", bearer(s.humanToken));
		expect(tickets.status).toBe(200);
		expect(tickets.body.tickets).toEqual([]);
	});

	test("accepts a folder whose name ends in .git on tower and ticket creation", async () => {
		const s = await startServer();
		const towerRes = await api<{ place_key: string }>(s.url, "/api/v1/towers", "POST", bearer(s.humanToken), {
			place_key: "/work/site.git",
			folder: "/work/site.git",
		});
		expect(towerRes.status).toBe(201);
		expect(towerRes.body.place_key).toBe("/work/site.git");

		const ticketRes = await api<{ place_key: string }>(s.url, "/api/v1/tickets", "POST", bearer(s.humanToken), {
			place_key: "/work/site.git",
			place_label: "site.git",
			title: "Site work",
			body: "Details",
		});
		expect(ticketRes.status).toBe(201);
		expect(ticketRes.body.place_key).toBe("/work/site.git");
	});

	test.each([
		["ticket list", (bad: string) => `/api/v1/tickets?place=${encodeURIComponent(bad)}`],
		["labels list", (bad: string) => `/api/v1/labels?place=${encodeURIComponent(bad)}`],
	] as const)("refuses invalid place query filter on %s with 400", async (_label, pathFor) => {
		const s = await startServer();
		for (const bad of ["/work/repo/.git", "folder:/work/notes", " /work/repo"]) {
			const res = await api<{ error: string }>(s.url, pathFor(bad), "GET", bearer(s.humanToken));
			expect(res.status).toBe(400);
			expect(res.body.error).toBe("bad_request");
		}
	});

	test("a replacement tower at the same folder sees and lets its pilot claim tickets from an ended tower", async () => {
		const s = await startServer();
		const t1 = await mkTower(s.url, s.humanToken, "/work/shared");
		const ctrl1 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t1, terminal_key: "ctrl1" });

		const filed = await mkTicket(s.url, ctrl1, { place_key: "/work/shared", title: "Shared work" });
		const ready = await api(s.url, `/api/v1/tickets/${filed.id}/updates`, "POST", bearer(ctrl1), { state: "ready", text: "go" });
		expect(ready.status).toBe(201);

		const db = new Database(path.join(s.home, "airport.db"));
		try {
			db.query("UPDATE tower_state SET ended_at = (SELECT created_at FROM towers WHERE id = tower_id) WHERE tower_id = ?").run(t1);
		} finally {
			db.close();
		}

		const t2 = await mkTower(s.url, s.humanToken, "/work/shared");
		const ctrl2 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t2, terminal_key: "ctrl2" });
		await mkFlight(s.url, ctrl2, t2, "f2", "term2", "/work/shared");
		const pilot2 = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: t2, flight_id: "f2", terminal_key: "term2" });
		const listed = await api<TicketListResponse>(s.url, "/api/v1/tickets", "GET", bearer(ctrl2));
		expect(listed.status).toBe(200);
		expect(listed.body.tickets.map(t => t.ticket.id)).toEqual([filed.id]);

		const claimed = await api<{ ticket: Ticket }>(s.url, `/api/v1/tickets/${filed.id}/updates`, "POST", bearer(pilot2), { state: "claimed", text: "taking it" });
		expect(claimed.status).toBe(201);
		expect(claimed.body.ticket).toMatchObject({ state: "claimed", holder: `${t2}/f2@term2` });
	});

	test("a tower at a nested folder does not see or allow its pilot to list or claim tickets from its parent folder", async () => {
		const s = await startServer();
		const tParent = await mkTower(s.url, s.humanToken, "/work/mono");
		const tNested = await mkTower(s.url, s.humanToken, "/work/mono/packages/app");
		const ctrlParent = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: tParent, terminal_key: "ctrl-p" });
		const ctrlNested = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: tNested, terminal_key: "ctrl-n" });
		await mkFlight(s.url, ctrlNested, tNested, "f1", "term-n", "/work/mono/packages/app");
		const pilotNested = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: tNested, flight_id: "f1", terminal_key: "term-n" });
		const parentTicket = await mkTicket(s.url, ctrlParent, { place_key: "/work/mono", title: "Parent work" });
		expect((await api(s.url, `/api/v1/tickets/${parentTicket.id}/updates`, "POST", bearer(ctrlParent), { state: "ready", text: "go" })).status).toBe(201);

		const nestedList = await api<TicketListResponse>(s.url, "/api/v1/tickets", "GET", bearer(ctrlNested));
		expect(nestedList.status).toBe(200);
		expect(nestedList.body.tickets).toEqual([]);

		const pilotDefaultList = await api<TicketListResponse>(s.url, "/api/v1/tickets", "GET", bearer(pilotNested));
		expect(pilotDefaultList.status).toBe(200);
		expect(pilotDefaultList.body.tickets).toEqual([]);

		expect((await api(s.url, `/api/v1/tickets?place=${encodeURIComponent("/work/mono")}`, "GET", bearer(pilotNested))).status).toBe(403);
		expect((await api(s.url, `/api/v1/tickets/${parentTicket.id}/updates`, "POST", bearer(pilotNested), { state: "claimed", text: "nested claim" })).status).toBe(403);
	});
});
