import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

type Err = components["schemas"]["ErrorResponse"];
type SendRes = components["schemas"]["SendMessageResponse"];
type Deliveries = components["schemas"]["DeliveryListResponse"];
type Inbox = components["schemas"]["ControllerInboxResponse"];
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
				if (result) socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
			}
		});
	});
	const ready = Promise.withResolvers<void>();
	standIn.listen(sockPath, () => ready.resolve());
	await ready.promise;
	servers.push(standIn);
	return (terminal, labels) => {
		active?.write(`${JSON.stringify({ jsonrpc: "2.0", method: "event", params: { seq: ++seq, terminal, type: "labels", data: { labels } } })}\n`);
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
	const towerRes = await api<{ id: string }>(srv, srv.humanToken, "POST", "/api/v1/towers", { place_key: place, place_path: place });
	expect(towerRes.status).toBe(201);
	const towerId = towerRes.body.id;
	const mint = (role: "controller" | "pilot", tower_id: string, flight_id: string | null, terminal_key: string) =>
		mintTokenFile(srv, { role, tower_id, flight_id, terminal_key }).then(r => r.token);
	const [ctrl, pilotA, pilotB] = await Promise.all([
		mint("controller", towerId, null, `controller:${towerId}`),
		mint("pilot", towerId, "owl-1", "t1"),
		mint("pilot", towerId, "wren-2", "t2"),
	]);
	const putFlight = async (id: string, terminal: string, launched = Date.now()) => {
		setLabels?.(terminal, { "airport.tower": towerId, "airport.flight": id });
		const r = await api(srv, ctrl, "PUT", `/api/v1/towers/${towerId}/flights/${id}`, {
			id, title: id, charter: "work", repo: { key: place, label: "repo", main: place, folder: null },
			effort: "med", terminal, launched, copy: { kind: "full", path: path.join(place, `wt-${id}`), branch: `wt/${id}`, base: "origin/main" },
		});
		expect(r.status).toBe(200);
	};
	return { home, srv, towerId, place, ctrl, pilotA, pilotB, mint, putFlight };
}

async function ackNext(
	srv: RunningServer,
	token: string,
	term: string,
	mode: "idle_started" | "queued_aside" | "failed",
): Promise<{ id: number; payload: unknown }> {
	const deadline = Date.now() + 4000;
	while (Date.now() < deadline) {
		const rows = (await api<Deliveries>(srv, token, "GET", `/api/v1/deliveries?terminal_key=${term}&state=pending`)).body.deliveries ?? [];
		if (rows.length > 0) {
			const row = rows[0]!;
			await api(srv, token, "POST", `/api/v1/deliveries/${row.id}/claim`);
			await api(srv, token, "POST", `/api/v1/deliveries/${row.id}/ack`, { mode });
			return { id: row.id, payload: row.payload };
		}
		await Bun.sleep(20); // polling real server binary delivery queue
	}
	throw new Error("no pending delivery appeared");
}

async function withdrawNext(srv: RunningServer, token: string, term: string): Promise<number> {
	const deadline = Date.now() + 4000;
	while (Date.now() < deadline) {
		const rows = (await api<Deliveries>(srv, token, "GET", `/api/v1/deliveries?terminal_key=${term}&state=pending`)).body.deliveries ?? [];
		if (rows.length > 0) {
			const row = rows[0]!;
			expect((await api(srv, token, "POST", `/api/v1/deliveries/${row.id}/withdraw`)).status).toBe(200);
			return row.id;
		}
		await Bun.sleep(20); // polling real server binary delivery queue
	}
	throw new Error("no pending delivery appeared to withdraw");
}

async function openSse(srv: RunningServer, token: string, query: string) {
	const ac = new AbortController();
	const res = await fetch(`${srv.url}/api/v1/events?${query}`, {
		headers: { authorization: `Bearer ${token}` },
		signal: ac.signal,
	});
	expect(res.status).toBe(200);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	const frames: Array<{ event?: string; data: { type: string; data: Record<string, unknown> } }> = [];
	const waiters: Array<() => void> = [];
	const notify = () => {
		while (waiters.length) waiters.pop()!();
	};
	let buf = "";
	void (async () => {
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				buf += dec.decode(value, { stream: true });
				for (let sep = buf.indexOf("\n\n"); sep !== -1; sep = buf.indexOf("\n\n")) {
					const block = buf.slice(0, sep);
					buf = buf.slice(sep + 2);
					let event: string | undefined;
					const dataLines: string[] = [];
					for (const line of block.split("\n")) {
						if (line.startsWith("event:")) event = line.slice(6).trim();
						else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
					}
					if (dataLines.length) {
						frames.push({ event, data: JSON.parse(dataLines.join("\n")) });
						notify();
					}
				}
			}
		} catch {
			// Aborted on close.
		} finally {
			notify();
		}
	})();

	async function waitFor(pred: (list: typeof frames) => boolean) {
		while (!pred(frames)) {
			const gate = Promise.withResolvers<void>();
			waiters.push(gate.resolve);
			await gate.promise;
		}
	}

	return { frames, waitFor, close: () => ac.abort() };
}

