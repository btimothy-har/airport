import { expect } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

export type Err = components["schemas"]["ErrorResponse"];
export type SendRes = components["schemas"]["SendMessageResponse"];
export type Deliveries = components["schemas"]["DeliveryListResponse"];
export type Inbox = components["schemas"]["ControllerInboxResponse"];

export interface InboxUnreadCounts {
	total: number;
	updates: number;
	messages: number;
	conditions: number;
}

export interface ConditionEntry {
	callsign: string;
	terminal: string;
	condition: string;
	hold_number?: number;
}

export type DirectMessage = components["schemas"]["DirectMessage"];

export interface ControllerInboxResponse {
	counts: InboxUnreadCounts;
	updates: Array<{ id: number; ticket_id: number; kind?: string }>;
	messages: DirectMessage[];
	conditions: ConditionEntry[];
	cursor: number;
	message_cursor: number;
}

export interface FakeTerm {
	address: string;
	state: "live" | "finished";
	status?: { app?: string; state: "working" | "idle" } | null;
}

type AuthInput = string | Record<string, string>;

function authHeaders(token: AuthInput): Record<string, string> {
	return typeof token === "string"
		? { authorization: `Bearer ${token}`, "content-type": "application/json" }
		: { ...token, "content-type": "application/json" };
}

export async function putTestFlight(
	baseUrl: string,
	token: AuthInput,
	towerId: string,
	id: string,
	opts: { title?: string; terminal?: string } = {},
): Promise<string> {
	const res = await fetch(`${baseUrl}/api/v1/towers/${towerId}/flights`, {
		method: "POST",
		headers: authHeaders(token),
		body: JSON.stringify({
			callsign: id,
			title: opts.title ?? id,
			charter: "c",
			repo: { key: "/work/p1/.git", label: "p1", main: "/work/p1", folder: null },
			effort: "med",
			terminal: opts.terminal ?? "p1",
			launched: Date.now(),
			copy: { kind: "full", path: `/work/wt/${id}`, branch: "feat/x", base: "refs/remotes/origin/main" },
		}),
	});
	expect(res.status).toBe(201);
	const body = (await res.json()) as { id: string };
	return body.id;
}

export async function sendDirectMessage(
	baseUrl: string,
	token: AuthInput,
	towerId: string,
	to: string,
	text: string,
): Promise<void> {
	const res = await fetch(`${baseUrl}/api/v1/machine/towers/${towerId}/messages`, {
		method: "POST",
		headers: authHeaders(token),
		body: JSON.stringify({ to, text }),
	});
	expect(res.status).toBe(200);
}

const servers: net.Server[] = [];
const sockets: net.Socket[] = [];
const aborters: AbortController[] = [];

export async function cleanupMessageFixture(): Promise<void> {
	while (aborters.length) aborters.pop()!.abort();
	await cleanupTestServers();
	while (sockets.length) sockets.pop()!.destroy();
	while (servers.length) {
		const { promise, resolve } = Promise.withResolvers<void>();
		servers.pop()!.close(() => resolve());
		await promise;
	}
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

export async function api<T>(
	srv: RunningServer,
	token: string | null,
	method: string,
	p: string,
	body?: unknown,
): Promise<{ status: number; body: T }> {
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

export async function setupMessageTower(herdr?: FakeTerm[]) {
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
	const mint = (role: "controller" | "pilot", tower_id: string, flight_id: string | null, _terminal_key?: string) =>
		mintTokenFile(srv, { role, tower_id, flight_id }).then(r => r.token);
	const ctrl = await mint("controller", towerId, null);
	const ctrlAgentId = (await api<components["schemas"]["AgentListResponse"]>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/agents?kind=controller`)).body.agents[0]!.id;
	const putFlight = async (id: string, terminal: string, launched = Date.now()) => {
		const list = await api<{ flights: Array<components["schemas"]["FlightView"]> }>(srv, ctrl, "GET", `/api/v1/towers/${towerId}/flights`);
		const existing = list.body.flights.find(f => f.callsign === id && f.status === "open");
		const payload = {
			callsign: id,
			title: id,
			charter: "work",
			repo: { key: place, label: "repo", main: place, folder: null },
			effort: "med",
			terminal,
			launched,
			copy: { kind: "full", path: path.join(place, `wt-${id}`), branch: `wt/${id}`, base: "origin/main" },
		};
		if (existing) {
			const r = await api<components["schemas"]["FlightView"]>(srv, ctrl, "PUT", `/api/v1/towers/${towerId}/flights/${existing.id}`, payload);
			expect(r.status).toBe(200);
			setLabels?.(terminal, { "airport.tower": towerId, "airport.flight": r.body.id });
			return r.body;
		}
		const r = await api<components["schemas"]["FlightView"]>(srv, ctrl, "POST", `/api/v1/towers/${towerId}/flights`, payload);
		expect(r.status).toBe(201);
		setLabels?.(terminal, { "airport.tower": towerId, "airport.flight": r.body.id });
		return r.body;
	};
	const [flA, flB] = await Promise.all([putFlight("owl-1", "t1"), putFlight("wren-2", "t2")]);
	const [pilotA, pilotB] = await Promise.all([
		mint("pilot", towerId, flA.id),
		mint("pilot", towerId, flB.id),
	]);
	return { home, srv, towerId, ctrlAgentId, place, ctrl, pilotA, pilotB, mint, putFlight };
}

async function waitNextPending(srv: RunningServer, token: string, recipientAgentId: string, errMsg: string) {
	const deadline = Date.now() + 4000;
	while (Date.now() < deadline) {
		const rows = (await api<Deliveries>(srv, token, "GET", `/api/v1/deliveries?recipient_agent_id=${recipientAgentId}&state=pending`)).body.deliveries ?? [];
		if (rows.length > 0) return rows[0]!;
		await Bun.sleep(20); // polling real server binary delivery queue
	}
	throw new Error(errMsg);
}

export async function ackNext(
	srv: RunningServer,
	token: string,
	recipientAgentId: string,
	mode: "idle_started" | "queued_aside" | "failed",
): Promise<components["schemas"]["Delivery"]> {
	const row = await waitNextPending(srv, token, recipientAgentId, "no pending delivery appeared");
	const claimed = await api<components["schemas"]["Delivery"]>(srv, token, "POST", `/api/v1/deliveries/${row.id}/claim`);
	await api(srv, token, "POST", `/api/v1/deliveries/${row.id}/ack`, { mode });
	return claimed.body;
}

export async function withdrawNext(srv: RunningServer, token: string, recipientAgentId: string): Promise<number> {
	const row = await waitNextPending(srv, token, recipientAgentId, "no pending delivery appeared to withdraw");
	expect((await api(srv, token, "POST", `/api/v1/deliveries/${row.id}/withdraw`)).status).toBe(200);
	return row.id;
}

export async function openMessageSse(srv: RunningServer, token: string, query: string) {
	const ac = new AbortController();
	aborters.push(ac);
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
