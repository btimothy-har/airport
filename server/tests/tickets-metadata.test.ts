import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";
import { setFlightTerminal } from "./tickets-fixture.ts";
import type { components } from "../../client/schema.d.ts";
import { mkFlight } from "./tickets-fixture.ts";

type ErrBody = components["schemas"]["ErrorResponse"];
type MintResp = components["schemas"]["MintTokenResponse"];
type ServerEvent = components["schemas"]["ServerEvent"];
type Ticket = components["schemas"]["Ticket"];
type TicketListResponse = components["schemas"]["TicketListResponse"];
type TicketPlaceListResponse = components["schemas"]["TicketPlaceListResponse"];
type TicketCreatedEventData = components["schemas"]["TicketCreatedEventData"];
type TicketMetadataUpdatedEventData = components["schemas"]["TicketMetadataUpdatedEventData"];
type TicketAssignedEventData = components["schemas"]["TicketAssignedEventData"];
type AssignTicketResponse = components["schemas"]["AssignTicketResponse"];
type LabelListResponse = components["schemas"]["LabelListResponse"];
type TicketLabel = components["schemas"]["TicketLabel"];
type TicketView = components["schemas"]["TicketView"];
type PostTicketUpdateResponse = components["schemas"]["PostTicketUpdateResponse"];
type Delivery = components["schemas"]["Delivery"];
type DeliveryCreatedData = components["schemas"]["DeliveryCreatedData"];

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
			// Best-effort cleanup: process may already have exited.
		}
	}
	while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

async function startServer() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-tickets-meta-"));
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
	const { terminal_key, ...reqBody } = body;
	if (reqBody.role === "pilot" && typeof reqBody.tower_id === "string" && typeof reqBody.flight_id === "string" && !reqBody.flight_id.startsWith("fl_")) {
		const list = await api<{ flights: Array<{ id: string; callsign: string; status: string }> }>(url, `/api/v1/towers/${reqBody.tower_id}/flights`, "GET", bearer(adminTok));
		const existing = list.status === 200 ? list.body.flights.find(f => f.callsign === reqBody.flight_id && f.status === "open") : undefined;
		reqBody.flight_id = existing ? existing.id : await setFlightTerminal(url, adminTok, reqBody.tower_id, reqBody.flight_id, typeof terminal_key === "string" ? terminal_key : "p1");
	}
	const r = await api<MintResp>(url, "/api/v1/tokens", "POST", bearer(adminTok), reqBody);
	expect(r.status).toBe(201);
	return fs.readFileSync(r.body.token_file, "utf8").trim();
}

async function mkTower(url: string, tok: string, placeKey = "/work/repo-t1"): Promise<string> {
	const r = await api<{ id: string }>(url, "/api/v1/towers", "POST", bearer(tok), {
		place_key: placeKey,
	});
	expect(r.status).toBe(201);
	return r.body.id;
}

async function mkTicket(url: string, tok: string, overrides: Record<string, unknown> = {}): Promise<Ticket> {
	const r = await api<Ticket>(url, "/api/v1/tickets", "POST", bearer(tok), {
		place_key: "/work/repo-t1",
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
						if (line.startsWith("data:")) {
							const ev = JSON.parse(line.slice(5).trim()) as ServerEvent;
							if (ev.type === "inbox_unread_updated") continue;
							return ev;
						}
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
	const t1 = await mkTower(s.url, s.humanToken, "/work/repo-t1");
	const t2 = await mkTower(s.url, s.humanToken, "/work/repo-t2");
	const ctrl1 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t1, terminal_key: "ctrl1" });
	const f1 = await mkFlight(s.url, ctrl1, t1, "f1", "term1", "/work/repo-t1");
	const f2 = await mkFlight(s.url, ctrl1, t1, "f2", "term2", "/work/repo-t1");
	const pilot1a = await mintToken(s.url, s.humanToken, {
		role: "pilot",
		tower_id: t1,
		flight_id: "f1",
		terminal_key: "term1",
	});
	const pilot1a2 = await mintToken(s.url, s.humanToken, {
		role: "pilot",
		tower_id: t1,
		flight_id: "f1",
		terminal_key: "term1b",
	});
	const pilot1b = await mintToken(s.url, s.humanToken, {
		role: "pilot",
		tower_id: t1,
		flight_id: "f2",
		terminal_key: "term2",
	});
	const ctrl2 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t2, terminal_key: "ctrl2" });
	const f9 = await mkFlight(s.url, ctrl2, t2, "f9", "term9", "/work/repo-t2");
	const pilot2 = await mintToken(s.url, s.humanToken, { role: "pilot", tower_id: t2, flight_id: "f9", terminal_key: "term9" });
	return {
		...s,
		t1,
		t2,
		f1Id: f1.id,
		f9Id: f9.id,
		f2Id: f2.id,
		f1AgentId: f1.pilot_agent_id,
		f2AgentId: f2.pilot_agent_id,
		f9AgentId: f9.pilot_agent_id,
		ctrl1,
		pilot1a,
		pilot1a2,
		pilot1b,
		ctrl2,
		pilot2,
	};
}

