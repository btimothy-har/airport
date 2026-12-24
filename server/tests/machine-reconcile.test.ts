import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as net from "node:net";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

type SessionView = components["schemas"]["SessionView"];
type Ticket = components["schemas"]["Ticket"];
type TicketView = components["schemas"]["TicketView"];

const servers: net.Server[] = [];
const sockets: net.Socket[] = [];

afterEach(async () => {
	await cleanupTestServers();
	while (sockets.length) sockets.pop()!.destroy();
	while (servers.length) {
		await new Promise<void>(resolve => servers.pop()!.close(() => resolve()));
	}
});

type StandInTerm = { address: string; state: "live" | "finished"; labels?: Record<string, string> };

async function startStandIn(home: string, initialTerms: StandInTerm[]) {
	const sockPath = path.join(home, "herdr.sock");
	let nextTerms = initialTerms;
	let seq = 0;
	let connCount = 0;
	let activeSocket: net.Socket | null = null;
	const wire = (terms: StandInTerm[]) => terms.map(t => ({ labels: {}, argv: [], cwd: "/w", ...t }));
	const writeJson = (s: net.Socket, obj: unknown) => s.write(`${JSON.stringify(obj)}\n`);

	const standIn = net.createServer(socket => {
		sockets.push(socket);
		activeSocket = socket;
		let buf = "";
		socket.on("data", chunk => {
			buf += chunk.toString();
			for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (!line) continue;
				const req = JSON.parse(line) as { id: number; method: string };
				if (req.method === "hello") {
					writeJson(socket, { jsonrpc: "2.0", id: req.id, result: { generation: 1, core: { id: "c1", name: "standin" } } });
				} else if (req.method === "events.subscribe") {
					connCount += 1;
					seq += 1;
					writeJson(socket, { jsonrpc: "2.0", id: req.id, result: { seq, terminals: wire(nextTerms) } });
				}
			}
		});
	});
	await new Promise<void>(resolve => standIn.listen(sockPath, resolve));
	servers.push(standIn);
	return {
		sockPath,
		waitConnected: (n = 1) => waitUntil(`stand-in connection ${n}`, async () => connCount >= n),
		sendEvent: (terminal: string, type: string, data: Record<string, unknown>) =>
			writeJson(activeSocket!, { jsonrpc: "2.0", method: "event", params: { seq: ++seq, terminal, type, data } }),
		sendMissed: (terms: StandInTerm[]) =>
			writeJson(activeSocket!, { jsonrpc: "2.0", method: "missed", params: { seq: ++seq, terminals: wire(terms) } }),
		dropClient: () => {
			activeSocket?.destroy();
			activeSocket = null;
		},
		setNextSnapshot: (terms: StandInTerm[]) => {
			nextTerms = terms;
		},
	};
}

const hdrs = (tok: string) => ({ authorization: `Bearer ${tok}`, "content-type": "application/json" });
const post = (url: string, tok: string, body: unknown) =>
	fetch(url, { method: "POST", headers: hdrs(tok), body: JSON.stringify(body) });

async function waitUntil(what: string, pred: () => Promise<boolean>, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await pred()) return;
		await Bun.sleep(25);
	}
	throw new Error(`timed out waiting for: ${what}`);
}

const sessionsOf = async (url: string, tok: string, towerId: string): Promise<SessionView[]> => {
	const body = (await (await fetch(`${url}/api/v1/towers/${encodeURIComponent(towerId)}/sessions`, { headers: hdrs(tok) })).json()) as {
		sessions: SessionView[];
	};
	return body.sessions;
};

const ticketOf = async (url: string, tok: string, id: number) =>
	(await (await fetch(`${url}/api/v1/tickets/${id}`, { headers: hdrs(tok) })).json()) as TicketView;

async function holdTicket(
	url: string,
	human: string,
	pilot: string,
	place: string,
	state: "claimed" | "blocked",
	assignAfter?: { flight_id: string; seen_holding_flight_id: string },
): Promise<Ticket> {
	const tk = (await (await post(`${url}/api/v1/tickets`, human, { place_key: place, title: "w", body: "b" })).json()) as Ticket;
	await post(`${url}/api/v1/tickets/${tk.id}/updates`, human, { state: "ready", text: "go" });
	await post(`${url}/api/v1/tickets/${tk.id}/updates`, pilot, { state: "claimed", text: "c" });
	if (state === "blocked") await post(`${url}/api/v1/tickets/${tk.id}/updates`, pilot, { state: "blocked", text: "b" });
	if (assignAfter) expect((await fetch(`${url}/api/v1/tickets/${tk.id}/assignment`, { method: "PUT", headers: hdrs(human), body: JSON.stringify(assignAfter) })).status).toBe(200);
	return tk;
}

