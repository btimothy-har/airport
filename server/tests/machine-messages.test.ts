import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";

type Err = components["schemas"]["ErrorResponse"];
type SendRes = components["schemas"]["SendMessageResponse"];
type Deliveries = components["schemas"]["DeliveryListResponse"];
type Topics = components["schemas"]["MessageBoardTopicListResponse"];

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

async function startFakeHerdr(sockPath: string, terms: FakeTerm[]): Promise<void> {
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
				const result =
					req.method === "hello"
						? { generation: 1, core: { id: "c1", name: "standin" } }
						: req.method === "events.subscribe"
							? { seq: 1, terminals: terms.map(t => ({ ...t, labels: {}, argv: [], cwd: "/w" })) }
							: null;
				if (result) socket.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
			}
		});
	});
	const ready = Promise.withResolvers<void>();
	standIn.listen(sockPath, () => ready.resolve());
	await ready.promise;
	servers.push(standIn);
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
	if (herdr) {
		const sockPath = path.join(home, "herdr.sock");
		await startFakeHerdr(sockPath, herdr);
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
	expect((await api(srv, srv.humanToken, "POST", "/api/v1/towers", { id: "tw_1", place_key: place, place_path: place })).status).toBe(201);
	const mint = (role: "controller" | "pilot", tower_id: string, flight_id: string | null, terminal_key: string) =>
		mintTokenFile(srv, { role, tower_id, flight_id, terminal_key }).then(r => r.token);
	const [ctrl, pilotA, pilotB] = await Promise.all([
		mint("controller", "tw_1", null, "controller:tw_1"),
		mint("pilot", "tw_1", "owl-1", "t1"),
		mint("pilot", "tw_1", "wren-2", "t2"),
	]);
	const putFlight = async (id: string, terminal: string, launched = Date.now()) => {
		const r = await api(srv, ctrl, "PUT", `/api/v1/towers/tw_1/flights/${id}`, {
			id, title: id, charter: "work", repo: { key: place, label: "repo", main: place, folder: null },
			effort: "med", terminal, launched, copy: { kind: "full", path: path.join(place, `wt-${id}`), branch: `wt/${id}`, base: "origin/main", custom: null },
		});
		expect(r.status).toBe(200);
	};
	return { srv, ctrl, pilotA, pilotB, mint, putFlight };
}

async function ackNext(srv: RunningServer, token: string, term: string, mode: "idle_started" | "queued_aside" | "failed"): Promise<number> {
	const deadline = Date.now() + 4000;
	while (Date.now() < deadline) {
		const rows = (await api<Deliveries>(srv, token, "GET", `/api/v1/deliveries?terminal_key=${term}&state=pending`)).body.deliveries ?? [];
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

describe("POST /api/v1/machine/towers/{tower_id}/messages", () => {
	test("pilot to controller posts a message board topic while Herdr is disconnected; flight target returns 503", async () => {
		const { srv, ctrl, pilotA, putFlight } = await setupTower();
		await putFlight("owl-1", "t1");

		const toCtrl = await api<SendRes>(srv, pilotA, "POST", "/api/v1/machine/towers/tw_1/messages", { to: "controller", text: "  need ruling  " });
		expect(toCtrl.status).toBe(200);
		expect(toCtrl.body).toEqual({ text: "sent to the controller: it reads it with its updates" });
		expect((await api<Topics>(srv, srv.humanToken, "GET", "/api/v1/towers/tw_1/message-board/topics")).body.topics[0]?.title).toBe("flight owl-1");

		const disc = await api<Err>(srv, ctrl, "POST", "/api/v1/machine/towers/tw_1/messages", { to: "owl-1", text: "ping" });
		expect(disc.status).toBe(503);
		expect(disc.body.error).toBe("herdr_unavailable");
	});

	test("controller and pilot live flight sends deliver and map delivery outcomes", async () => {
		const { srv, ctrl, pilotA, pilotB, putFlight } = await setupTower([
			{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
			{ address: "t2", state: "live", status: { app: "omp", state: "working" } },
		]);
		await putFlight("owl-1", "t1");
		await putFlight("wren-2", "t2");

		const p1 = ackNext(srv, pilotA, "t1", "idle_started");
		const r1 = await api<SendRes>(srv, ctrl, "POST", "/api/v1/machine/towers/tw_1/messages", { to: "owl-1", text: `  ${"x".repeat(2005)}  ` });
		expect(r1).toEqual({ status: 200, body: { delivery_id: await p1, outcome: "idle_started", text: "sent to owl-1" } });

		const p2 = ackNext(srv, pilotB, "t2", "queued_aside");
		const r2 = await api<SendRes>(srv, pilotA, "POST", "/api/v1/machine/towers/tw_1/messages", { to: "wren-2", text: "  hi  " });
		expect(r2).toEqual({ status: 200, body: { delivery_id: await p2, outcome: "queued_aside", text: "sent to wren-2" } });

		const p3 = ackNext(srv, pilotB, "t2", "failed");
		const r3 = await api<Err>(srv, pilotA, "POST", "/api/v1/machine/towers/tw_1/messages", { to: "wren-2", text: "fail" });
		await p3;
		expect(r3.status).toBe(409);
		expect(r3.body.message).toBe("flight wren-2's session could not take the message: not delivered; send it to the controller instead");
	});

	test("authorization and validation refusals table", async () => {
		const { srv, ctrl, pilotA, mint, putFlight } = await setupTower();
		await putFlight("owl-1", "t1");
		const [otherCtrl, otherPilot, flightless] = await Promise.all([
			mint("controller", "tw_2", null, "controller:tw_2"),
			mint("pilot", "tw_2", "owl-1", "t9"),
			mint("pilot", "tw_1", null, "t8"),
		]);
		const cases: Array<[string, string | null, Record<string, unknown>, number, string]> = [
			["unauth", null, { to: "owl-1", text: "hi" }, 401, "authentication required"],
			["human refused", srv.humanToken, { to: "owl-1", text: "hi" }, 403, "a tower session token is required to send messages"],
			["other controller", otherCtrl, { to: "owl-1", text: "hi" }, 403, "tower"],
			["other tower pilot", otherPilot, { to: "owl-1", text: "hi" }, 403, "tower"],
			["flightless pilot", flightless, { to: "owl-1", text: "hi" }, 403, "pilot token missing flight_id"],
			["pilot empty text", pilotA, { to: "wren-2", text: "" }, 400, "send needs flight, text"],
			["pilot self-send", pilotA, { to: "owl-1", text: "hi" }, 400, "a flight does not send to itself"],
			["pilot blank", pilotA, { to: "controller", text: "   " }, 400, "not all blank"],
			["pilot >2000", pilotA, { to: "controller", text: "a".repeat(2001) }, 400, "of 1 to 2000 characters"],
			["control char", ctrl, { to: "owl-1", text: "a\x07b" }, 400, "no control character"],
			["tag opener", ctrl, { to: "owl-1", text: "<hc>x" }, 400, "no <hc> or <system-…> tag"],
			["empty target", ctrl, { to: "", text: "hi" }, 400, "send needs flight, text"],
		];
		for (const [label, tok, payload, status, needle] of cases) {
			const res = await api<Err>(srv, tok, "POST", "/api/v1/machine/towers/tw_1/messages", payload);
			expect(res.status, label).toBe(status);
			expect(res.body.message.toLowerCase(), label).toContain(needle.toLowerCase());
		}
	});
});
