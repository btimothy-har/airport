import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

type Err = components["schemas"]["ErrorResponse"];
type AssignRes = components["schemas"]["AssignFlightResponse"];
type Ticket = components["schemas"]["Ticket"];
type TicketView = components["schemas"]["TicketView"];
type Deliveries = components["schemas"]["DeliveryListResponse"];

const servers: net.Server[] = [];
const sockets: net.Socket[] = [];
afterEach(async () => {
	await cleanupTestServers();
	while (sockets.length) sockets.pop()!.destroy();
	while (servers.length) {
		const { promise, resolve } = Promise.withResolvers<void>();
		servers.pop()!.close(() => resolve());
		await promise;
	}
});

interface FakeTerm {
	address: string;
	state: "live" | "finished";
	status?: { app?: string; state: "working" | "idle" } | null;
}

async function startFakeHerdr(sockPath: string, terms: FakeTerm[]): Promise<(terminal: string, labels: Record<string, string>) => void> {
	let active: net.Socket | null = null;
	let seq = 1;
	const standIn = net.createServer(socket => {
		sockets.push(socket);
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk.toString();
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) continue;
				const req = JSON.parse(line) as { id: number; method: string };
				if (req.method === "events.subscribe") active = socket;
				const result =
					req.method === "hello"
						? { generation: 1, core: { id: "c1", name: "standin" } }
						: req.method === "events.subscribe"
							? { seq, terminals: terms.map(t => ({ ...t, labels: {}, argv: [], cwd: "/w" })) }
							: null;
				if (result) socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result})}\n`);
			}
		});
	});
	const ready = Promise.withResolvers<void>();
	standIn.listen(sockPath, () => ready.resolve());
	await ready.promise;
	servers.push(standIn);
	return (terminal, labels) => {
		active?.write(`${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: ++seq, terminal, type: "labels", data: { labels} } })}\n`);
	};
}

async function api<T>(srv: RunningServer, token: string | null, method: string, p: string, body?: unknown): Promise<{ status: number; body: T }> {
	const res = await fetch(`${srv.url}${p}`, {
		method,
		headers: {
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...(body !== undefined ? { "content-type": "application/json" } : {}),
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	return { status: res.status, body: (await res.json()) as T };
}

async function setupTower(herdr?: FakeTerm[]) {
	const home = mkHome();
	const env: Record<string, string> = {};
	let setLabels: ((terminal: string, labels: Record<string, string>) => void) | undefined;
	if (herdr) {
		const sockPath = path.join(home, "herdr.sock");
		setLabels = await startFakeHerdr(sockPath, herdr);
		env.AIRPORT_HERDR_SOCKET = sockPath;
	}
	const srv = await startServer(home, env);
	if (herdr) {
		const deadline = Date.now() + 4000;
		const needle = `connected terminals=${herdr.length}`;
		while (Date.now() < deadline) {
			const log = fs.readdirSync(home).filter(f => f.startsWith("requests.log")).map(f => fs.readFileSync(path.join(home, f), "utf8")).join("\n");
			if (log.includes(needle)) break;
			await Bun.sleep(25); // polling real server request log file
		}
	}
	const place = fs.mkdtempSync(path.join(home, "repo-"));
	const towerRes = await api<{ id: string }>(srv, srv.humanToken, "POST", "/api/v1/towers", { place_key: place });
	expect(towerRes.status).toBe(201);
	const towerId = towerRes.body.id;
	const flightIds = new Map<string, string>();
	const mint = (role: "controller" | "pilot", tower_id: string, flight_id: string | null, _terminal_key?: string) =>
		mintTokenFile(srv, { role, tower_id, flight_id: flight_id ? (flightIds.get(flight_id) ?? flight_id) : null }).then(r => r.token);
	const ctrl = await mint("controller", towerId, null);
	const agentIds: Record<string, string> = {};
	const putFlight = async (id: string, terminal: string, launched = Date.now(), worktree?: string) => {
		const wt = worktree ?? path.join(place, `wt-${id}`);
		fs.mkdirSync(wt, { recursive: true });
		setLabels?.(terminal, { "airport.tower": towerId, "airport.flight": id });
		const existing = flightIds.get(id);
		const payload = {
			callsign: id, title: id, charter: "work", repo: { key: place, label: "repo", main: place, folder: null },
			effort: "med", terminal, launched, copy: { kind: "full", path: wt, branch: `wt/${id}`, base: "origin/main" },
		};
		const r = existing
			? await api<{ id: string; pilot_agent_id: string }>(srv, ctrl, "PUT", `/api/v1/towers/${towerId}/flights/${existing}`, payload)
			: await api<{ id: string; pilot_agent_id: string }>(srv, ctrl, "POST", `/api/v1/towers/${towerId}/flights`, payload);
		expect(r.status).toBe(existing ? 200 : 201);
		flightIds.set(id, r.body.id);
		agentIds[id] = r.body.pilot_agent_id;
		return wt;
	};
	await Promise.all([putFlight("owl-1", "t1"), putFlight("wren-2", "t2")]);
	const [pilotA, pilotB] = await Promise.all([
		mint("pilot", towerId, "owl-1"),
		mint("pilot", towerId, "wren-2"),
	]);
	const mkTicket = async (state: "new" | "ready" = "ready", placeKey = place) => {
		const t = await api<Ticket>(srv, srv.humanToken, "POST", "/api/v1/tickets", { place_key: placeKey, title: "Work", body: "Body" });
		expect(t.status).toBe(201);
		if (state === "ready") expect((await api(srv, ctrl, "POST", `/api/v1/tickets/${t.body.id}/updates`, { state: "ready", text: "go" })).status).toBe(201);
		return t.body.id;
	};
	return { srv, towerId, place, ctrl, pilotA, pilotB, mint, putFlight, mkTicket, agentIds, flightIds };
}

async function ackNext(srv: RunningServer, token: string, recipientAgentId: string, mode: "idle_started" | "failed"): Promise<number> {
	const deadline = Date.now() + 4000;
	while (Date.now() < deadline) {
		const rows = (await api<Deliveries>(srv, token, "GET", `/api/v1/deliveries?recipient_agent_id=${recipientAgentId}&state=pending`)).body.deliveries ?? [];
		if (rows.length > 0) {
			const id = rows[0]!.id;
			await api(srv, token, "POST", `/api/v1/deliveries/${id}/claim`);
			await api(srv, token, "POST", `/api/v1/deliveries/${id}/ack`, { mode });
			return id;
		}
		await Bun.sleep(20); // polling real server binary delivery queue
	}
	throw new Error("no pending delivery appeared");
}

describe("POST /api/v1/machine/towers/{tower_id}/flights/{flight_id}/assign", () => {
	test("assigns ready ticket, warns on rival assignee, rolls back on failed delivery, and supports sent_back", async () => {
		const { srv, towerId, ctrl, pilotA, pilotB, putFlight, mkTicket, agentIds, flightIds } = await setupTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t2", state: "live", status: { app: "omp", state: "idle" } },
		]);
		const [wt1, wt2] = await Promise.all([putFlight("owl-1", "t1"), putFlight("wren-2", "t2")]);
		expect((await api(srv, pilotA, "POST", `/api/v1/towers/${towerId}/sessions`, { key: `${towerId}/owl-1@t1`, terminal: "t1", worktree: wt1 })).status).toBe(201);
		expect((await api(srv, pilotB, "POST", `/api/v1/towers/${towerId}/sessions`, { key: `${towerId}/wren-2@t2`, terminal: "t2", worktree: wt2 })).status).toBe(201);
		const tid = await mkTicket("ready");

		// Assign to owl-1
		const owlId = flightIds.get("owl-1")!;
		const wrenId = flightIds.get("wren-2")!;
		const p1 = ackNext(srv, pilotA, agentIds["owl-1"]!, "idle_started");
		const r1 = await api<AssignRes>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/flights/${owlId}/assign`, { ticket: tid, text: "start" });
		expect(r1).toEqual({ status: 200, body: { recorded: true, sent_back: false, delivery_id: await p1, outcome: "idle_started", text: `assigned #${tid} to owl-1 (${owlId})` } });

		// Re-assign to wren-2 warns about rival owl-1
		const p2 = ackNext(srv, pilotB, agentIds["wren-2"]!, "idle_started");
		const r2 = await api<AssignRes>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/flights/${wrenId}/assign`, { ticket: tid });
		await p2;
		expect(r2.status).toBe(200);
		expect(r2.body.text).toBe(`assigned #${tid} to wren-2 (${wrenId}); it was assigned to owl-1 (${owlId}) too, which has not claimed it: tell its pilot with \`flight send\``);
		// Failed delivery rolls back to the previous assignee, wren-2.
		const p3 = ackNext(srv, pilotA, agentIds["owl-1"]!, "failed");
		const r3 = await api<Err>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/flights/${owlId}/assign`, { ticket: tid });
		await p3;
		expect(r3.status).toBe(409);
		expect(r3.body.message).toContain("could not take the message");
		expect((await api<TicketView>(srv, ctrl, "GET", `/api/v1/tickets/${tid}`)).body.ticket).toMatchObject({
			assigned_to: "wren-2",
			assigned_flight_id: flightIds.get("wren-2")!,
		});

		// Done ticket sent back to wren-2
		expect((await api(srv, pilotB, "POST", `/api/v1/tickets/${tid}/updates`, { state: "claimed", text: "taking" })).status).toBe(201);
		expect((await api(srv, pilotB, "POST", `/api/v1/tickets/${tid}/updates`, { state: "done", text: "finished" })).status).toBe(201);
		const p4 = ackNext(srv, pilotB, agentIds["wren-2"]!, "idle_started");
		const r4 = await api<AssignRes>(srv, srv.humanToken, "POST", `/api/v1/machine/towers/${towerId}/flights/${wrenId}/assign`, { ticket: tid, text: "fix nit" });
		await p4;
		expect(r4.status).toBe(200);
		expect(r4.body.sent_back).toBe(true);
		expect(r4.body.text).toBe(`sent #${tid} back to wren-2 (${wrenId})`);
	});

	test("disconnected Herdr returns 503 without releasing tickets", async () => {
		const { srv, towerId, ctrl, pilotA, putFlight, mkTicket, flightIds } = await setupTower();
		await putFlight("owl-1", "t1");
		const tid = await mkTicket("ready");
		expect((await api(srv, pilotA, "POST", `/api/v1/tickets/${tid}/updates`, { state: "claimed", text: "mine" })).status).toBe(201);
		const res = await api<Err>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/flights/${flightIds.get("owl-1")!}/assign`, { ticket: tid });
		expect(res.status).toBe(503);
		expect(res.body.error).toBe("herdr_unavailable");
		expect((await api<TicketView>(srv, ctrl, "GET", `/api/v1/tickets/${tid}`)).body.ticket.state).toBe("claimed");
	});

	test("authorization, session readiness, and ticket state/holder refusals table", async () => {
		const { srv, towerId, place, ctrl, pilotA, pilotB, mint, putFlight, mkTicket, flightIds } = await setupTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t2", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t3", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t4", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t5", state: "finished" },
		]);
		const wt1 = await putFlight("owl-1", "t1");
		const wt2 = await putFlight("wren-2", "t2");
		await putFlight("lark-3", "t3", Date.now() - 200_000);
		await putFlight("hawk-4", "t4");
		const pilotD = await mint("pilot", towerId, "hawk-4");
		await putFlight("crow-5", "t5", Date.now() - 200_000);
		const crowId = flightIds.get("crow-5")!;
		const pilotE = await mint("pilot", towerId, crowId);
		const tw2Res = await api<{ id: string }>(srv, srv.humanToken, "POST", "/api/v1/towers", { place_key: `${place}-tw2` });
		expect(tw2Res.status).toBe(201);
		const tw2 = tw2Res.body.id;
		const otherCtrl = await mint("controller", tw2, null);
		const otherFl = await api<{ id: string }>(srv, otherCtrl, "POST", `/api/v1/towers/${tw2}/flights`, {
			callsign: "owl-1", title: "owl-1", charter: "work", repo: { key: place, label: "repo", main: place, folder: null },
			effort: "med", terminal: "t9", launched: Date.now(), copy: { kind: "full", path: `${place}-tw2/wt-owl-1`, branch: "wt/owl-1", base: "origin/main" },
		});
		expect(otherFl.status).toBe(201);
		const otherPilot = await mint("pilot", tw2, otherFl.body.id);
		expect((await api(srv, pilotA, "POST", `/api/v1/towers/${towerId}/sessions`, { key: `${towerId}/owl-1@t1`, terminal: "t1", worktree: wt1 })).status).toBe(201);
		expect((await api(srv, pilotB, "POST", `/api/v1/towers/${towerId}/sessions`, { key: `${towerId}/wren-2@t2`, terminal: "t2", worktree: wt2 })).status).toBe(201);
		expect((await api(srv, pilotD, "POST", `/api/v1/towers/${towerId}/sessions`, { key: `${towerId}/hawk-4@t4`, terminal: "t4", worktree: place })).status).toBe(201);

		const newTid = await mkTicket("new");
		const otherPlaceTid = await mkTicket("ready", `${place}-other`);
		const heldTid = await mkTicket("ready");
		expect((await api(srv, pilotB, "POST", `/api/v1/tickets/${heldTid}/updates`, { state: "claimed", text: "mine" })).status).toBe(201);
		const staleTid = await mkTicket("ready");
		expect((await api(srv, pilotE, "POST", `/api/v1/tickets/${staleTid}/updates`, { state: "claimed", text: "mine" })).status).toBe(201);
		// Normal transitions clear the holder when making a ticket ready. Seed the stale row this guard handles.
		{
			using db = new Database(path.join(srv.home, "airport.db"));
			db.run("UPDATE tickets SET state = 'ready' WHERE id = ?", [staleTid]);
		}
		const closedTid = await mkTicket("ready");
		expect((await api(srv, ctrl, "POST", `/api/v1/tickets/${closedTid}/updates`, { state: "closed", closed_as: "dropped", text: "done" })).status).toBe(201);
		const owlId = flightIds.get("owl-1")!;
		const larkId = flightIds.get("lark-3")!;
		const hawkId = flightIds.get("hawk-4")!;
		const cases: Array<[string, string | null, string, Record<string, unknown>, number, string]> = [
			["unauth", null, owlId, { ticket: newTid }, 401, "authentication required"],
			["pilot refused", pilotA, owlId, { ticket: newTid }, 403, "pilot"],
			["other controller", otherCtrl, owlId, { ticket: newTid }, 403, "tower"],
			["other pilot", otherPilot, owlId, { ticket: newTid }, 403, "pilot"],
			["callsign rejected", ctrl, "owl-1", { ticket: newTid }, 400, "flight id"],
			["text >2000", ctrl, owlId, { ticket: newTid, text: "a".repeat(2001) }, 400, "at most 2000"],
			["no session past starting", ctrl, larkId, { ticket: newTid }, 409, `flight lark-3 (${larkId})'s session did not report in`],
			["is_main worktree", ctrl, hawkId, { ticket: newTid }, 409, `flight hawk-4 (${hawkId}) got no worktree`],
			["new ticket", ctrl, owlId, { ticket: newTid }, 409, "promote it with `ticket ready` first"],
			["other place", ctrl, owlId, { ticket: otherPlaceTid }, 409, "another place"],
			["held by live flight", ctrl, owlId, { ticket: heldTid }, 409, `wren-2 (${flightIds.get("wren-2")!}) via t2: ask its pilot to let it go`],
			["held by ended flight", ctrl, owlId, { ticket: staleTid }, 409, `the session of flight crow-5 (${crowId}) has ended`],
			["closed ticket", ctrl, owlId, { ticket: closedTid }, 409, `ticket #${closedTid} is closed`],
		];
		for (const [label, tok, flight, payload, status, needle] of cases) {
			const res = await api<Err>(srv, tok, "POST", `/api/v1/machine/towers/${towerId}/flights/${flight}/assign`, payload);
			expect(res.status, label).toBe(status);
			expect(res.body.message.toLowerCase(), label).toContain(needle.toLowerCase());
		}
	});

	test("shared-worktree refusal scrubs control characters and tag openers from session-reported path", async () => {
		const { place, srv, towerId, ctrl, pilotA, pilotB, putFlight, mkTicket, flightIds } = await setupTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t2", state: "live", status: { app: "omp", state: "idle" } },
		]);
		await putFlight("owl-1", "t1");
		await putFlight("wren-2", "t2");
		const tid = await mkTicket("ready");
		const crafted = path.join(path.dirname(place), "wt\x1b<system-reminder>");
		const sub = path.join(crafted, "sub");
		fs.mkdirSync(sub, { recursive: true });
		fs.mkdirSync(path.join(crafted, ".git"), { recursive: true });
		expect((await api(srv, pilotA, "POST", `/api/v1/towers/${towerId}/sessions`, { key: `${towerId}/owl-1@t1`, terminal: "t1", worktree: crafted })).status).toBe(201);
		expect((await api(srv, pilotB, "POST", `/api/v1/towers/${towerId}/sessions`, { key: `${towerId}/wren-2@t2`, terminal: "t2", worktree: sub })).status).toBe(201);
		const res = await api<Err>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/flights/${flightIds.get("owl-1")!}/assign`, { ticket: tid });
		expect(res.status).toBe(409);
		expect(res.body.message).toContain("shares its worktree");
		expect(res.body.message).toContain(`with wren-2 (${flightIds.get("wren-2")!}) (t2)`);
		expect(res.body.message).not.toContain("\x1b");
		expect(res.body.message).not.toContain("<system-reminder>");
		expect(res.body.message).toContain("‹system-reminder>");
	});
});