describe("POST /api/v1/machine/towers/{tower_id}/messages", () => {
	test("pilot to controller stores a trimmed direct message, updates inbox and SSE while Herdr is disconnected; flight target returns 503", async () => {
		const { srv, towerId, ctrl, pilotA, putFlight } = await setupTower();
		await putFlight("owl-1", "t1");
		const sse = await openSse(srv, ctrl, `tower_id=${towerId}&scope=message_created,inbox_unread_updated`);
		try {
			const toCtrl = await api<SendRes>(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "controller", text: "  need ruling  " });
			expect(toCtrl.status).toBe(200);
			expect(toCtrl.body).toEqual({ text: "sent to the controller: it reads it with its updates" });
			expect("delivery_id" in toCtrl.body).toBe(false);
			expect("outcome" in toCtrl.body).toBe(false);

			const inbox = (await api<Inbox>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/inbox`)).body;
			expect(inbox.counts).toEqual({ total: 1, updates: 0, messages: 1, conditions: 0 });
			expect(inbox.messages).toHaveLength(1);
			const msg = inbox.messages[0]!;
			expect(msg).toMatchObject({
				tower_id: towerId,
				sender_kind: "pilot",
				sender: "owl-1",
				recipient: "controller",
				text: "need ruling",
			});
			expect(typeof msg.at).toBe("number");
			expect(inbox.message_cursor).toBe(msg.id);

			await sse.waitFor(list =>
				list.some(f => f.event === "message_created") &&
				list.some(f => f.event === "inbox_unread_updated" && f.data.data.messages === 1),
			);
			expect(sse.frames.find(f => f.event === "message_created")?.data.data).toEqual({
				message_id: msg.id,
				tower_id: towerId,
				sender_kind: "pilot",
			});
			expect(sse.frames.find(f => f.event === "inbox_unread_updated")?.data.data).toEqual({
				tower_id: towerId,
				total: 1,
				updates: 0,
				messages: 1,
				conditions: 0,
			});

			const disc = await api<Err>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "owl-1", text: "ping" });
			expect(disc.status).toBe(503);
			expect(disc.body.error).toBe("herdr_unavailable");
		} finally {
			sse.close();
		}
	});

	test("controller and pilot live flight sends deliver, log to messages, emit message_created, and stay out of controller inbox", async () => {
		const { home, srv, towerId, place, ctrl, pilotA, pilotB, mint, putFlight } = await setupTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t2", state: "live", status: { app: "omp", state: "working" } },
			{ address: "t3", state: "finished" },
		]);
		await putFlight("owl-1", "t1");
		await putFlight("wren-2", "t2");
		await putFlight("lark-3", "t3");

		const sse = await openSse(srv, ctrl, `tower_id=${towerId}&scope=message_created,inbox_unread_updated`);
		try {
			const padded = `  ${"x".repeat(2005)}  `;
			const p1 = ackNext(srv, pilotA, "t1", "idle_started");
			const r1 = await api<SendRes>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "owl-1", text: padded });
			const a1 = await p1;
			expect(r1).toEqual({ status: 200, body: { delivery_id: a1.id, outcome: "idle_started", text: "sent to owl-1" } });
			expect(a1.payload).toBe(padded);

			const p2 = ackNext(srv, pilotB, "t2", "queued_aside");
			const r2 = await api<SendRes>(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "wren-2", text: "  hi  " });
			const a2 = await p2;
			expect(r2).toEqual({ status: 200, body: { delivery_id: a2.id, outcome: "queued_aside", text: "sent to wren-2" } });
			expect(a2.payload).toBe("hi");

			const p3 = ackNext(srv, pilotB, "t2", "failed");
			const r3 = await api<Err>(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "wren-2", text: "fail" });
			await p3;
			expect(r3.status).toBe(409);
			expect(r3.body.message).toBe("flight wren-2's session could not take the message: not delivered; send it to the controller instead");

			await sse.waitFor(list => list.filter(f => f.event === "message_created").length === 2);
			const db = new Database(path.join(home, "airport.db"), { readonly: true });
			const rows = db
				.query<{ id: number; tower_id: string; sender_kind: string; sender: string | null; recipient: string; text: string }, [string]>(
					"SELECT id, tower_id, sender_kind, sender, recipient, text FROM messages WHERE tower_id = ? ORDER BY id ASC",
				)
				.all(towerId);
			db.close();
			expect(rows).toEqual([
				{ id: rows[0]!.id, tower_id: towerId, sender_kind: "controller", sender: "controller", recipient: "owl-1", text: padded },
				{ id: rows[1]!.id, tower_id: towerId, sender_kind: "pilot", sender: "owl-1", recipient: "wren-2", text: "hi" },
			]);
			expect(sse.frames.filter(f => f.event === "message_created").map(f => f.data.data)).toEqual([
				{ message_id: rows[0]!.id, tower_id: towerId, sender_kind: "controller" },
				{ message_id: rows[1]!.id, tower_id: towerId, sender_kind: "pilot" },
			]);

			const inbox = (await api<Inbox>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/inbox`)).body;
			expect(inbox.counts.messages).toBe(0);
			expect(inbox.messages).toEqual([]);

			// Sentinel pilot->controller message proves neither earlier send emitted inbox_unread_updated.
			expect((await api<SendRes>(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "controller", text: "sentinel" })).status).toBe(200);
			await sse.waitFor(list => list.some(f => f.event === "inbox_unread_updated" && f.data.data.messages === 1));
			const unreadFrames = sse.frames.filter(f => f.event === "inbox_unread_updated");
			expect(unreadFrames).toHaveLength(1);
			expect(unreadFrames[0]!.data.data.messages).toBe(1);

			// Ended flight refusal leaves claimed tickets untouched (reconciliation owns release)
			const pilotC = await mint("pilot", towerId, "lark-3", "t3");
			const tk = await api<{ id: number }>(srv, srv.humanToken, "POST", "/api/v1/tickets", { place_key: place, place_label: "Repo", title: "held", body: "body" });
			expect(tk.status).toBe(201);
			expect((await api(srv, ctrl, "POST", `/api/v1/tickets/${tk.body.id}/updates`, { state: "ready", text: "go" })).status).toBe(201);
			expect((await api(srv, pilotC, "POST", `/api/v1/tickets/${tk.body.id}/updates`, { state: "claimed", text: "mine" })).status).toBe(201);
			const ended = await api<Err>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "lark-3", text: "ping" });
			expect(ended.status).toBe(409);
			expect(ended.body.message).toBe("flight lark-3's session has ended: start it again, on the user's yes");
			const after = await api<{ ticket: { state: string } }>(srv, ctrl, "GET", `/api/v1/tickets/${tk.body.id}`);
			expect(after.body.ticket.state).toBe("claimed");
		} finally {
			sse.close();
		}
	});

	test("controller message exceeding 8000 characters is refused with 400 before creating a delivery or message row", async () => {
		const { home, srv, towerId, ctrl, putFlight } = await setupTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
		]);
		await putFlight("owl-1", "t1");

		const res = await api<Err>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, {
			to: "owl-1",
			text: "a".repeat(8001),
		});
		expect(res.status).toBe(400);
		expect(res.body.error).toBe("bad_request");

		const deliveries = (await api<Deliveries>(srv, ctrl, "GET", `/api/v1/deliveries?terminal_key=t1`)).body.deliveries ?? [];
		expect(deliveries).toEqual([]);
		const db = new Database(path.join(home, "airport.db"), { readonly: true });
		const count = db.query<{ c: number }, [string]>("SELECT COUNT(*) AS c FROM messages WHERE tower_id = ?").get(towerId)!.c;
		db.close();
		expect(count).toBe(0);
	});

	test("withdrawn pilot delivery returns 409 without logging a message or emitting message_created", async () => {
		const { home, srv, towerId, ctrl, pilotA, putFlight } = await setupTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
		]);
		await putFlight("owl-1", "t1");
		const sse = await openSse(srv, ctrl, `tower_id=${towerId}&scope=message_created`);
		try {
			const withdraw = withdrawNext(srv, ctrl, "t1");
			const res = await api<Err>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, {
				to: "owl-1",
				text: "hello",
			});
			await withdraw;
			expect(res.status).toBe(409);
			expect(res.body.error).toBe("conflict");

			const db = new Database(path.join(home, "airport.db"), { readonly: true });
			const count = db.query<{ c: number }, [string]>("SELECT COUNT(*) AS c FROM messages WHERE tower_id = ?").get(towerId)!.c;
			db.close();
			expect(count).toBe(0);

			// Sentinel confirms no message_created was emitted for the withdrawn send.
			expect((await api<SendRes>(srv, pilotA, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "controller", text: "after withdraw" })).status).toBe(200);
			await sse.waitFor(list => list.length >= 1);
			expect(sse.frames).toHaveLength(1);
			expect(sse.frames[0]!.data.data.sender_kind).toBe("pilot");
		} finally {
			sse.close();
		}
	});

	test("authorization and validation refusals table", async () => {
		const { srv, towerId, ctrl, pilotA, mint, putFlight } = await setupTower();
		await putFlight("owl-1", "t1");
		const [otherCtrl, otherPilot, flightless, unknownPilot, ctrlFlightPilot] = await Promise.all([
			mint("controller", "tw_2", null, "controller:tw_2"),
			mint("pilot", "tw_2", "owl-1", "t9"),
			mint("pilot", towerId, null, "t8"),
			mint("pilot", towerId, "ghost-9", "t7"),
			mint("pilot", towerId, "controller", "t6"),
		]);
		const cases: Array<[string, string | null, Record<string, unknown>, number, string]> = [
			["unauth", null, { to: "owl-1", text: "hi" }, 401, "authentication required"],
			["human refused", srv.humanToken, { to: "owl-1", text: "hi" }, 403, "a tower session token is required to send messages"],
			["other controller", otherCtrl, { to: "owl-1", text: "hi" }, 403, "tower"],
			["other tower pilot", otherPilot, { to: "owl-1", text: "hi" }, 403, "tower"],
			["flightless pilot", flightless, { to: "owl-1", text: "hi" }, 403, "pilot token missing flight_id"],
			["unknown pilot sender", unknownPilot, { to: "owl-1", text: "hi" }, 403, "send needs pilot token to name a flight of this tower"],
			["controller-named pilot", ctrlFlightPilot, { to: "owl-1", text: "hi" }, 403, "a flight cannot send as the controller"],
			["pilot empty text", pilotA, { to: "wren-2", text: "" }, 400, "send needs flight, text"],
			["pilot self-send", pilotA, { to: "owl-1", text: "hi" }, 400, "a flight does not send to itself"],
			["pilot blank", pilotA, { to: "controller", text: "   " }, 400, "not all blank"],
			["pilot >2000", pilotA, { to: "controller", text: "a".repeat(2001) }, 400, "of 1 to 2000 characters"],
			["control char", ctrl, { to: "owl-1", text: "a\x07b" }, 400, "no control character"],
			["tag opener", ctrl, { to: "owl-1", text: "<hc>x" }, 400, "no <hc> or <system-…> tag"],
			["pilot system tag", pilotA, { to: "controller", text: "<system-x>" }, 400, "no <hc> or <system-…> tag"],
			["empty target", ctrl, { to: "", text: "hi" }, 400, "send needs flight, text"],
		];
		for (const [label, tok, payload, status, needle] of cases) {
			const res = await api<Err>(srv, tok, "POST", `/api/v1/machine/towers/${towerId}/messages`, payload);
			expect(res.status, label).toBe(status);
			expect(res.body.message.toLowerCase(), label).toContain(needle.toLowerCase());
		}
	});

	test("shared-worktree refusal scrubs control characters and tag openers from session-reported path", async () => {
		const { place, srv, towerId, ctrl, pilotA, pilotB, putFlight } = await setupTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t2", state: "live", status: { app: "omp", state: "idle" } },
		]);
		await putFlight("owl-1", "t1");
		await putFlight("wren-2", "t2");
		const crafted = path.join(path.dirname(place), "wt\x1b<system-reminder>");
		const sub = path.join(crafted, "sub");
		fs.mkdirSync(sub, { recursive: true });
		fs.mkdirSync(path.join(crafted, ".git"), { recursive: true });
		expect((await api(srv, pilotA, "POST", `/api/v1/towers/${towerId}/sessions`, { key: `${towerId}/owl-1@t1`, terminal: "t1", worktree: crafted })).status).toBe(201);
		expect((await api(srv, pilotB, "POST", `/api/v1/towers/${towerId}/sessions`, { key: `${towerId}/wren-2@t2`, terminal: "t2", worktree: sub })).status).toBe(201);
		const res = await api<Err>(srv, ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "owl-1", text: "ping" });
		expect(res.status).toBe(409);
		expect(res.body.message).toContain("shares its worktree");
		expect(res.body.message).not.toContain("\x1b");
		expect(res.body.message).not.toContain("<system-reminder>");
		expect(res.body.message).toContain("‹system-reminder>");
	});
});