async function putFlight(url: string, token: string, towerId: string, callsign: string, terminal: string, existingFlightId?: string): Promise<{ id: string; pilot_agent_id: string }> {
	const endpoint = existingFlightId
		? `${url}/api/v1/towers/${towerId}/flights/${existingFlightId}`
		: `${url}/api/v1/towers/${towerId}/flights`;
	const res = await fetch(endpoint, {
		method: existingFlightId ? "PUT" : "POST",
		headers: hdrs(token),
		body: JSON.stringify({
			callsign, title: callsign, charter: "test",
			repo: { key: "/tmp/p1", label: "p1", main: "/tmp/p1" },
			effort: "med", terminal, launched: 1000,
			copy: { kind: "full", path: `/tmp/wt-${towerId}-${callsign}`, branch: `wt/${callsign}`, base: "main" },
		}),
	});
	expect(res.status).toBe(existingFlightId ? 200 : 201);
	return (await res.json()) as { id: string; pilot_agent_id: string };
}

describe("Herdr feed automatic reconciliation", () => {
	test("TerminalEnded and TerminalLost end sessions, close SSE, broadcast events, release exact/orphan tickets, and protect restarted flights", async () => {
		const home = mkHome();
		const standIn = await startStandIn(home, [
			{ address: "p1", state: "live" },
			{ address: "p2", state: "live" },
			{ address: "p3", state: "live" },
		]);
		const srv = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected(1);
		const tok = srv.humanToken;
		const t1Res = await post(`${srv.url}/api/v1/towers`, tok, { place_key: "/tmp/p1" });
		expect(t1Res.status).toBe(201);
		const { id: t1 } = (await t1Res.json()) as { id: string };

		const [f1, f2, f3, fo] = await Promise.all([
			putFlight(srv.url, tok, t1, "f1", "p1"),
			putFlight(srv.url, tok, t1, "f2", "p2"),
			putFlight(srv.url, tok, t1, "f3", "p3"),
			putFlight(srv.url, tok, t1, "fo", "p_orphan"),
		]);
		const mint = (f: string) =>
			mintTokenFile(srv, { role: "pilot", tower_id: t1, flight_id: f }).then(r => r.token);
		const [pilot1, pilot2, pilot3, pilotOrphan] = await Promise.all([mint(f1.id), mint(f2.id), mint(f3.id), mint(fo.id)]);
		await post(`${srv.url}/api/v1/towers/${t1}/sessions`, tok, { agent_id: f1.pilot_agent_id, terminal: "p1", run_id: "r1" });
		await post(`${srv.url}/api/v1/towers/${t1}/sessions`, tok, { agent_id: f2.pilot_agent_id, terminal: "p2", run_id: "r2" });
		await post(`${srv.url}/api/v1/towers/${t1}/sessions`, tok, { agent_id: f3.pilot_agent_id, terminal: "p3", run_id: "r3" });

		const tk1 = await holdTicket(srv.url, tok, pilot1, "/tmp/p1", "claimed", { flight_id: f1.id, seen_holding_flight_id: f1.id });
		const tk2 = await holdTicket(srv.url, tok, pilot1, "/tmp/p1", "blocked", { flight_id: f2.id, seen_holding_flight_id: f1.id });
		await putFlight(srv.url, tok, t1, "fo", "p1", fo.id);
		const tkOrphan = await holdTicket(srv.url, tok, pilotOrphan, "/tmp/p1", "blocked");
		const tk3 = await holdTicket(srv.url, tok, pilot2, "/tmp/p1", "claimed", { flight_id: f2.id, seen_holding_flight_id: f2.id });
		const tk4 = await holdTicket(srv.url, tok, pilot3, "/tmp/p1", "claimed");

		const pilotAc = new AbortController();
		const pilotReader = (await fetch(`${srv.url}/api/v1/events?tower_id=${t1}&run_id=r1`, {
			headers: { authorization: `Bearer ${pilot1}` },
			signal: pilotAc.signal,
		})).body!.getReader();
		const humanAc = new AbortController();
		const humanReader = (await fetch(`${srv.url}/api/v1/events?tower_id=${t1}`, {
			headers: { authorization: `Bearer ${tok}` },
			signal: humanAc.signal,
		})).body!.getReader();
		const events: string[] = [];
		const pump = (async () => {
			const dec = new TextDecoder();
			try {
				while (true) {
					const { done, value } = await humanReader.read();
					if (done) break;
					events.push(dec.decode(value, { stream: true }));
				}
			} catch {
				// Expected when humanAc.abort() closes the SSE stream at test end.
			}
		})();

		standIn.sendEvent("p1", "finished", { reason: "exited", exit_code: 0, signal: null, finished_ms: Date.now() });
		await waitUntil("p1 ended", async () => (await sessionsOf(srv.url, tok, t1)).find(s => s.key === `${t1}/f1@p1`)?.presence === "ended");

		const closed = await Promise.race([
			(async () => { while (!(await pilotReader.read()).done) {} return true; })(),
			Bun.sleep(2000).then(() => false),
		]);
		pilotAc.abort();
		expect(closed).toBe(true);

		await waitUntil("presence + ticket SSE broadcasts", async () => {
			const s = events.join("");
			return s.includes("event: session_presence_updated") && s.includes(`"session_key":"${t1}/f1@p1"`) && s.includes(`"ticket_id":${tk1.id}`) && s.includes(`"ticket_id":${tkOrphan.id}`);
		});
		humanAc.abort();
		await pump;

		const v1 = await ticketOf(srv.url, tok, tk1.id);
		expect(v1.ticket).toMatchObject({ state: "ready", holder: null, assigned_to: null });
		expect(v1.ticket.assigned_flight_id).toBeUndefined();
		expect(v1.updates.at(-1)).toMatchObject({ kind: "release_session_end", author: "program", text: "the flight's session ended" });
		expect((await ticketOf(srv.url, tok, tk2.id)).ticket).toMatchObject({ state: "ready", holder: null, assigned_to: "f2", assigned_flight_id: f2.id });
		expect((await ticketOf(srv.url, tok, tkOrphan.id)).ticket.state).toBe("ready");
		expect((await ticketOf(srv.url, tok, tk3.id)).ticket).toMatchObject({ state: "claimed", holder: `${t1}/f2@p2`, assigned_to: "f2", assigned_flight_id: f2.id });

		standIn.sendEvent("p3", "lost", { reason: "signaled", exit_code: null, signal: 9, finished_ms: null });
		await waitUntil("p3 lost", async () => (await sessionsOf(srv.url, tok, t1)).find(s => s.key === `${t1}/f3@p3`)?.presence === "ended");
		expect((await ticketOf(srv.url, tok, tk4.id)).ticket.state).toBe("ready");
	});

	test("Disconnected no-ops, Reconnected and Missed settle absent/finished/orphan holders, ended towers are skipped, and controller /exit stays live", async () => {
		const home = mkHome();
		const standIn = await startStandIn(home, [
			{ address: "p1", state: "live" },
			{ address: "p2", state: "live" },
			{ address: "p3", state: "live" },
			{ address: "p_orphan", state: "live" },
			{ address: "c1", state: "live" },
		]);
		const srv = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected(1);
		const tok = srv.humanToken;
		const { id: t1 } = (await (await post(`${srv.url}/api/v1/towers`, tok, { place_key: "/tmp/p1" })).json()) as { id: string };
		const { id: tOld } = (await (await post(`${srv.url}/api/v1/towers`, tok, { place_key: "/tmp/p_old" })).json()) as { id: string };

		const mint = async (f: string, term: string) => {
			const r = await fetch(`${srv.url}/api/v1/towers/${t1}/flights`, {
				method: "POST",
				headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
				body: JSON.stringify({
					callsign: f, title: f, charter: "c", terminal: term, launched: 1000,
					repo: { key: "/tmp/p1", label: "p1", main: "/tmp/p1" },
					copy: { kind: "full", path: `/tmp/wt/${f}`, branch: `wt/${f}`, base: "main" },
				}),
			});
			expect(r.status).toBe(201);
			const fl = (await r.json()) as { id: string };
			const token = (await mintTokenFile(srv, { role: "pilot", tower_id: t1, flight_id: fl.id })).token;
			return { id: fl.id, token };
		};
		const [m1, m2, m3, mo] = await Promise.all([mint("f1", "p1"), mint("f2", "p2"), mint("f3", "p3"), mint("fo", "p_orphan")]);
		const [p1, p2, p3, po] = [m1.token, m2.token, m3.token, mo.token];

		const oldF1 = await putFlight(srv.url, tok, tOld, "f1", "p_old");
		await post(`${srv.url}/api/v1/towers/${t1}/sessions`, p1, { terminal: "p1", run_id: "r1" });
		await post(`${srv.url}/api/v1/towers/${t1}/sessions`, p2, { terminal: "p2", run_id: "r2" });
		await post(`${srv.url}/api/v1/towers/${t1}/sessions`, p3, { terminal: "p3", run_id: "r3" });
		await post(`${srv.url}/api/v1/towers/${t1}/sessions`, (await mintTokenFile(srv, { role: "controller", tower_id: t1, flight_id: null })).token, { terminal: "c1", run_id: "rc1" });
		await post(`${srv.url}/api/v1/towers/${tOld}/sessions`, tok, { agent_id: oldF1.pilot_agent_id, terminal: "p_old", run_id: "rold" });

		const db = new Database(path.join(home, "airport.db"));
		db.run("UPDATE tower_state SET ended_at = 1 WHERE tower_id = ?", [tOld]);
		db.close();

		const [tk1, tk2, tk3, tkOrphan] = await Promise.all([
			holdTicket(srv.url, tok, p1, "/tmp/p1", "claimed"),
			holdTicket(srv.url, tok, p2, "/tmp/p1", "claimed"),
			holdTicket(srv.url, tok, p3, "/tmp/p1", "claimed"),
			holdTicket(srv.url, tok, po, "/tmp/p1", "claimed"),
		]);
		standIn.setNextSnapshot([
			{ address: "p1", state: "live", labels: { "airport.tower": t1, "airport.flight": m1.id } },
			{ address: "p2", state: "finished", labels: { "airport.tower": t1, "airport.flight": m2.id } },
			{ address: "c1", state: "live", labels: { "airport.tower": t1, "airport.role": "controller" } },
		]);
		standIn.dropClient();
		await standIn.waitConnected(2);
		await waitUntil("Reconnected settled p2, p3, orphan", async () => {
			const s = await sessionsOf(srv.url, tok, t1);
			return s.find(x => x.key === `${t1}/f2@p2`)?.presence === "ended"
				&& s.find(x => x.key === `${t1}/f3@p3`)?.presence === "ended"
				&& (await ticketOf(srv.url, tok, tkOrphan.id)).ticket.state === "ready";
		});

		expect((await sessionsOf(srv.url, tok, t1)).find(s => s.key === `controller:${t1}`)?.presence).not.toBe("ended");
		expect((await ticketOf(srv.url, tok, tk1.id)).ticket.state).toBe("claimed");
		expect((await ticketOf(srv.url, tok, tk2.id)).ticket.state).toBe("ready");
		expect((await ticketOf(srv.url, tok, tk3.id)).ticket.state).toBe("ready");

		standIn.sendEvent("p_old", "finished", { reason: "exited", exit_code: 0, signal: null, finished_ms: Date.now() });
		standIn.sendMissed([{ address: "c1", state: "live", labels: { "airport.tower": t1, "airport.role": "controller" } }]);
		await waitUntil("Missed ended p1", async () => (await sessionsOf(srv.url, tok, t1)).find(s => s.key === `${t1}/f1@p1`)?.presence === "ended");
		expect((await ticketOf(srv.url, tok, tk1.id)).ticket.state).toBe("ready");
		expect((await sessionsOf(srv.url, tok, tOld)).find(s => s.key === `${tOld}/f1@p_old`)?.presence).not.toBe("ended");
	});

	test("Connected([]) from an empty or wrong Herdr core automatically ends pre-existing sessions and releases tickets", async () => {
		const home = mkHome();
		const srv1 = await startServer(home);
		const tok = srv1.humanToken;
		const { id: t1 } = (await (await post(`${srv1.url}/api/v1/towers`, tok, { place_key: "/tmp/p1" })).json()) as { id: string };
		const f1 = await putFlight(srv1.url, tok, t1, "f1", "p1");
		const pilot1 = (await mintTokenFile(srv1, { role: "pilot", tower_id: t1, flight_id: f1.id })).token;
		await post(`${srv1.url}/api/v1/towers/${t1}/sessions`, tok, { agent_id: f1.pilot_agent_id, terminal: "p1", run_id: "r1" });
		const tk1 = await holdTicket(srv1.url, tok, pilot1, "/tmp/p1", "claimed");
		await srv1.stop();

		const emptyCore = await startStandIn(home, []);
		const srv2 = await startServer(home, { AIRPORT_HERDR_SOCKET: emptyCore.sockPath });
		await emptyCore.waitConnected(1);
		await waitUntil("Connected([]) ended f1@p1", async () => (await sessionsOf(srv2.url, tok, t1)).find(s => s.key === `${t1}/f1@p1`)?.presence === "ended");
		expect((await ticketOf(srv2.url, tok, tk1.id)).ticket).toMatchObject({ state: "ready", holder: null });
	});

	test("registering a session on a finished terminal settles and releases tickets immediately, while absent or live terminals stay live", async () => {
		const home = mkHome();
		const standIn = await startStandIn(home, [
			{ address: "p_live", state: "live" },
			{ address: "p_fin", state: "finished" },
		]);
		const srv = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected(1);
		const tok = srv.humanToken;
		const t1Res = await post(`${srv.url}/api/v1/towers`, tok, { place_key: "/tmp/p1" });
		expect(t1Res.status).toBe(201);
		const t1 = ((await t1Res.json()) as { id: string }).id;
		const putFinRes = await fetch(`${srv.url}/api/v1/towers/${t1}/flights`, {
			method: "POST",
			headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
			body: JSON.stringify({
				callsign: "f1", title: "f1", charter: "c", terminal: "p_fin", launched: 1000,
				repo: { key: "/tmp/p1", label: "p1", main: "/tmp/p1" },
				copy: { kind: "full", path: "/tmp/wt/f1", branch: "wt/f1", base: "main" },
			}),
		});
		expect(putFinRes.status).toBe(201);
		const finFl = (await putFinRes.json()) as { id: string; pilot_agent_id: string };
		const pilotFin = (await mintTokenFile(srv, { role: "pilot", tower_id: t1, flight_id: finFl.id })).token;
		const tk = await holdTicket(srv.url, tok, pilotFin, "/tmp/p1", "claimed");

		// Registering a session whose terminal Herdr already reports finished settles immediately and releases its ticket.
		const f2 = await putFlight(srv.url, tok, t1, "f2", "p_absent");
		const f3 = await putFlight(srv.url, tok, t1, "f3", "p_live");
		const regFin = await post(`${srv.url}/api/v1/towers/${t1}/sessions`, tok, { agent_id: finFl.pilot_agent_id, terminal: "p_fin", run_id: "r1" });
		expect(regFin.status).toBe(201);
		expect(await regFin.json()).toMatchObject({ key: `${t1}/f1@p_fin`, run_id: "r1", presence: "ended", ended_reason: "process_gone" });
		const released = await ticketOf(srv.url, tok, tk.id);
		expect(released.ticket).toMatchObject({ state: "ready", holder: null });
		expect(released.updates.at(-1)).toMatchObject({ kind: "release_session_end", author: "program", text: "the flight's session ended" });

		// Registering a new run on the same already-finished terminal also settles immediately.
		const regFin2 = await post(`${srv.url}/api/v1/towers/${t1}/sessions`, tok, { agent_id: finFl.pilot_agent_id, terminal: "p_fin", run_id: "r2" });
		expect(regFin2.status).toBe(201);
		expect(await regFin2.json()).toMatchObject({ key: `${t1}/f1@p_fin`, run_id: "r2", presence: "ended", ended_reason: "process_gone" });

		// Registering a terminal absent from the feed (e.g. TerminalStarted not yet applied) stays live.
		const regAbsent = await post(`${srv.url}/api/v1/towers/${t1}/sessions`, tok, { agent_id: f2.pilot_agent_id, terminal: "p_absent", run_id: "r3" });
		expect(regAbsent.status).toBe(201);
		expect(await regAbsent.json()).toMatchObject({ key: `${t1}/f2@p_absent`, run_id: "r3", presence: "live", ended_reason: null });

		// Registering a live terminal stays live.
		const regLive = await post(`${srv.url}/api/v1/towers/${t1}/sessions`, tok, { agent_id: f3.pilot_agent_id, terminal: "p_live", run_id: "r4" });
		expect(regLive.status).toBe(201);
		expect(await regLive.json()).toMatchObject({ key: `${t1}/f3@p_live`, run_id: "r4", presence: "live", ended_reason: null });

		const rows = await sessionsOf(srv.url, tok, t1);
		expect(rows.find(s => s.key === `${t1}/f1@p_fin` && s.run_id === "r2")).toMatchObject({ run_id: "r2", presence: "ended", ended_reason: "process_gone" });
		expect(rows.find(s => s.key === `${t1}/f2@p_absent`)).toMatchObject({ run_id: "r3", presence: "live", ended_reason: null });
		expect(rows.find(s => s.key === `${t1}/f3@p_live`)).toMatchObject({ run_id: "r4", presence: "live", ended_reason: null });
	});

	test("ending a session registered on a terminal other than the flight's launch record still releases its claimed ticket", async () => {
		const home = mkHome();
		const standIn = await startStandIn(home, [
			{ address: "p_launch", state: "live" },
			{ address: "p_other", state: "live" },
		]);
		const srv = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected(1);
		const tok = srv.humanToken;
		const t1 = ((await (await post(`${srv.url}/api/v1/towers`, tok, { place_key: "/tmp/p1" })).json()) as { id: string }).id;
		const f1 = await putFlight(srv.url, tok, t1, "f1", "p_launch");
		const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: t1, flight_id: f1.id })).token;
		expect((await post(`${srv.url}/api/v1/towers/${t1}/sessions`, tok, { agent_id: f1.pilot_agent_id, terminal: "p_other", run_id: "r1" })).status).toBe(201);
		const tk = await holdTicket(srv.url, tok, pilot, "/tmp/p1", "claimed");

		standIn.sendEvent("p_other", "finished", { reason: "exited", exit_code: 0, signal: null, finished_ms: Date.now() });
		await waitUntil("p_other ended", async () => (await sessionsOf(srv.url, tok, t1)).find(s => s.run_id === "r1")?.presence === "ended");
		const after = await ticketOf(srv.url, tok, tk.id);
		expect(after.ticket).toMatchObject({ state: "ready", holder: null });
	});

	test("ending an old terminal after a flight has a live session on a new terminal leaves its claimed ticket claimed", async () => {
		const home = mkHome();
		const standIn = await startStandIn(home, [
			{ address: "p_old", state: "live" },
			{ address: "p_new", state: "live" },
		]);
		const srv = await startServer(home, { AIRPORT_HERDR_SOCKET: standIn.sockPath });
		await standIn.waitConnected(1);
		const tok = srv.humanToken;
		const t1 = ((await (await post(`${srv.url}/api/v1/towers`, tok, { place_key: "/tmp/p1" })).json()) as { id: string }).id;
		const f1 = await putFlight(srv.url, tok, t1, "f1", "p_old");
		standIn.sendMissed([
			{ address: "p_old", state: "live", labels: { "airport.tower": t1, "airport.flight": f1.id } },
			{ address: "p_new", state: "live", labels: { "airport.tower": t1, "airport.flight": f1.id } },
		]);
		expect((await post(`${srv.url}/api/v1/towers/${t1}/sessions`, tok, { agent_id: f1.pilot_agent_id, terminal: "p_old", run_id: "r_old" })).status).toBe(201);
		// Flight restarts onto a new terminal; old run is ended as replaced while new run stays live.
		expect((await post(`${srv.url}/api/v1/towers/${t1}/sessions`, tok, { agent_id: f1.pilot_agent_id, terminal: "p_new", run_id: "r_new" })).status).toBe(201);
		const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: t1, flight_id: f1.id })).token;
		const tk = await holdTicket(srv.url, tok, pilot, "/tmp/p1", "claimed");
		// Also add another session on p_old so we can observe when reconcile_terminal_ended("p_old") finishes.
		const f2 = await putFlight(srv.url, tok, t1, "f2", "p_old");
		expect((await post(`${srv.url}/api/v1/towers/${t1}/sessions`, tok, { agent_id: f2.pilot_agent_id, terminal: "p_old", run_id: "r_f2" })).status).toBe(201);

		standIn.sendEvent("p_old", "finished", { reason: "exited", exit_code: 0, signal: null, finished_ms: Date.now() });
		await waitUntil("p_old reconcile settled f2", async () => (await sessionsOf(srv.url, tok, t1)).find(s => s.run_id === "r_f2")?.presence === "ended");
		const after = await ticketOf(srv.url, tok, tk.id);
		expect(after.ticket.state).toBe("claimed");
		expect((await sessionsOf(srv.url, tok, t1)).find(s => s.run_id === "r_new")?.presence).toBe("live");
	});
});
