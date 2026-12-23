import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";
import { setFlightTerminal } from "./tickets-fixture.ts";
import type { components } from "../../client/schema.d.ts";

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
	if (reqBody.role === "pilot" && typeof reqBody.tower_id === "string" && typeof reqBody.flight_id === "string") {
		reqBody.flight_id = await setFlightTerminal(url, adminTok, reqBody.tower_id, reqBody.flight_id, typeof terminal_key === "string" ? terminal_key : "p1");
	}
	const r = await api<MintResp>(url, "/api/v1/tokens", "POST", bearer(adminTok), reqBody);
	expect(r.status).toBe(201);
	return fs.readFileSync(r.body.token_file, "utf8").trim();
}

async function mkTower(url: string, tok: string, placeKey = "/work/repo-t1"): Promise<string> {
	const r = await api<{ id: string }>(url, "/api/v1/towers", "POST", bearer(tok), {
		place_key: placeKey,
		folder: placeKey,
	});
	expect(r.status).toBe(201);
	return r.body.id;
}

async function mkTicket(url: string, tok: string, overrides: Record<string, unknown> = {}): Promise<Ticket> {
	const r = await api<Ticket>(url, "/api/v1/tickets", "POST", bearer(tok), {
		place_key: "/work/repo-t1",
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
						if (line.startsWith("data:")) {
							const ev = JSON.parse(line.slice(5).trim()) as ServerEvent;
							if (ev.type === "inbox_unread_updated") break;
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

async function putFlight(
	url: string,
	tok: string,
	towerId: string,
	_placeKey: string,
	flightId: string,
	terminal: string,
): Promise<string> {
	const r = await api<{ pilot_agent_id: string }>(
		url,
		`/api/v1/towers/${towerId}/flights/${flightId}`,
		"PUT",
		bearer(tok),
		{
			callsign: flightId,
			title: flightId,
			charter: "c",
			terminal,
			launched: Date.now(),
			repo: { key: `/work/repo-${towerId}`, label: "repo", main: `/work/repo-${towerId}` },
			copy: { kind: "full", path: `/tmp/wt-${flightId}`, branch: `wt/${flightId}`, base: "main" },
		},
	);
	expect(r.status).toBe(200);
	return r.body.pilot_agent_id;
}

async function setupWorld() {
	const s = await startServer();
	const t1 = await mkTower(s.url, s.humanToken, "/work/repo-t1");
	const t2 = await mkTower(s.url, s.humanToken, "/work/repo-t2");
	const ctrl1 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t1, terminal_key: "ctrl1" });
	const pilot1a2 = await mintToken(s.url, s.humanToken, {
		role: "pilot",
		tower_id: t1,
		flight_id: "f1",
		terminal_key: "term1b",
	});
	const pilot1a = await mintToken(s.url, s.humanToken, {
		role: "pilot",
		tower_id: t1,
		flight_id: "f1",
		terminal_key: "term1",
	});
	const pilot1b = await mintToken(s.url, s.humanToken, {
		role: "pilot",
		tower_id: t1,
		flight_id: "f2",
		terminal_key: "term2",
	});
	const ctrl2 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: t2, terminal_key: "ctrl2" });
	const pilot2 = await mintToken(s.url, s.humanToken, {
		role: "pilot",
		tower_id: t2,
		flight_id: "f9",
		terminal_key: "term9",
	});
	const f1AgentId = await putFlight(s.url, ctrl1, t1, "/work/repo-t1", "f1", "term1");
	const f2AgentId = await putFlight(s.url, ctrl1, t1, "/work/repo-t1", "f2", "term2");
	const f9AgentId = await putFlight(s.url, ctrl2, t2, "/work/repo-t2", "f9", "term9");
	return { ...s, t1, t2, ctrl1, pilot1a, pilot1a2, pilot1b, ctrl2, pilot2, f1AgentId, f2AgentId, f9AgentId };
}

