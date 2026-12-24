import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { startHerdrStandIn, type HerdrStandIn, type StandInTerminal } from "../../testing/herdr-standin.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer, type RunningServer } from "../../testing/server.ts";
import { isolatedEnv, makeGitWorktree } from "./machine-start-flight-fixture.ts";
import { ackNext as ackMessage, cleanupMessageFixture, setupMessageTower } from "./messages-fixture.ts";

type ErrBody = components["schemas"]["ErrorResponse"];

const standIns: HerdrStandIn[] = [];
afterEach(async () => {
	await cleanupTestServers();
	while (standIns.length) await standIns.pop()!.close();
});

async function api<T = unknown>(
	srv: RunningServer,
	token: string,
	method: string,
	p: string,
	body?: unknown,
): Promise<{ status: number; body: T }> {
	const res = await fetch(`${srv.url}${p}`, {
		method,
		headers: {
			authorization: `Bearer ${token}`,
			...(body !== undefined ? { "content-type": "application/json" } : {}),
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const text = await res.text();
	return { status: res.status, body: (text === "" ? undefined : JSON.parse(text)) as T };
}

async function setupContractWorld() {
	const home = mkHome();
	const { repo, wt } = makeGitWorktree(home, "wt-owl");
	const wtJay = path.join(home, "wt-jay");

	const binDir = path.join(home, "bin");
	fs.mkdirSync(binDir, { recursive: true });
	fs.writeFileSync(path.join(binDir, "herdr-app"), "#!/bin/sh\nprintf '{}'\n", { mode: 0o755 });

	let seq = 1;
	const terms = new Map<string, StandInTerminal>([
		["t1", { address: "t1", state: "live", status: { app: "omp", state: "idle" }, labels: { "herdr.tab": "tab-1" }, argv: [], cwd: wt }],
		["t2", { address: "t2", state: "live", labels: { "herdr.tab": "tab-2" }, argv: [], cwd: wtJay }],
	]);
	let standIn!: HerdrStandIn;
	standIn = await startHerdrStandIn(home, Array.from(terms.values()), (req, reply, fail) => {
		const addr = typeof req.params?.terminal === "string" ? req.params.terminal : "";
		if (req.method === "terminal.run") {
			const address = `run${++seq}`;
			const labels = (req.params?.labels ?? {}) as Record<string, string>;
			const term: StandInTerminal = { address, state: "live", labels, argv: [], cwd: wt };
			terms.set(address, term);
			standIn.setNextSnapshot(Array.from(terms.values()));
			standIn.sendStarted(address, null, null, labels);
			reply(term);
		} else if (req.method === "terminal.get") {
			const cur = terms.get(addr);
			if (!cur) return fail("not_found", `${addr} not found`);
			reply(cur);
		} else if (req.method === "terminal.kill") {
			const cur = terms.get(addr);
			if (cur) cur.state = "finished";
			standIn.setNextSnapshot(Array.from(terms.values()));
			reply(cur ?? { address: addr, state: "finished", labels: {}, argv: [], cwd: wt });
		} else if (req.method === "terminal.wait") {
			const ended = terms.get(addr)?.state !== "live";
			reply({ terminal: addr, ended, reason: ended ? "exit" : "timeout", exit_code: ended ? 0 : null, signal: null, status: null, turn: 0 });
		} else if (req.method === "terminal.rm") {
			terms.delete(addr);
			standIn.setNextSnapshot(Array.from(terms.values()));
			standIn.sendRemoved(addr);
			reply({ removed: addr });
		} else {
			reply({});
		}
	});
	standIns.push(standIn);

	const srv = await startServer(home, {
		...isolatedEnv(home),
		AIRPORT_HERDR_SOCKET: standIn.sockPath,
		PATH: `${binDir}:${process.env.PATH ?? ""}`,
	});
	await standIn.waitConnected();

	const towerRes = await api<{ id: string }>(srv, srv.humanToken, "POST", "/api/v1/towers", {
		place_key: repo,
	});
	expect(towerRes.status).toBe(201);
	const towerId = towerRes.body.id;
	const ctrl = (await mintTokenFile(srv, { role: "controller", tower_id: towerId, flight_id: null })).token;

	const flightPayload = (callsign: string, terminal: string, copyPath: string) => ({
		callsign,
		title: `Work ${callsign}`,
		charter: "work",
		repo: { key: repo, label: "repo", main: repo, folder: null },
		effort: "med",
		terminal,
		launched: Date.now(),
		copy: { kind: "full", path: copyPath, branch: `wt/${callsign}`, base: "main" },
	});

	const owlRes = await api<{ id: string; pilot_agent_id: string }>(srv, ctrl, "POST", `/api/v1/towers/${towerId}/flights`, flightPayload("owl-1", "t1", wt));
	expect(owlRes.status).toBe(201);
	const owlId = owlRes.body.id;
	const owlAgentId = owlRes.body.pilot_agent_id;
	standIn.sendLabels("t1", { "herdr.tab": "tab-1", "airport.tower": towerId, "airport.flight": "owl-1" });

	const jayRes = await api<{ id: string }>(srv, ctrl, "POST", `/api/v1/towers/${towerId}/flights`, flightPayload("jay-2", "t2", wtJay));
	expect(jayRes.status).toBe(201);
	const jayId = jayRes.body.id;

	const pilot = (await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: owlId })).token;
	expect(
		(await api(srv, pilot, "POST", `/api/v1/towers/${towerId}/sessions`, {
			key: `${towerId}/owl-1@t1`,
			terminal: "t1",
			worktree: wt,
			omp_session_id: "omp-owl-1",
		})).status,
	).toBe(201);
	expect(
		(await api(srv, pilot, "POST", "/api/v1/plans/flight", {
			flight_id: owlId,
			base: "main",
			objectives: ["Ship"],
			tickets: [],
			steps: [{ id: "research", kind: "research", goal: "Explore", criteria: ["ok"] }],
		})).status,
	).toBe(201);

	const tkRes = await api<{ id: number }>(srv, ctrl, "POST", "/api/v1/tickets", {
		place_key: repo,
		title: "Assign target",
		body: "details",
	});
	expect(tkRes.status).toBe(201);
	const ticketId = tkRes.body.id;
	expect((await api(srv, ctrl, "POST", `/api/v1/tickets/${ticketId}/updates`, { state: "ready", text: "go" })).status).toBe(201);

	return { srv, standIn, terms, towerId, ctrl, pilot, owlId, owlAgentId, jayId, ticketId, owlPayload: flightPayload("owl-1", "t1", wt) };
}

async function ackNext(srv: RunningServer, pilotTok: string, agentId: string): Promise<void> {
	const deadline = Date.now() + 3000;
	while (Date.now() < deadline) {
		const list = (await api<{ deliveries: Array<{ id: number }> }>(srv, pilotTok, "GET", `/api/v1/deliveries?recipient_agent_id=${agentId}&state=pending`)).body.deliveries ?? [];
		if (list[0]) {
			await api(srv, pilotTok, "POST", `/api/v1/deliveries/${list[0].id}/claim`);
			await api(srv, pilotTok, "POST", `/api/v1/deliveries/${list[0].id}/ack`, { mode: "idle_started" });
			return;
		}
		await Bun.sleep(15); // polling live airport-server binary delivery queue
	}
}

describe("flight_id (fl_...) everywhere HTTP contract", () => {
	test("rejects callsigns and unknown query params with 400 and accepts valid FlightId across all routes", async () => {
		const w = await setupContractWorld();
		const { srv, standIn, terms, towerId, ctrl, pilot, owlId, owlAgentId, jayId, ticketId, owlPayload } = w;
		const human = srv.humanToken;

		const rejectedCases: Array<[string, string, string, string, unknown?]> = [
			["PUT /flights/{callsign}", ctrl, "PUT", `/api/v1/towers/${towerId}/flights/owl-1`, owlPayload],
			["DELETE /flights/{callsign}", ctrl, "DELETE", `/api/v1/towers/${towerId}/flights/owl-1`],
			["POST /machine/.../flights/{callsign}/start", ctrl, "POST", `/api/v1/machine/towers/${towerId}/flights/owl-1/start`],
			["POST /machine/.../flights/{callsign}/close", ctrl, "POST", `/api/v1/machine/towers/${towerId}/flights/owl-1/close`],
			["POST /machine/.../flights/{callsign}/park", human, "POST", `/api/v1/machine/towers/${towerId}/flights/owl-1/park`],
			["POST /machine/.../flights/{callsign}/assign", ctrl, "POST", `/api/v1/machine/towers/${towerId}/flights/owl-1/assign`, { ticket: ticketId }],
			["POST /machine/.../messages to callsign", ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, { to: "owl-1", text: "hi" }],
			["GET /machine/.../sessions?flight_id=callsign", ctrl, "GET", `/api/v1/machine/towers/${towerId}/sessions?flight_id=owl-1`],
			["GET /machine/.../sessions?flight=callsign", ctrl, "GET", `/api/v1/machine/towers/${towerId}/sessions?flight=owl-1`],
			["GET /machine/.../sessions?extra=1", ctrl, "GET", `/api/v1/machine/towers/${towerId}/sessions?extra=1`],
			["GET /plans/by-flight/{callsign}", human, "GET", "/api/v1/plans/by-flight/owl-1"],
			["GET /plans/by-flight/{callsign}?tower_id=", human, "GET", `/api/v1/plans/by-flight/owl-1?tower_id=${towerId}`],
			["GET /checkpoints?flight_id=callsign", ctrl, "GET", `/api/v1/towers/${towerId}/checkpoints?flight_id=owl-1`],
			["GET /checkpoints?flight=callsign", ctrl, "GET", `/api/v1/towers/${towerId}/checkpoints?flight=owl-1`],
			["GET /checkpoints?extra=1", ctrl, "GET", `/api/v1/towers/${towerId}/checkpoints?extra=1`],
			["GET /tickets?assigned_flight_id=callsign", ctrl, "GET", "/api/v1/tickets?assigned_flight_id=owl-1"],
			["GET /tickets?assigned_to=callsign", ctrl, "GET", "/api/v1/tickets?assigned_to=owl-1"],
			["GET /tickets?holder=callsign", ctrl, "GET", "/api/v1/tickets?holder=owl-1"],
			["GET /tickets?holder=session_key", ctrl, "GET", `/api/v1/tickets?holder=${encodeURIComponent(`${towerId}/owl-1@t1`)}`],
			["GET /tickets/places?filed_by=callsign", ctrl, "GET", "/api/v1/tickets/places?filed_by=owl-1"],
			["GET /tickets/places?filed_by=session_key", ctrl, "GET", `/api/v1/tickets/places?filed_by=${encodeURIComponent(`${towerId}/owl-1@t1`)}`],
			["GET /tickets?extra=1", ctrl, "GET", "/api/v1/tickets?extra=1"],
			["GET /agents?flight_id=callsign", ctrl, "GET", `/api/v1/towers/${towerId}/agents?flight_id=owl-1`],
			["POST /agents with callsign flight_id", ctrl, "POST", `/api/v1/towers/${towerId}/agents`, { kind: "pilot", flight_id: "owl-1", terminal: "t1" }],
		];

		for (const [label, tok, method, route, body] of rejectedCases) {
			const res = await api<ErrBody>(srv, tok, method, route, body);
			expect([label, res.status, res.body.error]).toEqual([label, 400, "bad_request"]);
			const param = new URL(route, srv.url).searchParams;
			const unknown = ["flight", "assigned_to", "extra"].find(key => param.has(key));
			if (unknown) {
				expect(res.body.message, label).toMatch(new RegExp(`unknown (?:query parameter '|field \`)${unknown}(?:'|\`)`));
			} else if (param.has("holder")) {
				expect(res.body.message, label).toContain("must be a flight id (fl_<16 hex>), agent id (ag_<16 hex>), or 'human'");
			} else if (param.has("filed_by")) {
				expect(res.body.message, label).toContain("must be an agent id (ag_<16 hex>), flight id (fl_<16 hex>), 'human', or 'program'");
			} else {
				expect(res.body.message, label).toBe("'owl-1' is not a flight id (fl_ and 16 hex digits): use the id shown in the status");
			}
		}

		const acceptedCases: Array<[string, string, string, string, number, unknown?, boolean?, (() => void)?]> = [
			["PUT /flights/{flight_id}", ctrl, "PUT", `/api/v1/towers/${towerId}/flights/${owlId}`, 200, owlPayload],
			["POST /machine/.../flights/{flight_id}/park", human, "POST", `/api/v1/machine/towers/${towerId}/flights/${owlId}/park`, 200],
			["POST /machine/.../flights/{flight_id}/assign", ctrl, "POST", `/api/v1/machine/towers/${towerId}/flights/${owlId}/assign`, 200, { ticket: ticketId }, true],
			["POST /machine/.../messages to flight_id", ctrl, "POST", `/api/v1/machine/towers/${towerId}/messages`, 200, { to: owlId, text: "hi" }, true],
			["GET /machine/.../sessions?flight_id=flight_id", ctrl, "GET", `/api/v1/machine/towers/${towerId}/sessions?flight_id=${owlId}`, 200],
			["GET /plans/by-flight/{flight_id}", human, "GET", `/api/v1/plans/by-flight/${owlId}`, 200],
			["GET /checkpoints?flight_id=flight_id", ctrl, "GET", `/api/v1/towers/${towerId}/checkpoints?flight_id=${owlId}`, 200],
			["GET /tickets?assigned_flight_id=flight_id", ctrl, "GET", `/api/v1/tickets?assigned_flight_id=${owlId}`, 200],
			["GET /tickets?holder=flight_id", ctrl, "GET", `/api/v1/tickets?holder=${owlId}`, 200],
			["GET /tickets?holder=agent_id", ctrl, "GET", `/api/v1/tickets?holder=${owlAgentId}`, 200],
			["GET /tickets/places?filed_by=flight_id", ctrl, "GET", `/api/v1/tickets/places?filed_by=${owlId}`, 200],
			["GET /tickets/places?filed_by=agent_id", ctrl, "GET", `/api/v1/tickets/places?filed_by=${owlAgentId}`, 200],
			["GET /agents?flight_id=flight_id", ctrl, "GET", `/api/v1/towers/${towerId}/agents?flight_id=${owlId}`, 200],
			["POST /agents with flight_id", ctrl, "POST", `/api/v1/towers/${towerId}/agents`, 201, { kind: "checker", flight_id: owlId, terminal: "chk-1" }],
			["POST /machine/.../flights/{flight_id}/start", ctrl, "POST", `/api/v1/machine/towers/${towerId}/flights/${owlId}/start`, 200, undefined, false, () => {
				terms.get("t1")!.state = "finished";
				standIn.setNextSnapshot(Array.from(terms.values()));
				standIn.sendFinished("t1", "exited", 0);
			}],
			["POST /machine/.../flights/{flight_id}/close", ctrl, "POST", `/api/v1/machine/towers/${towerId}/flights/${owlId}/close`, 200],
			["DELETE /flights/{flight_id}", ctrl, "DELETE", `/api/v1/towers/${towerId}/flights/${jayId}`, 204],
		];

		for (const [label, tok, method, route, expectedStatus, body, needsAck, before] of acceptedCases) {
			before?.();
			const ackP = needsAck ? ackNext(srv, pilot, owlAgentId) : Promise.resolve();
			const res = await api(srv, tok, method, route, body);
			await ackP;
			expect([label, res.status]).toEqual([label, expectedStatus]);
		}
	});

	test("a pilot must send to its peer's flight ID, and delivery identifies the sending flight", async () => {
		try {
			const { srv, towerId, pilotA, pilotB, putFlight } = await setupMessageTower([
				{ address: "t1", state: "live", status: { app: "omp", state: "idle" } },
				{ address: "t2", state: "live", status: { app: "omp", state: "idle" } },
			]);
			const owl = await putFlight("owl-1", "t1");
			const wren = await putFlight("wren-2", "t2");
			const route = `/api/v1/machine/towers/${towerId}/messages`;
			const rejected = await api<ErrBody>(srv, pilotA, "POST", route, { to: "wren-2", text: "hi" });
			expect(rejected).toEqual({ status: 400, body: {
				error: "bad_request",
				message: "'wren-2' is not a flight id (fl_ and 16 hex digits): use the id shown in the status",
			} });

			const [sent, delivery] = await Promise.all([
				api<components["schemas"]["SendMessageResponse"]>(srv, pilotA, "POST", route, { to: wren.id, text: "hi" }),
				ackMessage(srv, pilotB, wren.pilot_agent_id, "idle_started"),
			]);
			expect(sent.status).toBe(200);
			expect(delivery).toMatchObject({ id: sent.body.delivery_id, sender_flight_id: owl.id, payload: "hi" });
		} finally {
			await cleanupMessageFixture();
		}
	});
});
