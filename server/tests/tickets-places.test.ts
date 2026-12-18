import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";

type Ticket = components["schemas"]["Ticket"];
type TicketListResponse = components["schemas"]["TicketListResponse"];
type TicketPlaceListResponse = components["schemas"]["TicketPlaceListResponse"];
type TicketView = components["schemas"]["TicketView"];
type LabelListResponse = components["schemas"]["LabelListResponse"];
type AssignTicketResponse = components["schemas"]["AssignTicketResponse"];
type ReleaseAllTicketsResponse = components["schemas"]["ReleaseAllTicketsResponse"];
type ServerEvent = components["schemas"]["ServerEvent"];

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

async function mkTower(url: string, humanToken: string, id: string, place_key: string) {
	const r = await api(url, "/api/v1/towers", "POST", bearer(humanToken), {
		id,
		place_key,
		place_path: `/tmp/${place_key}`,
	});
	expect(r.status).toBe(201);
}

async function mintToken(
	url: string,
	humanToken: string,
	body: { role: "controller" | "pilot"; tower_id: string; flight_id?: string; terminal_key: string },
): Promise<string> {
	const r = await api<{ token_file: string }>(url, "/api/v1/tokens", "POST", bearer(humanToken), body);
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
						if (line.startsWith("data:")) return JSON.parse(line.slice(5).trim()) as ServerEvent;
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

describe("single-place towers, cross-place controller access, and shared-place isolation", () => {
	test("controller defaults list, places, and labels to tower's own place, while filing, explicit ?place=, by-id actions, and release-all work across places", async () => {
		const s = await startServer();
		await mkTower(s.url, s.humanToken, "t1", "repo-main");
		await mkTower(s.url, s.humanToken, "t-other", "repo-other");

		const ctrl1 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: "t1", terminal_key: "ctrl1" });
		const pilot1 = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "term1" });

		const tMain = await mkTicket(s.url, ctrl1, { place_key: "repo-main", title: "Main", labels: ["core"] });
		const tFiledElsewhere = await mkTicket(s.url, ctrl1, { place_key: "repo-filed", title: "Filed elsewhere", labels: ["extra"] });
		const tOther = await mkTicket(s.url, s.humanToken, { place_key: "repo-other", title: "Other", labels: ["other"] });

		// Plain controller list, places list, and labels answer ONLY the tower's own place (repo-main).
		const listDefault = await api<TicketListResponse>(s.url, "/api/v1/tickets", "GET", bearer(ctrl1));
		expect(listDefault.status).toBe(200);
		expect(listDefault.body.tickets.map(t => t.ticket.id)).toEqual([tMain.id]);

		const places = await api<TicketPlaceListResponse>(s.url, "/api/v1/tickets/places", "GET", bearer(ctrl1));
		expect(places.body.places.map(p => p.key)).toEqual(["repo-main"]);

		const labels = await api<LabelListResponse>(s.url, "/api/v1/labels", "GET", bearer(ctrl1));
		expect(labels.body.labels.map(l => l.name)).toEqual(["core"]);

		// Explicit ?place= is allowed on list and labels; another tower_id is refused with 403.
		const listExplicit = await api<TicketListResponse>(s.url, "/api/v1/tickets?place=repo-filed", "GET", bearer(ctrl1));
		expect(listExplicit.status).toBe(200);
		expect(listExplicit.body.tickets.map(t => t.ticket.id)).toEqual([tFiledElsewhere.id]);
		const labelsExplicit = await api<LabelListResponse>(s.url, "/api/v1/labels?place=repo-filed", "GET", bearer(ctrl1));
		expect(labelsExplicit.status).toBe(200);
		expect(labelsExplicit.body.labels.map(l => l.name)).toEqual(["extra"]);
		expect((await api(s.url, "/api/v1/tickets?tower_id=t-other", "GET", bearer(ctrl1))).status).toBe(403);

		// Human ?tower_id=t1 resolves to t1's own place only.
		const humanTower = await api<TicketListResponse>(s.url, "/api/v1/tickets?tower_id=t1", "GET", bearer(s.humanToken));
		expect(humanTower.body.tickets.map(t => t.ticket.id)).toEqual([tMain.id]);

		// Controller can promote/update tickets in any place, and release-all releases its own tower's holder.
		expect((await api(s.url, `/api/v1/tickets/${tOther.id}/updates`, "POST", bearer(ctrl1), { state: "ready", text: "go" })).status).toBe(201);
		expect((await api(s.url, `/api/v1/tickets/${tMain.id}/updates`, "POST", bearer(ctrl1), { state: "ready", text: "go" })).status).toBe(201);
		expect((await api(s.url, `/api/v1/tickets/${tMain.id}/updates`, "POST", bearer(pilot1), { state: "claimed", text: "mine" })).status).toBe(201);
		const rel = await api<ReleaseAllTicketsResponse>(s.url, "/api/v1/tickets/release-all", "POST", bearer(ctrl1), {
			holder: "t1/f1@term1",
			reason: "flight ended",
		});
		expect(rel.status).toBe(200);
		expect(rel.body.tickets.map(t => t.id)).toEqual([tMain.id]);
	});

	test("pilot is scoped to its tower's own place for list/file/update/labels/metadata, while reading any ticket by id and filing with cross-place waits_for", async () => {
		const s = await startServer();
		await mkTower(s.url, s.humanToken, "t1", "repo-tower");

		const ctrl1 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: "t1", terminal_key: "ctrl1" });
		const pilot1 = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: "t1",
			flight_id: "f1",
			terminal_key: "term1",
		});

		const tTower = await mkTicket(s.url, ctrl1, { place_key: "repo-tower", title: "Tower ticket", labels: ["tw"] });
		const tOther = await mkTicket(s.url, ctrl1, { place_key: "repo-other", title: "Other repo ticket", labels: ["oth"] });
		await api(s.url, `/api/v1/tickets/${tTower.id}/updates`, "POST", bearer(ctrl1), { state: "ready", text: "ready" });
		await api(s.url, `/api/v1/tickets/${tOther.id}/updates`, "POST", bearer(ctrl1), { state: "ready", text: "ready" });

		// Pilot lists, labels, files, updates, and edits labels ONLY in repo-tower (refused in repo-other).
		const listPilot = await api<TicketListResponse>(s.url, "/api/v1/tickets", "GET", bearer(pilot1));
		expect(listPilot.body.tickets.map(t => t.ticket.id)).toEqual([tTower.id]);
		expect((await api(s.url, "/api/v1/tickets?place=repo-other", "GET", bearer(pilot1))).status).toBe(403);
		expect((await api(s.url, "/api/v1/labels", "GET", bearer(pilot1))).body).toEqual({
			labels: [expect.objectContaining({ name: "tw", open: 1 })],
		});
		expect((await api(s.url, "/api/v1/tickets", "POST", bearer(pilot1), { place_key: "repo-other", place_label: "O", title: "No", body: "No" })).status).toBe(403);
		expect((await api(s.url, `/api/v1/tickets/${tOther.id}/updates`, "POST", bearer(pilot1), { state: "claimed", text: "no" })).status).toBe(403);
		expect((await api(s.url, `/api/v1/tickets/${tOther.id}/metadata`, "PATCH", bearer(pilot1), { labels: ["x"] })).status).toBe(403);
		expect((await api(s.url, `/api/v1/tickets/${tTower.id}/updates`, "POST", bearer(pilot1), { state: "claimed", text: "yes" })).status).toBe(201);

		// Pilot may file in its own tower's place with waits_for referencing a ticket in another place, and read any ticket by id.
		const pilotFiledCrossWait = await api<Ticket>(s.url, "/api/v1/tickets", "POST", bearer(pilot1), {
			place_key: "repo-tower",
			place_label: "T",
			title: "Waits on other repo",
			body: "Yes",
			waits_for: [tOther.id],
		});
		expect(pilotFiledCrossWait.status).toBe(201);
		const pilotFiledView = await api<TicketView>(s.url, `/api/v1/tickets/${pilotFiledCrossWait.body.id}`, "GET", bearer(pilot1));
		expect(pilotFiledView.status).toBe(200);
		expect(pilotFiledView.body.waits_for.map(w => w.id)).toEqual([tOther.id]);

		const readOther = await api<TicketView>(s.url, `/api/v1/tickets/${tOther.id}`, "GET", bearer(pilot1));
		expect(readOther.status).toBe(200);
		expect(readOther.body.ticket.id).toBe(tOther.id);
	});

	test("two towers sharing a place isolate held tickets, assignments, and release-all, while SSE delivers all 4 ticket event types to both towers and not a third", async () => {
		const s = await startServer();
		await mkTower(s.url, s.humanToken, "t1", "repo-shared");
		await mkTower(s.url, s.humanToken, "t2", "repo-shared");
		await mkTower(s.url, s.humanToken, "t3", "repo-t3");

		const ctrl1 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: "t1", terminal_key: "ctrl1" });
		const pilot1 = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "term1" });
		const ctrl2 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: "t2", terminal_key: "ctrl2" });
		const pilot2 = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: "t2", flight_id: "f2", terminal_key: "term2" });
		const ctrl3 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: "t3", terminal_key: "ctrl3" });

		// Subscribe with explicit ?tower_id=t2 so non-human ?tower_id filtering is also exercised.
		const sse2 = await openSse(s.url, ctrl2, "?tower_id=t2");
		const sse3 = await openSse(s.url, ctrl3, "?tower_id=t3");
		try {
			// 1. ticket_created reaches t2 (same own place), never t3.
			const shared = await mkTicket(s.url, ctrl1, { place_key: "repo-shared", title: "Shared work" });
			const evCreated = await sse2.nextEvent();
			expect(evCreated?.type).toBe("ticket_created");

			// 2. ticket_updated reaches t2 (promote + claim).
			await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(ctrl1), { state: "ready", text: "ready" });
			const evReady = await sse2.nextEvent();
			expect(evReady?.type).toBe("ticket_updated");
			await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(pilot1), { state: "claimed", text: "t1 working" });
			const evClaimed = await sse2.nextEvent();
			expect(evClaimed?.type).toBe("ticket_updated");

			// 3. ticket_metadata_updated reaches t2.
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/metadata`, "PATCH", bearer(ctrl1), { labels: ["shared"] })).status).toBe(200);
			const evMeta = await sse2.nextEvent();
			expect(evMeta?.type).toBe("ticket_metadata_updated");

			// 4. ticket_assigned reaches t2.
			const unheld = await mkTicket(s.url, ctrl1, { place_key: "repo-shared", title: "Unheld" });
			expect((await sse2.nextEvent())?.type).toBe("ticket_created");
			expect((await api(s.url, `/api/v1/tickets/${unheld.id}/assignment`, "PUT", bearer(ctrl1), { terminal_key: "term1" })).status).toBe(200);
			const evAssigned = await sse2.nextEvent();
			expect(evAssigned?.type).toBe("ticket_assigned");

			// Positive control for t3: ctrl3 files in repo-t3 and sse3's very first event is that ticket (zero shared-place events preceded it).
			const t3Own = await mkTicket(s.url, ctrl3, { place_key: "repo-t3", title: "T3 own" });
			const ev3First = await sse3.nextEvent();
			expect(ev3First?.type).toBe("ticket_created");
			expect(ev3First?.data).toMatchObject({ ticket_id: t3Own.id });

			// Replay path: Last-Event-ID before evCreated replays all 4 ticket event types for t2 (?tower_id=t2).
			const sse2Replay = await openSse(s.url, ctrl2, "?tower_id=t2", { "last-event-id": String(evCreated!.id - 1) });
			try {
				const replayed: string[] = [];
				for (let i = 0; i < 6; i++) {
					const ev = await sse2Replay.nextEvent();
					if (ev) replayed.push(ev.type);
				}
				expect(replayed).toEqual([
					"ticket_created",
					"ticket_updated",
					"ticket_updated",
					"ticket_metadata_updated",
					"ticket_created",
					"ticket_assigned",
				]);
			} finally {
				sse2Replay.close();
			}

			// Between-tower guards: t2 cannot claim, write same-state, block, mark done, release, close, withdraw, or release-all t1's held ticket.
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(pilot2), { state: "claimed", text: "steal" })).status).toBe(403);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(ctrl2), { state: "claimed", text: "intrude" })).status).toBe(403);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(pilot2), { state: "blocked", text: "no" })).status).toBe(403);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(pilot2), { state: "done", text: "no" })).status).toBe(403);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(ctrl2), { state: "ready", text: "release" })).status).toBe(403);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/assignment`, "DELETE", bearer(ctrl2))).status).toBe(403);
			expect((await api(s.url, "/api/v1/tickets/release-all", "POST", bearer(ctrl2), { holder: "t1/f1@term1", reason: "no" })).status).toBe(403);

			// t2 cannot overwrite t1's holder on PUT /assignment (even with seen_holder) and cannot assign to t1's terminal.
			const badAssignHolder = await api<AssignTicketResponse>(s.url, `/api/v1/tickets/${shared.id}/assignment`, "PUT", bearer(ctrl2), {
				terminal_key: "term2",
				seen_holder: "t1/f1@term1",
			});
			expect(badAssignHolder.status).toBe(403);
			const badAssignTerm = await api(s.url, `/api/v1/tickets/${unheld.id}/assignment`, "PUT", bearer(ctrl2), {
				terminal_key: "term1",
			});
			expect(badAssignTerm.status).toBe(403);

			// Blocked→Blocked, Blocked→Claimed (even if human-assigned to term2), Done→Done, and Done→Closed by t2 on t1's flight's ticket are all refused (403).
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(pilot1), { state: "blocked", text: "waiting" })).status).toBe(201);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(ctrl2), { state: "blocked", text: "ctrl2 note" })).status).toBe(403);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/assignment`, "PUT", bearer(s.humanToken), { terminal_key: "term2", seen_holder: "t1/f1@term1" })).status).toBe(200);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(pilot2), { state: "claimed", text: "hijack blocked" })).status).toBe(403);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(pilot1), { state: "done", text: "finished" })).status).toBe(201);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(ctrl2), { state: "done", text: "ctrl2 note" })).status).toBe(403);
			expect(
				(
					await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(ctrl2), {
						state: "closed",
						closed_as: "completed",
						text: "ctrl2 close",
					})
				).status,
			).toBe(403);
		} finally {
			sse2.close();
			sse3.close();
		}
	});
});