describe("tickets metadata, assignment, labels, and filters HTTP behaviour", () => {
	test("metadata update mutates parent, waits_for, and labels without adding history, skips no-ops, and clears parent", async () => {
		const w = await setupWorld();
		const p1 = await mkTicket(w.url, w.ctrl1, { title: "Parent" });
		const t2 = await mkTicket(w.url, w.ctrl1, { title: "Child" });
		await postUpdate(w.url, w.ctrl1, t2.id, { state: "ready", text: "ready" });
		await postUpdate(w.url, w.pilot1a, t2.id, { state: "claimed", text: "mine" });
		await postUpdate(w.url, w.ctrl1, p1.id, { state: "ready", text: "ready" });
		await api(w.url, `/api/v1/tickets/${p1.id}/assignment`, "PUT", bearer(w.ctrl1), { terminal_key: "term2" });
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
			expect(p1Patched.body.ticket.assigned_to).toBe("term2");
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

		// Put t2 in a state where term1 was withdrawn and term2 is currently assigned.
		await api(w.url, `/api/v1/tickets/${t2.id}/assignment`, "PUT", bearer(w.ctrl1), { terminal_key: "term1" });
		await api(w.url, `/api/v1/tickets/${t2.id}/assignment`, "DELETE", bearer(w.ctrl1));
		await api(w.url, `/api/v1/tickets/${t2.id}/assignment`, "PUT", bearer(w.ctrl1), { terminal_key: "term2" });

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
			expect(assigned.body.ticket.assigned_to).toBe("term1");
			expect(assigned.body.delivery_id).toBe(did);
			expect(assigned.body.delivery_outcome).toBe("idle_started");

			let assignedEv = await ctrlSse.nextEvent();
			while (assignedEv.type === "inbox_unread_updated") assignedEv = await ctrlSse.nextEvent();
			expect(assignedEv.type).toBe("ticket_assigned");
			expect(assignedEv.data as TicketAssignedEventData).toEqual({ ticket_id: t1.id, assigned_to: "term1" });

			// Re-assign t2 to withdrawn term1 with wait=true and withdraw delivery -> restores term2 AND term1's withdrawal row!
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
			expect(rolledBack.body.ticket.assigned_to).toBe("term2");
			expect(rolledBack.body.delivery_outcome).toBe("withdrawn");
			// term1's withdrawal row was restored so term1 is still refused with 403!
			expect((await postUpdate(w.url, w.pilot1a, t2.id, { state: "claimed", text: "still blocked" })).status).toBe(403);

			const assignedEvents: TicketAssignedEventData[] = [];
			while (assignedEvents.length < 2) {
				const e = await ctrlSse.nextEvent();
				if (e.type === "ticket_assigned") assignedEvents.push(e.data as TicketAssignedEventData);
			}
			expect(assignedEvents).toEqual([
				{ ticket_id: t2.id, assigned_to: "term1" },
				{ ticket_id: t2.id, assigned_to: "term2" },
			]);
		} finally {
			pilotSse.close();
			ctrlSse.close();
		}

		// Towerless place: wait=true -> 400, non-wait records with delivery_id null
		const tNoTower = await mkTicket(w.url, w.humanToken, { place_key: "/work/repo-none", place_label: "None", title: "NT" });
		await postUpdate(w.url, w.humanToken, tNoTower.id, { state: "ready", text: "ready" });
		expect(
			(
				await api(w.url, `/api/v1/tickets/${tNoTower.id}/assignment?wait=true`, "PUT", bearer(w.humanToken), {
					terminal_key: "term1",
				})
			).status,
		).toBe(400);
		const noWait = await api<AssignTicketResponse>(
			w.url,
			`/api/v1/tickets/${tNoTower.id}/assignment`,
			"PUT",
			bearer(w.humanToken),
			{ terminal_key: "term1" },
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
				terminal_key: "term1",
			});
			expect(a1.status).toBe(200);
			expect(a1.body.recorded).toBe(true);
			expect(a1.body.delivery_id).not.toBeNull();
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

			// Direct claim by withdrawn term1 is refused with 403.
			expect((await postUpdate(w.url, w.pilot1a, t1.id, { state: "claimed", text: "try" })).status).toBe(403);

			// Same-flight sibling term1b claims, then withdrawn term1 tries to bypass via blocked -> 403!
			await setFlightTerminal(w.url, w.humanToken, w.t1, "f1", "term1b");
			expect((await postUpdate(w.url, w.pilot1a2, t1.id, { state: "claimed", text: "sibling" })).status).toBe(201);
			await setFlightTerminal(w.url, w.humanToken, w.t1, "f1", "term1");
			expect((await postUpdate(w.url, w.pilot1a, t1.id, { state: "blocked", text: "bypass" })).status).toBe(403);
			await setFlightTerminal(w.url, w.humanToken, w.t1, "f1", "term1b");
			expect((await postUpdate(w.url, w.pilot1a2, t1.id, { state: "ready", text: "let go" })).status).toBe(201);

			// Re-assign unblocks term1
			await setFlightTerminal(w.url, w.humanToken, w.t1, "f1", "term1");
			const a2 = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl1), {
				terminal_key: "term1",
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
			{ terminal_key: "term1" },
		);
		expect(sameTerm.status).toBe(200);
		expect(sameTerm.body.recorded).toBe(true);
		await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(w.ctrl1));

		const mismatch = await api<AssignTicketResponse>(
			w.url,
			`/api/v1/tickets/${t1.id}/assignment`,
			"PUT",
			bearer(w.ctrl1),
			{ terminal_key: "term2", seen_holder: null },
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
			{ terminal_key: "term2", seen_holder: `${w.t1}/f1@term1` },
		);
		expect(handoff.status).toBe(200);
		expect(handoff.body.recorded).toBe(true);
		expect(handoff.body.ticket.assigned_to).toBe("term2");
		expect((await postUpdate(w.url, w.pilot1b, t1.id, { state: "claimed", text: "takeover" })).status).toBe(201);

		expect(
			(
				await api(w.url, `/api/v1/tickets/${t2.id}/assignment`, "PUT", bearer(w.ctrl1), {
					terminal_key: "term1",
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
		const t2 = await mkTicket(w.url, w.ctrl2, { place_key: "/work/repo-t2", place_label: "Repo T2", title: "T2" });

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
		expect(ctrl2Places.body.places).toEqual([{ key: "/work/repo-t2", label: "Repo T2" }]);

		// Pilot A forbidden: parent/clear_parent/waits_for, assign/withdraw, recolour
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.pilot1a), { parent: t1.id })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.pilot1a), { clear_parent: true })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.pilot1a), { waits_for: [] })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.pilot1a), { terminal_key: "term1" })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(w.pilot1a))).status).toBe(403);
		expect((await api(w.url, "/api/v1/labels/only-t1", "PATCH", bearer(w.pilot1a), { colour: "green" })).status).toBe(403);

		// Cross-place Pilot B forbidden on Tower A's metadata, assignment, labels, and recolour.
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.pilot2), { labels: ["x"] })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.pilot2), { terminal_key: "term9" })).status).toBe(403);
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(w.pilot2))).status).toBe(403);
		expect((await api(w.url, `/api/v1/labels?place=${encodeURIComponent("/work/repo-t1")}`, "GET", bearer(w.pilot2))).status).toBe(403);
		expect((await api(w.url, "/api/v1/labels/only-t1", "PATCH", bearer(w.pilot2), { colour: "cyan" })).status).toBe(403);

		// Controller B may act on unheld tickets/labels across places, wait_for across places, and list explicit place,
		// but cannot assign to another tower's terminal.
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl2), { terminal_key: "term1" })).status).toBe(403);
		await postUpdate(w.url, w.ctrl1, t1.id, { state: "ready", text: "ready" });
		const crossAssign = await api<AssignTicketResponse>(w.url, `/api/v1/tickets/${t1.id}/assignment`, "PUT", bearer(w.ctrl2), { terminal_key: "term9" });
		expect(crossAssign.status).toBe(200);
		expect(crossAssign.body.recorded).toBe(true);
		expect(crossAssign.body.ticket.assigned_to).toBe("term9");
		const crossWithdraw = await api<Ticket>(w.url, `/api/v1/tickets/${t1.id}/assignment`, "DELETE", bearer(w.ctrl2));
		expect(crossWithdraw.status).toBe(200);
		expect(crossWithdraw.body.assigned_to).toBeNull();
		expect((await api(w.url, `/api/v1/tickets/${t1.id}/metadata`, "PATCH", bearer(w.ctrl2), { labels: ["only-t1", "x"] })).status).toBe(200);
		expect((await api(w.url, `/api/v1/labels?place=${encodeURIComponent("/work/repo-t1")}`, "GET", bearer(w.ctrl2))).status).toBe(200);
		expect((await api(w.url, "/api/v1/labels/only-t1", "PATCH", bearer(w.ctrl2), { colour: "cyan" })).status).toBe(200);
		expect((await api(w.url, `/api/v1/tickets/${t2.id}/metadata`, "PATCH", bearer(w.ctrl2), { waits_for: [t1.id] })).status).toBe(200);
	});

	test("list tickets filters by open, repeated state, repeated place, holder, assigned_to, label, and tower_id", async () => {
		const w = await setupWorld();
		const tNew = await mkTicket(w.url, w.ctrl1, { title: "New", labels: ["Bug"] });
		const tReady = await mkTicket(w.url, w.ctrl1, { title: "Ready" });
		const tClaimed = await mkTicket(w.url, w.ctrl1, { title: "Claimed" });
		const tClosed = await mkTicket(w.url, w.ctrl1, { title: "Closed" });
		const tOther = await mkTicket(w.url, w.ctrl2, { place_key: "/work/repo-t2", place_label: "Repo T2", title: "T2" });
		const tThird = await mkTicket(w.url, w.humanToken, { place_key: "/work/repo-t3", place_label: "Repo T3", title: "T3" });
		await postUpdate(w.url, w.ctrl1, tReady.id, { state: "ready", text: "ready" });
		await api(w.url, `/api/v1/tickets/${tReady.id}/assignment`, "PUT", bearer(w.ctrl1), { terminal_key: "term2" });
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
			`/api/v1/tickets?holder=${encodeURIComponent(`${w.t1}/f1@term1`)}`,
			"GET",
			bearer(w.ctrl1),
		);
		expect(byHolder.body.tickets.map(x => x.ticket.id)).toEqual([tClaimed.id]);

		const byAssigned = await api<TicketListResponse>(w.url, "/api/v1/tickets?assigned_to=term2", "GET", bearer(w.ctrl1));
		expect(byAssigned.body.tickets.map(x => x.ticket.id)).toEqual([tReady.id]);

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
		await mintToken(w.url, w.humanToken, { role: "pilot", tower_id: t1b, flight_id: "f1", terminal_key: "term-t1b" });
		await putFlight(w.url, ctrl1b, t1b, "/work/repo-t1b", "f1", "term-t1b");

		// 1. New ticket: 403 for cross-tower terminal runs before 409 for new state.
		const tNew = await mkTicket(w.url, w.ctrl1, { title: "Still new" });
		const crossTower = await api<ErrBody>(w.url, `/api/v1/tickets/${tNew.id}/assignment`, "PUT", bearer(w.ctrl1), {
			terminal_key: "term9",
		});
		expect(crossTower.status).toBe(403);

		const newRefused = await api<ErrBody>(w.url, `/api/v1/tickets/${tNew.id}/assignment`, "PUT", bearer(w.ctrl1), {
			terminal_key: "term1",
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

		// 2. Non-done states (ready, claimed, blocked) always deliver sent_back: false even when raw JSON passes sent_back: true.
		await postUpdate(w.url, w.ctrl1, tNew.id, { state: "ready", text: "ready" });
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { terminal_key: "term1", sent_back: true })).toBe(false);
		await postUpdate(w.url, w.pilot1a, tNew.id, { state: "claimed", text: "" });
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { terminal_key: "term1", sent_back: true })).toBe(false);
		await postUpdate(w.url, w.pilot1a, tNew.id, { state: "blocked", text: "waiting" });
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { terminal_key: "term1", sent_back: true })).toBe(false);

		// 3. Done ticket reported by t1/f1@term1, followed by a controller note (pins kind = 'done' filter):
		//    same terminal and sibling terminal -> true; other flight / other tower -> false.
		await postUpdate(w.url, w.pilot1a, tNew.id, { state: "done", text: "done" });
		await postUpdate(w.url, w.ctrl1, tNew.id, { state: "done", text: "review note after done" });
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { terminal_key: "term1" })).toBe(true);
		await setFlightTerminal(w.url, w.humanToken, w.t1, "f1", "term1b");
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { terminal_key: "term1b" })).toBe(true);
		await setFlightTerminal(w.url, w.humanToken, w.t1, "f1", "term1");
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { terminal_key: "term2", sent_back: true })).toBe(false);
		expect(await assignAndReadSentBack(ctrl1b, tNew.id, { terminal_key: "term-t1b", sent_back: true })).toBe(false);

		// 4. Revoke term1's token for t1/f1: unowned fallback still matches done_term == term1 (human assigns).
		const tokens = await api<{ tokens: Array<{ token_id: string; terminal_key: string | null }> }>(
			w.url,
			"/api/v1/tokens",
			"GET",
			bearer(w.humanToken),
		);
		const term1Token = tokens.body.tokens.find(t => t.terminal_key === "term1");
		expect(term1Token).toBeDefined();
		expect((await api(w.url, `/api/v1/tokens/${term1Token!.token_id}`, "DELETE", bearer(w.humanToken))).status).toBe(204);
		expect(await assignAndReadSentBack(w.humanToken, tNew.id, { terminal_key: "term1" })).toBe(true);

		// 5. Reused terminal key now owned by t1/f2: sent_back becomes false.
		await setFlightTerminal(w.url, w.humanToken, w.t1, "f1", "term1b");
		await mintToken(w.url, w.humanToken, { role: "pilot", tower_id: w.t1, flight_id: "f2", terminal_key: "term1" });
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { terminal_key: "term1", sent_back: true })).toBe(false);

		// 6. Flights-table ownership check without pilot tokens:
		//    register flight f3 on term-f3 (other owner -> false), and flight f1 on term-f1-live (same flight -> true).
		await putFlight(w.url, w.ctrl1, w.t1, "/work/repo-t1", "f3", "term-f3");
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { terminal_key: "term-f3", sent_back: true })).toBe(false);
		await setFlightTerminal(w.url, w.humanToken, w.t1, "f1", "term-f1-live");
		expect(await assignAndReadSentBack(w.ctrl1, tNew.id, { terminal_key: "term-f1-live" })).toBe(true);
	});
});
