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

async function mkFlight(url: string, humanToken: string, towerId: string, flightId: string, repoKey: string, terminal: string) {
	const r = await api(url, `/api/v1/towers/${towerId}/flights/${flightId}`, "PUT", bearer(humanToken), {
		id: flightId,
		title: `Flight ${flightId}`,
		charter: "Work",
		repo: { key: repoKey, label: repoKey, main: `/tmp/${repoKey}` },
		terminal,
		launched: Date.now(),
		copy: { path: `/tmp/wt/${flightId}`, branch: `feat/${flightId}`, base: "main" },
	});
	expect(r.status).toBe(200);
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

async function openSse(url: string, tok: string, query = "") {
	const ac = new AbortController();
	const res = await fetch(`${url}/api/v1/events${query}`, { headers: bearer(tok), signal: ac.signal });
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

describe("multi-place towers, flight-scoped pilots, and shared-place isolation", () => {
	test("controller works across places: derives tower_places (own, flights, filed, taken_from), lists explicit place, and release-all covers all places", async () => {
		const s = await startServer();
		await mkTower(s.url, s.humanToken, "t-old", "repo-main");
		await mkTower(s.url, s.humanToken, "t1", "repo-main");
		await mkTower(s.url, s.humanToken, "t-other", "repo-unrelated");

		const ctrlOld = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: "t-old", terminal_key: "ctrl-old" });
		const ctrl1 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: "t1", terminal_key: "ctrl1" });
		const pilotSecond = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: "t1",
			flight_id: "f-second",
			terminal_key: "term-second",
		});

		// t-old files in repo-inherited; then t1 takes up t-old's controller.
		const tInherited = await mkTicket(s.url, ctrlOld, { place_key: "repo-inherited", title: "Inherited", labels: ["legacy"] });
		const takeUp = await api(s.url, "/api/v1/towers/t1/controller/take-up", "POST", bearer(s.humanToken), {
			from_tower_id: "t-old",
		});
		expect(takeUp.status).toBe(204);

		// Register flight f-second in repo-flight, and file tickets in repo-main, repo-filed, repo-flight, and repo-unrelated.
		await mkFlight(s.url, s.humanToken, "t1", "f-second", "repo-flight", "term-second");
		const tMain = await mkTicket(s.url, ctrl1, { place_key: "repo-main", title: "Main", labels: ["core"] });
		const tFiled = await mkTicket(s.url, ctrl1, { place_key: "repo-filed", title: "Filed", labels: ["extra"] });
		const tFlight = await mkTicket(s.url, s.humanToken, { place_key: "repo-flight", title: "Flight repo", labels: ["flight-lbl"] });
		const tUnrelated = await mkTicket(s.url, s.humanToken, { place_key: "repo-unrelated", title: "Unrelated", labels: ["other"] });

		// Default controller list returns tickets across all 4 tower_places, excluding repo-unrelated.
		const listDefault = await api<TicketListResponse>(s.url, "/api/v1/tickets", "GET", bearer(ctrl1));
		expect(listDefault.status).toBe(200);
		expect(listDefault.body.tickets.map(t => t.ticket.id)).toEqual([tInherited.id, tMain.id, tFiled.id, tFlight.id]);

		// Explicit ?place=repo-unrelated is allowed for controller; ?tower_id=t-other is refused with 403.
		const listExplicit = await api<TicketListResponse>(s.url, "/api/v1/tickets?place=repo-unrelated", "GET", bearer(ctrl1));
		expect(listExplicit.status).toBe(200);
		expect(listExplicit.body.tickets.map(t => t.ticket.id)).toEqual([tUnrelated.id]);
		expect((await api(s.url, "/api/v1/tickets?tower_id=t-other", "GET", bearer(ctrl1))).status).toBe(403);

		// Human ?tower_id=t1 also resolves all 4 tower_places.
		const humanTower = await api<TicketListResponse>(s.url, "/api/v1/tickets?tower_id=t1", "GET", bearer(s.humanToken));
		expect(humanTower.body.tickets.map(t => t.ticket.id)).toEqual([tInherited.id, tMain.id, tFiled.id, tFlight.id]);

		// GET /tickets/places and GET /labels default to tower_places (excluding repo-unrelated).
		const places = await api<TicketPlaceListResponse>(s.url, "/api/v1/tickets/places", "GET", bearer(ctrl1));
		expect(places.body.places.map(p => p.key).sort()).toEqual(["repo-filed", "repo-flight", "repo-inherited", "repo-main"]);
		const labels = await api<LabelListResponse>(s.url, "/api/v1/labels", "GET", bearer(ctrl1));
		expect(labels.body.labels.map(l => l.name)).toEqual(["core", "extra", "flight-lbl", "legacy"]);

		// Controller can promote, assign, and release-all a ticket held by its flight in repo-flight (NOT repo-main).
		expect((await api(s.url, `/api/v1/tickets/${tFlight.id}/updates`, "POST", bearer(ctrl1), { state: "ready", text: "go" })).status).toBe(201);
		expect((await api(s.url, `/api/v1/tickets/${tFlight.id}/updates`, "POST", bearer(pilotSecond), { state: "claimed", text: "on it" })).status).toBe(201);
		const rel = await api<ReleaseAllTicketsResponse>(s.url, "/api/v1/tickets/release-all", "POST", bearer(ctrl1), {
			holder: "t1/f-second@term-second",
			reason: "flight ended",
		});
		expect(rel.status).toBe(200);
		expect(rel.body.tickets.map(t => t.id)).toEqual([tFlight.id]);
	});

	test("pilot is scoped to its flight's repo (not tower's place), falls back to tower's place when no flight row exists, and reads any ticket by id", async () => {
		const s = await startServer();
		await mkTower(s.url, s.humanToken, "t1", "repo-tower");
		await mkFlight(s.url, s.humanToken, "t1", "f-other", "repo-second", "term-other");

		const ctrl1 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: "t1", terminal_key: "ctrl1" });
		const pilotSecond = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: "t1",
			flight_id: "f-other",
			terminal_key: "term-other",
		});
		const pilotNoFlight = await mintToken(s.url, s.humanToken, {
			role: "pilot",
			tower_id: "t1",
			flight_id: "f-unregistered",
			terminal_key: "term-fallback",
		});

		const tTower = await mkTicket(s.url, ctrl1, { place_key: "repo-tower", title: "Tower ticket", labels: ["tw"] });
		const tSecond = await mkTicket(s.url, ctrl1, {
			place_key: "repo-second",
			title: "Second repo ticket",
			labels: ["sec"],
			waits_for: [tTower.id],
		});
		await api(s.url, `/api/v1/tickets/${tTower.id}/updates`, "POST", bearer(ctrl1), { state: "ready", text: "ready" });
		await api(s.url, `/api/v1/tickets/${tSecond.id}/updates`, "POST", bearer(ctrl1), { state: "ready", text: "ready" });

		// pilotSecond lists, labels, files, updates, and edits labels ONLY in repo-second (refused in repo-tower!).
		const listSecond = await api<TicketListResponse>(s.url, "/api/v1/tickets", "GET", bearer(pilotSecond));
		expect(listSecond.body.tickets.map(t => t.ticket.id)).toEqual([tSecond.id]);
		expect((await api(s.url, "/api/v1/tickets?place=repo-tower", "GET", bearer(pilotSecond))).status).toBe(403);
		expect((await api(s.url, "/api/v1/labels", "GET", bearer(pilotSecond))).body).toEqual({
			labels: [expect.objectContaining({ name: "sec", open: 1 })],
		});
		expect((await api(s.url, "/api/v1/tickets", "POST", bearer(pilotSecond), { place_key: "repo-tower", place_label: "T", title: "No", body: "No" })).status).toBe(403);
		// Pilot may file in its own flight's place with waits_for referencing a ticket in another place.
		const pilotFiledCrossWait = await api<Ticket>(s.url, "/api/v1/tickets", "POST", bearer(pilotSecond), {
			place_key: "repo-second",
			place_label: "S",
			title: "Yes",
			body: "Yes",
			waits_for: [tTower.id],
		});
		expect(pilotFiledCrossWait.status).toBe(201);
		const pilotFiledView = await api<TicketView>(s.url, `/api/v1/tickets/${pilotFiledCrossWait.body.id}`, "GET", bearer(pilotSecond));
		expect(pilotFiledView.status).toBe(200);
		expect(pilotFiledView.body.waits_for.map(w => w.id)).toEqual([tTower.id]);
		expect((await api(s.url, `/api/v1/tickets/${tTower.id}/updates`, "POST", bearer(pilotSecond), { state: "claimed", text: "no" })).status).toBe(403);
		expect((await api(s.url, `/api/v1/tickets/${tSecond.id}/updates`, "POST", bearer(pilotSecond), { state: "claimed", text: "yes" })).status).toBe(201);

		// Reading any ticket by id (e.g. waits_for target in repo-tower) is allowed for pilotSecond.
		const readOther = await api<TicketView>(s.url, `/api/v1/tickets/${tTower.id}`, "GET", bearer(pilotSecond));
		expect(readOther.status).toBe(200);
		expect(readOther.body.ticket.id).toBe(tTower.id);

		// pilotNoFlight (no row in flights) falls back to repo-tower.
		const listFallback = await api<TicketListResponse>(s.url, "/api/v1/tickets", "GET", bearer(pilotNoFlight));
		expect(listFallback.body.tickets.map(t => t.ticket.id)).toEqual([tTower.id]);
	});

	test("two towers sharing a place isolate held tickets, assignments, and release-all, while SSE delivers shared-place ticket events to both towers and not a third", async () => {
		const s = await startServer();
		await mkTower(s.url, s.humanToken, "t1", "repo-shared");
		await mkTower(s.url, s.humanToken, "t2", "repo-t2");
		await mkTower(s.url, s.humanToken, "t3", "repo-t3");
		await mkFlight(s.url, s.humanToken, "t1", "f1", "repo-shared", "term1");
		await mkFlight(s.url, s.humanToken, "t2", "f2", "repo-shared", "term2");

		const ctrl1 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: "t1", terminal_key: "ctrl1" });
		const pilot1 = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: "t1", flight_id: "f1", terminal_key: "term1" });
		const ctrl2 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: "t2", terminal_key: "ctrl2" });
		const pilot2 = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: "t2", flight_id: "f2", terminal_key: "term2" });
		const ctrl3 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: "t3", terminal_key: "ctrl3" });

		// Subscribe with explicit ?tower_id=t2 to verify non-human callers still receive shared-place events stamped with t1.
		const sse2 = await openSse(s.url, ctrl2, "?tower_id=t2");
		const sse3 = await openSse(s.url, ctrl3, "?tower_id=t3");
		try {
			// Tower 1 files in repo-shared -> Tower 2 (whose flight f2 is in repo-shared) sees the SSE event; Tower 3 does not.
			const shared = await mkTicket(s.url, ctrl1, { place_key: "repo-shared", title: "Shared work" });
			const ev2 = await sse2.nextEvent();
			expect(ev2).not.toBeNull();
			expect(ev2!.type).toBe("ticket_created");
			const ev3 = await sse3.nextEvent(250);
			expect(ev3).toBeNull();

			// Tower 1 promotes and Pilot 1 claims it.
			await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(ctrl1), { state: "ready", text: "ready" });
			await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(pilot1), { state: "claimed", text: "t1 working" });

			// Tower 2 (controller and pilot) cannot claim, write same-state, block, mark done, release, or release-all Tower 1's held ticket.
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(pilot2), { state: "claimed", text: "steal" })).status).toBe(403);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(ctrl2), { state: "claimed", text: "intrude" })).status).toBe(403);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(pilot2), { state: "blocked", text: "no" })).status).toBe(403);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(pilot2), { state: "done", text: "no" })).status).toBe(403);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(ctrl2), { state: "ready", text: "release" })).status).toBe(409);
			expect((await api(s.url, "/api/v1/tickets/release-all", "POST", bearer(ctrl2), { holder: "t1/f1@term1", reason: "no" })).status).toBe(403);

			// Tower 2 cannot overwrite Tower 1's holder on PUT /assignment (even passing seen_holder) and cannot assign to Tower 1's terminal.
			const badAssignHolder = await api<AssignTicketResponse>(s.url, `/api/v1/tickets/${shared.id}/assignment`, "PUT", bearer(ctrl2), {
				terminal_key: "term2",
				seen_holder: "t1/f1@term1",
			});
			expect(badAssignHolder.status).toBe(403);
			const unheld = await mkTicket(s.url, ctrl1, { place_key: "repo-shared", title: "Unheld" });
			const badAssignTerm = await api(s.url, `/api/v1/tickets/${unheld.id}/assignment`, "PUT", bearer(ctrl2), {
				terminal_key: "term1",
			});
			expect(badAssignTerm.status).toBe(403);

			// Blocked→Blocked, Done→Done, and Done→Closed by Tower 2's controller on Tower 1's flight's ticket are all refused (403).
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(pilot1), { state: "blocked", text: "waiting" })).status).toBe(201);
			expect((await api(s.url, `/api/v1/tickets/${shared.id}/updates`, "POST", bearer(ctrl2), { state: "blocked", text: "ctrl2 note" })).status).toBe(403);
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