describe("tickets metadata, assignment, labels, and filters HTTP behaviour", () => {
	test("metadata update mutates parent, waits_for, and labels without adding history, skips no-ops, and clears parent", async () => {
		const w = await setupWorld();
		const p1 = await mkTicket(w.url, w.ctrl1, { title: "Parent" });
		const t2 = await mkTicket(w.url, w.ctrl1, { title: "Child" });
		await postUpdate(w.url, w.ctrl1, t2.id, { state: "ready", text: "ready" });
		await postUpdate(w.url, w.pilot1a, t2.id, { state: "claimed", text: "mine" });
		await postUpdate(w.url, w.ctrl1, p1.id, { state: "ready", text: "ready" });
		await api(w.url, `/api/v1/tickets/${p1.id}/assignment`, "PUT", bearer(w.ctrl1), { flight_id: w.f2Id });
		const sse = await openSse(w.url, w.ctrl1);
		try {
			const first = await api<TicketView>(w.url, `/api/v1/tickets/${t2.id}/metadata`, "PATCH", bearer(w.ctrl1), {
				parent: p1.id,
				waits_for: [p1.id, p1.id],
				labels: ["Ops"],
			});
			expect(first.status).toBe(200);
			expect(first.body.ticket.parent).toBe(p1.id);
			expect(first.body.ticket.state).toBe("claimed");
			expect(first.body.ticket.holder).toBe(`${w.t1}/f1@term1`);
			expect(first.body.parent_ref?.id).toBe(p1.id);
			expect(first.body.waits_for.map(x => x.id)).toEqual([p1.id]);
			expect(first.body.labels.map(l => l.name)).toEqual(["ops"]);
			expect(first.body.updates).toHaveLength(3);
			let ev = await sse.nextEvent();
			while (ev.type === "inbox_unread_updated") ev = await sse.nextEvent();
			expect(ev.type).toBe("ticket_metadata_updated");
			expect(ev.tower_id).toBe(w.t1);
			expect(ev.data as TicketMetadataUpdatedEventData).toEqual({ ticket_id: t2.id });

			// Verify ListedTicket.under, open_waits_for, labels and parent's TicketView.children
			const listBefore = await api<TicketListResponse>(w.url, "/api/v1/tickets", "GET", bearer(w.ctrl1));
			const p1Row = listBefore.body.tickets.find(x => x.ticket.id === p1.id)!;
			const t2Row = listBefore.body.tickets.find(x => x.ticket.id === t2.id)!;
			expect(p1Row.under).toEqual({ all: 1, closed: 0 });
			expect(t2Row.open_waits_for).toEqual([p1.id]);
			expect(t2Row.labels.map(l => l.name)).toEqual(["ops"]);
			const p1View = await api<TicketView>(w.url, `/api/v1/tickets/${p1.id}`, "GET", bearer(w.ctrl1));
			expect(p1View.body.children.map(c => c.id)).toEqual([t2.id]);

			// Patching p1 leaves assigned_to untouched.
			const p1Patched = await api<TicketView>(w.url, `/api/v1/tickets/${p1.id}/metadata`, "PATCH", bearer(w.ctrl1), {
				labels: ["root"],
			});
			expect(p1Patched.status).toBe(200);
			expect(p1Patched.body.ticket.assigned_to).toBe("f2");
			expect(p1Patched.body.ticket.assigned_flight_id).toBe(w.f2Id);
			expect((await sse.nextEvent()).type).toBe("ticket_metadata_updated");

			// Identical repeat is a no-op: updated_at unchanged and human-filed sentinel ticket_created arrives next (also tests human SSE routing to t1).
			const repeat = await api<TicketView>(w.url, `/api/v1/tickets/${t2.id}/metadata`, "PATCH", bearer(w.ctrl1), {
				parent: p1.id,
				waits_for: [p1.id],
				labels: ["ops"],
			});
			expect(repeat.status).toBe(200);
			expect(repeat.body.ticket.updated_at).toBe(first.body.ticket.updated_at);
			const sentinel = await mkTicket(w.url, w.humanToken, { title: "Human Sentinel" });
			const nextEv = await sse.nextEvent();
			expect(nextEv.type).toBe("ticket_created");
			expect(nextEv.tower_id).toBe(w.t1);
			expect((nextEv.data as TicketCreatedEventData).ticket_id).toBe(sentinel.id);

			const cleared = await api<TicketView>(w.url, `/api/v1/tickets/${t2.id}/metadata`, "PATCH", bearer(w.ctrl1), {
				clear_parent: true,
			});
			expect(cleared.status).toBe(200);
			expect(cleared.body.ticket.parent).toBeNull();
			expect(cleared.body.parent_ref).toBeNull();
			expect((await sse.nextEvent()).type).toBe("ticket_metadata_updated");

			expect(
				(
					await api<ErrBody>(w.url, `/api/v1/tickets/${t2.id}/metadata`, "PATCH", bearer(w.ctrl1), {
						parent: p1.id,
						clear_parent: true,
					})
				).status,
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
			place_key: "/work/repo-t2",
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
			["missing parent", t3.id, { parent: 9999 }],
			["missing waits_for", t3.id, { waits_for: [9999] }],
		];
		for (const [name, id, body] of cases) {
			const r = await api<ErrBody>(w.url, `/api/v1/tickets/${id}/metadata`, "PATCH", bearer(w.humanToken), body);
			expect(r.status, name).toBe(400);
		}
	});

	test("assignment with wait=true records on ack and rolls back previous assignee/withdrawal when delivery is withdrawn", async () => {
		const w = await setupWorld();
		const t1 = await mkTicket(w.url, w.ctrl1, { title: "Assign ack" });
		const t2 = await mkTicket(w.url, w.ctrl1, { title: "Assign withdraw" });
		await postUpdate(w.url, w.ctrl1, t1.id, { state: "ready", text: "ready" });
		await postUpdate(w.url, w.ctrl1, t2.id, { state: "ready", text: "ready" });

		// Put t2 in a state where f1 was withdrawn and f2 is currently assigned.
		await api(w.url, `/api/v1/tickets/${t2.id}/assignment`, "PUT", bearer(w.ctrl1), { flight_id: w.f1Id });
		await api(w.url, `/api/v1/tickets/${t2.id}/assignment`, "DELETE", bearer(w.ctrl1));
		await api(w.url, `/api/v1/tickets/${t2.id}/assignment`, "PUT", bearer(w.ctrl1), { flight_id: w.f2Id });

		const pilotSse = await openSse(w.url, w.pilot1a);
		const ctrlSse = await openSse(w.url, w.ctrl1);
		try {
			const assignPromise = api<AssignTicketResponse>(
				w.url,
				`/api/v1/tickets/${t1.id}/assignment?wait=true`,
				"PUT",
				bearer(w.ctrl1),
				{ flight_id: w.f1Id, text: "take this" },
			);
			const delivEv = await pilotSse.nextEvent();
			expect(delivEv.type).toBe("delivery_created");
			const did = (delivEv.data as DeliveryCreatedData).delivery_id;
			const deliv = await api<Delivery>(w.url, `/api/v1/deliveries/${did}`, "GET", bearer(w.ctrl1));
			expect(deliv.body.kind).toBe("assignment");
			expect(deliv.body.payload).toEqual({ ticket_id: t1.id, sent_back: false, text: "take this" });
			expect((await api(w.url, `/api/v1/deliveries/${did}/claim`, "POST", bearer(w.pilot1a))).status).toBe(200);
			expect(
				(await api(w.url, `/api/v1/deliveries/${did}/ack`, "POST", bearer(w.pilot1a), { mode: "idle_started" })).status,
			).toBe(200);

			const assigned = await assignPromise;
			expect(assigned.status).toBe(200);
			expect(assigned.body.recorded).toBe(true);
			expect(assigned.body.ticket.assigned_to).toBe("f1");
			expect(assigned.body.ticket.assigned_flight_id).toBe(w.f1Id);
			expect(assigned.body.delivery_id).toBe(did);
			expect(assigned.body.delivery_outcome).toBe("idle_started");

			let assignedEv = await ctrlSse.nextEvent();
			while (assignedEv.type === "inbox_unread_updated") assignedEv = await ctrlSse.nextEvent();
			expect(assignedEv.type).toBe("ticket_assigned");
			expect(assignedEv.data as TicketAssignedEventData).toEqual({ ticket_id: t1.id, assigned_to: "f1", flight_id: w.f1Id, callsign: "f1" });

			// Re-assign t2 to withdrawn f1 with wait=true and withdraw delivery -> restores f2 AND f1's withdrawal row!
			const withdrawPromise = api<AssignTicketResponse>(
				w.url,
				`/api/v1/tickets/${t2.id}/assignment?wait=true`,
				"PUT",
				bearer(w.ctrl1),
				{ flight_id: w.f1Id, text: "will withdraw" },
			);
			const delivEv2 = await pilotSse.nextEvent();
			const did2 = (delivEv2.data as DeliveryCreatedData).delivery_id;
			expect((await api(w.url, `/api/v1/deliveries/${did2}/withdraw`, "POST", bearer(w.ctrl1))).status).toBe(200);
			const rolledBack = await withdrawPromise;
			expect(rolledBack.status).toBe(200);
			expect(rolledBack.body.recorded).toBe(false);
			expect(rolledBack.body.ticket.assigned_to).toBe("f2");
			expect(rolledBack.body.ticket.assigned_flight_id).toBe(w.f2Id);
			expect(rolledBack.body.delivery_outcome).toBe("withdrawn");
			// term1's withdrawal row was restored so term1 is still refused with 403!
			expect((await postUpdate(w.url, w.pilot1a, t2.id, { state: "claimed", text: "still blocked" })).status).toBe(403);

			const assignedEvents: TicketAssignedEventData[] = [];
			while (assignedEvents.length < 2) {
				const e = await ctrlSse.nextEvent();
				if (e.type === "ticket_assigned") assignedEvents.push(e.data as TicketAssignedEventData);
			}
			expect(assignedEvents).toEqual([
				{ ticket_id: t2.id, assigned_to: "f1", flight_id: w.f1Id, callsign: "f1" },
				{ ticket_id: t2.id, assigned_to: "f2", flight_id: w.f2Id, callsign: "f2" },
			]);
		} finally {
			pilotSse.close();
			ctrlSse.close();
		}

		// Towerless place: wait=true -> 400, non-wait records with delivery_id null
		const tNoTower = await mkTicket(w.url, w.humanToken, { place_key: "/work/repo-none", title: "NT" });
		await postUpdate(w.url, w.humanToken, tNoTower.id, { state: "ready", text: "ready" });
		expect(
			(
				await api(w.url, `/api/v1/tickets/${tNoTower.id}/assignment?wait=true`, "PUT", bearer(w.humanToken), {
					flight_id: w.f1Id,
				})
			).status,
		).toBe(400);
		const noWait = await api<AssignTicketResponse>(
			w.url,
			`/api/v1/tickets/${tNoTower.id}/assignment`,
			"PUT",
			bearer(w.humanToken),
			{ flight_id: w.f1Id },
		);
		expect(noWait.status).toBe(200);
		expect(noWait.body.recorded).toBe(true);
		expect(noWait.body.delivery_id).toBeNull();
	});

	test("withdrawing assignment blocks pilot claim and same-flight holder takeover with 403 until re-assigned, and seen_holder/closed guards hold", async () => {
		const w = await setupWorld();
		const t1 = await mkTicket(w.url, w.ctrl1, { title: "Withdraw test" });
		const t2 = await mkTicket(w.url, w.ctrl1, { title: "Closed test" });
		await postUpdate(w.url, w.ctrl1, t1.id, { state: "ready", text: "ready" });
		await postUpdate(w.url, w.ctrl1, t2.id, { state: "closed", text: "done", closed_as: "dropped" });

		const sse = await openSse(w.url, w.ctrl1);
		try {
			const a1 = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl1), {
				flight_id: w.f1Id,
			});
			expect(a1.status).toBe(200);
			expect(a1.body.recorded).toBe(true);
			expect(a1.body.delivery_id).not.toBeNull();
			let ev = await sse.nextEvent();
			while (ev.type !== "ticket_assigned") ev = await sse.nextEvent();
			expect(ev.data as TicketAssignedEventData).toEqual({ ticket_id: t1.id, assigned_to: "f1", flight_id: w.f1Id, callsign: "f1" });

			const w1 = await api<Ticket>(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(w.ctrl1));
			expect(w1.status).toBe(200);
			expect(w1.body.assigned_to).toBeNull();
			ev = await sse.nextEvent();
			while (ev.type !== "ticket_assigned") ev = await sse.nextEvent();
			expect(ev.data as TicketAssignedEventData).toEqual({ ticket_id: t1.id, assigned_to: null, flight_id: null, callsign: null });
			expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(w.ctrl1))).status).toBe(200);

			// Direct claim by withdrawn term1 is refused with 403.
			expect((await postUpdate(w.url, w.pilot1a, t1.id, { state: "claimed", text: "try" })).status).toBe(403);

			// Same flight (even via a second session token) remains blocked by the flight's withdrawal until re-assigned.
			expect((await postUpdate(w.url, w.pilot1a2, t1.id, { state: "claimed", text: "sibling" })).status).toBe(403);

			// Re-assign unblocks term1
			const a2 = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl1), {
				flight_id: w.f1Id,
			});
			expect(a2.status).toBe(200);
			expect(a2.body.recorded).toBe(true);
			const claimed = await postUpdate(w.url, w.pilot1a, t1.id, { state: "claimed", text: "claimed" });
			expect(claimed.status).toBe(201);
			expect(claimed.body.ticket.state).toBe("claimed");
			expect(claimed.body.ticket.holder).toBe(`${w.t1}/f1@term1`);
			expect(claimed.body.ticket.assigned_to).toBeNull();
		} finally {
			sse.close();
		}

		// Assigning to holder's own terminal without seen_holder succeeds; mismatch returns recorded: false.
		const sameTerm = await api<AssignTicketResponse>(
			w.url,
			`/api/v1/tickets/${t1.id}/assignment`,
			"PUT",
			bearer(w.ctrl1),
			{ flight_id: w.f1Id },
		);
		expect(sameTerm.status).toBe(200);
		expect(sameTerm.body.recorded).toBe(true);
		await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(w.ctrl1));

		const mismatch = await api<AssignTicketResponse>(
			w.url,
			`/api/v1/tickets/${t1.id}/assignment`,
			"PUT",
			bearer(w.ctrl1),
			{ flight_id: w.f2Id, seen_holder: null },
		);
		expect(mismatch.status).toBe(200);
		expect(mismatch.body.recorded).toBe(false);
		expect(mismatch.body.delivery_id).toBeNull();
		expect(mismatch.body.ticket.assigned_to).toBeNull();

		const handoff = await api<AssignTicketResponse>(
			w.url,
			`/api/v1/tickets/${t1.id}/assignment`,
			"PUT",
			bearer(w.ctrl1),
			{ flight_id: w.f2Id, seen_holder: `${w.t1}/f1@term1` },
		);
		expect(handoff.status).toBe(200);
		expect(handoff.body.recorded).toBe(true);
		expect(handoff.body.ticket.assigned_to).toBe("f2");
		expect((await postUpdate(w.url, w.pilot1b, t1.id, { state: "claimed", text: "takeover" })).status).toBe(201);

		expect(
			(
				await api(w.url, `/api/v1/tickets/${t2.id}/assignment`, "PUT", bearer(w.ctrl1), {
					flight_id: w.f1Id,
				})
			).status,
		).toBe(409);
	});

	test("labels list counts open tickets only, preserves colours when unused, and recolours without echoing missing names", async () => {
		const w = await setupWorld();
		const open = await mkTicket(w.url, w.ctrl1, { title: "Open", labels: ["bug", "solo"] });
		const closed = await mkTicket(w.url, w.ctrl1, { title: "Closed", labels: ["bug", "old"] });
		await postUpdate(w.url, w.ctrl1, closed.id, { state: "closed", text: "done", closed_as: "completed" });

		const listed = await api<LabelListResponse>(w.url, "/api/v1/labels", "GET", bearer(w.ctrl1));
		expect(listed.status).toBe(200);
		expect(listed.body.labels.map(l => [l.name, l.open])).toEqual([
			["bug", 1],
			["solo", 1],
		]);

		const recoloured = await api<TicketLabel>(w.url, "/api/v1/labels/Solo", "PATCH", bearer(w.ctrl1), {
			colour: "red",
		});
		expect(recoloured.status).toBe(200);
		expect(recoloured.body).toEqual({ name: "solo", colour: "red" });

		// Untag "solo" so NO ticket anywhere holds it, then retag -> colour "red" survives!
		expect((await api(w.url, `/api/v1/tickets/${open.id}/metadata`, "PATCH", bearer(w.ctrl1), { labels: [] })).status).toBe(200);
		const retagged = await api<TicketView>(
			w.url,
			`/api/v1/tickets/${open.id}/metadata`,
			"PATCH",
			bearer(w.ctrl1),
			{ labels: ["solo"] },
		);
		expect(retagged.status).toBe(200);
		expect(retagged.body.labels).toEqual([{ name: "solo", colour: "red" }]);

		const missing = await api<ErrBody>(w.url, "/api/v1/labels/missing-label", "PATCH", bearer(w.ctrl1), {
			colour: "blue",
		});
		expect(missing.status).toBe(404);
		expect(missing.body.message).not.toContain("missing-label");
	});

	test("metadata, assignment, and labels role matrix enforces 401/403 and scopes places/labels to caller tower", async () => {
		const w = await setupWorld();
		const t1 = await mkTicket(w.url, w.ctrl1, { title: "T1", labels: ["only-t1"] });
		const t2 = await mkTicket(w.url, w.ctrl2, { place_key: "/work/repo-t2", title: "T2" });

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
			(await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.pilot1a), { labels: ["only-t1", "ui"] })).status,
		).toBe(200);

		// Caller-place scoping on GET /labels and GET /tickets/places for ctrl2 (no query param)
		const ctrl2Labels = await api<LabelListResponse>(w.url, "/api/v1/labels", "GET", bearer(w.ctrl2));
		expect(ctrl2Labels.body.labels).toEqual([]);
		const ctrl2Places = await api<TicketPlaceListResponse>(w.url, "/api/v1/tickets/places", "GET", bearer(w.ctrl2));
		expect(ctrl2Places.body.places).toEqual([{ key: "/work/repo-t2", label: "repo-t2" }]);

		// Pilot A forbidden: parent/clear_parent/waits_for, assign/withdraw, recolour
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.pilot1a), { parent: t1.id })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.pilot1a), { clear_parent: true })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.pilot1a), { waits_for: [] })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.pilot1a), { flight_id: w.f1Id })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(w.pilot1a))).status).toBe(403);
		expect((await api(w.url, "/api/v1/labels/only-t1", "PATCH", bearer(w.pilot1a), { colour: "green" })).status).toBe(403);

		// Cross-place Pilot B forbidden on Tower A's metadata, assignment, labels, and recolour.
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.pilot2), { labels: ["x"] })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.pilot2), { flight_id: w.f9Id })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(w.pilot2))).status).toBe(403);
		expect((await api(w.url, `/api/v1/labels?place=${encodeURIComponent("/work/repo-t1")}`, "GET", bearer(w.pilot2))).status).toBe(403);
		expect((await api(w.url, "/api/v1/labels/only-t1", "PATCH", bearer(w.pilot2), { colour: "cyan" })).status).toBe(403);

		// Controller B may act on unheld tickets/labels across places, wait_for across places, and list explicit place,
		// but cannot assign to another tower's flight.
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl2), { flight_id: w.f1Id })).status).toBe(403);
		await postUpdate(w.url, w.ctrl1, t1.id, { state: "ready", text: "ready" });
		const crossAssign = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl2), { flight_id: w.f9Id });
		expect(crossAssign.status).toBe(200);
		expect(crossAssign.body.recorded).toBe(true);
		expect(crossAssign.body.ticket.assigned_to).toBe("f9");
		const crossWithdraw = await api<Ticket>(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(w.ctrl2));
		expect(crossWithdraw.status).toBe(200);
		expect(crossWithdraw.body.assigned_to).toBeNull();
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.ctrl2), { labels: ["only-t1", "x"] })).status).toBe(200);
		expect((await api(w.url, `/api/v1/labels?place=${encodeURIComponent("/work/repo-t1")}`, "GET", bearer(w.ctrl2))).status).toBe(200);
		expect((await api(w.url, "/api/v1/labels/only-t1", "PATCH", bearer(w.ctrl2), { colour: "cyan" })).status).toBe(200);
		expect((await api(w.url, `/api/v1/tickets/${t2.id}/metadata`, "PATCH", bearer(w.ctrl2), { waits_for: [t1.id] })).status).toBe(200);
	});

	test("list tickets filters by open, repeated state, repeated place, holder, assigned_flight_id, label, and tower_id", async () => {
		const w = await setupWorld();
		const tNew = await mkTicket(w.url, w.ctrl1, { title: "New", labels: ["Bug"] });
		const tReady = await mkTicket(w.url, w.ctrl1, { title: "Ready" });
		const tClaimed = await mkTicket(w.url, w.ctrl1, { title: "Claimed" });
		const tClosed = await mkTicket(w.url, w.ctrl1, { title: "Closed" });
		const tOther = await mkTicket(w.url, w.ctrl2, { place_key: "/work/repo-t2", title: "T2" });
		const tThird = await mkTicket(w.url, w.humanToken, { place_key: "/work/repo-t3", title: "T3" });
		await postUpdate(w.url, w.ctrl1, tReady.id, { state: "ready", text: "ready" });
		await api(w.url, `/api/v1/tickets/${tReady.id}/assignment`, "PUT", bearer(w.ctrl1), { flight_id: w.f2Id });
		await postUpdate(w.url, w.ctrl1, tClaimed.id, { state: "ready", text: "ready" });
		await postUpdate(w.url, w.pilot1a, tClaimed.id, { state: "claimed", text: "mine" });
		await postUpdate(w.url, w.ctrl1, tClosed.id, { state: "closed", text: "done", closed_as: "dropped" });

		const openOnly = await api<TicketListResponse>(w.url, "/api/v1/tickets?open=true", "GET", bearer(w.ctrl1));
		expect(openOnly.body.tickets.map(x => x.ticket.id)).toEqual([tReady.id, tNew.id, tClaimed.id]);

		const multiState = await api<TicketListResponse>(w.url, "/api/v1/tickets?state=new&state=closed", "GET", bearer(w.ctrl1));
		expect(multiState.body.tickets.map(x => x.ticket.id)).toEqual([tNew.id, tClosed.id]);

		const multiPlace = await api<TicketListResponse>(
			w.url,
			`/api/v1/tickets?place=${encodeURIComponent("/work/repo-t1")}&place=${encodeURIComponent("/work/repo-t2")}&open=true`,
			"GET",
			bearer(w.humanToken),
		);
		expect(multiPlace.body.tickets.map(x => x.ticket.id)).toEqual([tReady.id, tNew.id, tClaimed.id, tOther.id]);
		expect(multiPlace.body.tickets.some(x => x.ticket.id === tThird.id)).toBe(false);

		const byHolder = await api<TicketListResponse>(
			w.url,
			`/api/v1/tickets?holder=${encodeURIComponent(w.f1Id)}`,
			"GET",
			bearer(w.ctrl1),
		);
		expect(byHolder.body.tickets.map(x => x.ticket.id)).toEqual([tClaimed.id]);
		expect((await api(w.url, `/api/v1/tickets?holder=${encodeURIComponent(`${w.t1}/f1@term1`)}`, "GET", bearer(w.ctrl1))).status).toBe(400);
		expect((await api(w.url, "/api/v1/tickets?holder=f1", "GET", bearer(w.ctrl1))).status).toBe(400);

		const byAssigned = await api<TicketListResponse>(w.url, `/api/v1/tickets?assigned_flight_id=${w.f2Id}`, "GET", bearer(w.ctrl1));
		expect(byAssigned.body.tickets.map(x => x.ticket.id)).toEqual([tReady.id]);
		expect((await api(w.url, "/api/v1/tickets?assigned_flight_id=f2", "GET", bearer(w.ctrl1))).status).toBe(400);
		expect((await api(w.url, "/api/v1/tickets?assigned_to=f2", "GET", bearer(w.ctrl1))).status).toBe(400);

		const byLabel = await api<TicketListResponse>(w.url, "/api/v1/tickets?label=Bug", "GET", bearer(w.ctrl1));
		expect(byLabel.body.tickets.map(x => x.ticket.id)).toEqual([tNew.id]);

		const byTower = await api<TicketListResponse>(w.url, `/api/v1/tickets?tower_id=${w.t2}`, "GET", bearer(w.humanToken));
		expect(byTower.body.tickets.map(x => x.ticket.id)).toEqual([tOther.id]);

		const byUnknownTower = await api<TicketListResponse>(w.url, "/api/v1/tickets?tower_id=nope", "GET", bearer(w.humanToken));
		expect(byUnknownTower.body.tickets).toEqual([]);

		expect((await api(w.url, "/api/v1/tickets?state=bogus", "GET", bearer(w.ctrl1))).status).toBe(400);
		expect((await api(w.url, "/api/v1/tickets?open=maybe", "GET", bearer(w.ctrl1))).status).toBe(400);
	});

	test("assignment refuses new tickets with 409 after 403 auth checks and derives sent_back from done history", async () => {
		const w = await setupWorld();
		const t1b = await mkTower(w.url, w.humanToken, "/work/repo-t1b");
		const ctrl1b = await mintToken(w.url, w.humanToken, { role: "controller", tower_id: t1b, terminal_key: "ctrl1b" });
		const f1b = await mkFlight(w.url, ctrl1b, t1b, "f1", "term-t1b", "/work/repo-t1b");
		await mintToken(w.url, w.humanToken, { role: "pilot", tower_id: t1b, flight_id: "f1", terminal_key: "term-t1b" });

		// 1. New ticket: 403 for cross-tower terminal runs before 409 for new state.
		const tNew = await mkTicket(w.url, w.ctrl1, { title: "Still new" });
		const crossTower = await api<ErrBody>(w.url, `/api/v1/tickets/${tNew.id}/assignment`, "PUT", bearer(w.ctrl1), {
			flight_id: w.f9Id,
		});
		expect(crossTower.status).toBe(403);

		const newRefused = await api<ErrBody>(w.url, `/api/v1/tickets/${tNew.id}/assignment`, "PUT", bearer(w.ctrl1), {
			flight_id: w.f1Id,
		});
		expect(newRefused.status).toBe(409);
		expect(newRefused.body.message).toBe(`ticket #${tNew.id} is new: promote it with \`ticket ready\` first`);
		expect((await api<TicketView>(w.url, `/api/v1/tickets/${tNew.id}`, "GET", bearer(w.ctrl1))).body.ticket.assigned_to).toBeNull();
		const delivsAfterRefusal = await api<{ deliveries: Array<{ kind: string }> }>(
			w.url,
			`/api/v1/deliveries?recipient_agent_id=${w.f1AgentId}`,
			"GET",
			bearer(w.ctrl1),
		);
		expect(delivsAfterRefusal.status).toBe(200);
		expect(delivsAfterRefusal.body.deliveries).toEqual([]);

		const assignAndReadSentBack = async (tok: string, ticketId: number, body: Record<string, unknown>) => {
			const res = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${ticketId}/assignment`, "PUT", bearer(tok), body);
			expect(res.status).toBe(200);
			expect(res.body.recorded).toBe(true);
			const deliv = await api<Delivery>(w.url, `/api/v1/deliveries/${res.body.delivery_id}`, "GET", bearer(tok));
			expect(deliv.status).toBe(200);
			const payloadSentBack = (deliv.body.payload as { sent_back: boolean }).sent_back;
			expect(res.body.sent_back).toBe(payloadSentBack);
			return payloadSentBack;
		};
		// 2. Unknown fields like sent_back are rejected with 400, and non-done states (ready, claimed, blocked) always deliver sent_back: false.
		await postUpdate(w.url, w.ctrl1, tNew.id, { state: "ready", text: "ready" });
		expect((await api(w.url, `/api/v1/tickets/${tNew.id}/assignment`, "PUT", bearer(w.ctrl1), { flight_id: w.f1Id, sent_back: true })).status).toBe(400);
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { flight_id: w.f1Id })).toBe(false);
		await postUpdate(w.url, w.pilot1a, tNew.id, { state: "claimed", text: "" });
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { flight_id: w.f1Id })).toBe(false);
		await postUpdate(w.url, w.pilot1a, tNew.id, { state: "blocked", text: "waiting" });
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { flight_id: w.f1Id })).toBe(false);

		// 3. Done ticket reported by t1/f1@term1, followed by a controller note (pins kind = 'done' filter):
		//    same flight -> true; other flight / other tower -> false.
		await postUpdate(w.url, w.pilot1a, tNew.id, { state: "done", text: "done" });
		await postUpdate(w.url, w.ctrl1, tNew.id, { state: "done", text: "review note after done" });
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { flight_id: w.f1Id })).toBe(true);
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { flight_id: w.f2Id })).toBe(false);
		expect(await assignAndReadSentBack(ctrl1b, tNew.id, { flight_id: f1b.id })).toBe(false);
		// 4. Revoke f1's pilot tokens: open flight f1 still resolves as sent_back: true.
		const tokens = await api<{ tokens: Array<{ token_id: string; flight_id: string | null }> }>(
			w.url,
			"/api/v1/tokens",
			"GET",
			bearer(w.humanToken),
		);
		const f1Tokens = tokens.body.tokens.filter(t => t.flight_id === w.f1Id);
		expect(f1Tokens.length).toBeGreaterThan(0);
		for (const tok of f1Tokens) {
			expect((await api(w.url, `/api/v1/tokens/${tok.token_id}`, "DELETE", bearer(w.humanToken))).status).toBe(204);
		}
		expect(await assignAndReadSentBack(w.humanToken, tNew.id, { flight_id: w.f1Id })).toBe(true);
		// 6. Flights-table ownership check without pilot tokens:
		//    register flight f3 (other owner -> false), and update flight f1's terminal (same flight -> true).
		const f3 = await mkFlight(w.url, w.ctrl1, w.t1, "f3", "term-f3", "/work/repo-t1");
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { flight_id: f3.id })).toBe(false);
		const f1Live = await api<{ id: string }>(w.url, `/api/v1/towers/${w.t1}/flights/${w.f1Id}`, "PUT", bearer(w.ctrl1), {
			callsign: "f1", title: "f1", charter: "work",
			repo: { key: "/work/repo-t1", label: "Repo", main: "/work/repo-t1", folder: null },
			effort: "med", terminal: "term-f1-live", launched: Date.now(),
			copy: { kind: "full", path: "/tmp/wt", branch: "wt/a", base: "main" },
		});
		expect(f1Live.status).toBe(200);
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { flight_id: f1Live.body.id })).toBe(true);
	});
});
