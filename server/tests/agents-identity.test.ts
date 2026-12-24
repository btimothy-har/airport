import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { testServerEnv } from "../../testing/server.ts";

type Tower = components["schemas"]["Tower"];
type FlightRecord = components["schemas"]["FlightRecord"];
type AgentRecord = components["schemas"]["AgentRecord"];
type AgentListResponse = components["schemas"]["AgentListResponse"];
type UpsertFlightRequest = components["schemas"]["UpsertFlightRequest"];
type ControllerState = components["schemas"]["ControllerState"];
type ControllerInboxResponse = components["schemas"]["ControllerInboxResponse"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const AGENT_ID_RE = /^ag_[0-9a-f]{16}$/;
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

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

async function startServer() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-ag-id-"));
	temps.push(home);
	const urlFile = path.join(home, "server.url");
	const proc = Bun.spawn([BIN, "serve"], { env: testServerEnv(home), stdout: "pipe", stderr: "pipe" });
	procs.push(proc);
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				try {
					if ((await fetch(`${url}/api/v1/health`)).ok) {
						const token = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, token };
					}
				} catch {
					// Wait for socket readiness.
				}
			}
		}
		// Real subprocess startup poll: external binary writes server.url asynchronously.
		await Bun.sleep(25);
	}
	throw new Error("server did not start in time");
}

function sampleUpsert(callsign: string, terminal: string): UpsertFlightRequest {
	return {
		callsign,
		title: `Work for ${callsign}`,
		charter: `Charter for ${callsign}`,
		repo: { key: "/repo/ag", label: "ag", main: "/repo/ag" },
		effort: "med",
		terminal,
		launched: 1000,
		copy: { kind: "full", path: `/wt/${callsign}`, branch: `wt/${callsign}`, base: "main" },
	};
}

describe("agents identity, uniqueness, and nullable terminal", () => {
	test("auto-creates unique controller and pilot agents, allows multiple screenless checkers, and refuses invalid/duplicate requests", async () => {
		const { url, token } = await startServer();

		const tower = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/repo/ag" }),
			})
		).json()) as Tower;

		// Tower auto-creates exactly one controller agent with flight_id = null.
		const listCtrl = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/agents`, { headers: bearer(token) })
		).json()) as AgentListResponse;
		expect(listCtrl.agents).toHaveLength(1);
		const ctrl = listCtrl.agents[0]!;
		expect(ctrl.id).toMatch(AGENT_ID_RE);
		expect(ctrl.kind).toBe("controller");
		expect(ctrl.flight_id).toBeNull();
		expect(ctrl.present).toBe(false);
		expect(ctrl.current_session_id).toBeNull();

		// Duplicate controller agent returns 409 Conflict.
		const dupCtrl = await fetch(`${url}/api/v1/towers/${tower.id}/agents`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ kind: "controller" }),
		});
		expect(dupCtrl.status).toBe(409);

		// Creating an open flight auto-creates one pilot agent with distinct ag_ ID != callsign/terminal/fl_.
		const flRes = await fetch(`${url}/api/v1/towers/${tower.id}/flights`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(sampleUpsert("owl-10", "term-10")),
		});
		expect(flRes.status).toBe(201);
		const fl = (await flRes.json()) as FlightRecord;
		expect(fl.pilot_agent_id).toMatch(AGENT_ID_RE);
		expect(fl.pilot_agent_id).not.toBe(fl.id);
		expect(fl.pilot_agent_id).not.toBe(fl.callsign);
		expect(fl.pilot_agent_id).not.toBe(fl.terminal);

		const listFl = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/agents?flight_id=${fl.id}`, { headers: bearer(token) })
		).json()) as AgentListResponse;
		expect(listFl.agents).toHaveLength(1);
		expect(listFl.agents[0]!.id).toBe(fl.pilot_agent_id);
		expect(listFl.agents[0]!.kind).toBe("pilot");
		expect(listFl.agents[0]!.terminal).toBe("term-10");

		// Duplicate pilot for the same flight returns 409 Conflict.
		const dupPilot = await fetch(`${url}/api/v1/towers/${tower.id}/agents`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ kind: "pilot", flight_id: fl.id, terminal: "term-10" }),
		});
		expect(dupPilot.status).toBe(409);

		// Multiple screenless checker agents with nullable terminal/tab succeed with distinct AgentIds.
		const chk1 = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/agents`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ kind: "checker", flight_id: fl.id, terminal: null, tab: null }),
			})
		).json()) as AgentRecord;
		const chk2 = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/agents`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ kind: "checker", flight_id: fl.id, terminal: null, tab: null }),
			})
		).json()) as AgentRecord;
		expect(chk1.id).toMatch(AGENT_ID_RE);
		expect(chk2.id).toMatch(AGENT_ID_RE);
		expect(chk1.id).not.toBe(chk2.id);
		expect(chk1.terminal).toBeNull();
		expect(chk1.tab).toBeNull();
		expect(chk1.present).toBe(false);
		expect(chk1.current_session_id).toBeNull();

		// Invalid kind/flight_id combinations and unknown fields return 400 Bad Request.
		for (const badBody of [
			{ kind: "controller", flight_id: fl.id },
			{ kind: "pilot" },
			{ kind: "pilot", flight_id: fl.id },
			{ kind: "pilot", flight_id: fl.id, terminal: "   " },
			{ kind: "checker" },
			{ kind: "checker", flight_id: fl.id, extra: 1 },
		]) {
			const res = await fetch(`${url}/api/v1/towers/${tower.id}/agents`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(badBody),
			});
			expect(res.status).toBe(400);
		}

		// Unknown flight_id returns 404 Not Found.
		const missingFl = await fetch(`${url}/api/v1/towers/${tower.id}/agents`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ kind: "checker", flight_id: "fl_0000000000000000" }),
		});
		expect(missingFl.status).toBe(404);
	});

	test("updating a flight terminal clears its controller condition acks", async () => {
		const { url, token } = await startServer();
		const tower = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/repo/ag-ack" }),
			})
		).json()) as Tower;

		const createRes = await fetch(`${url}/api/v1/towers/${tower.id}/flights`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(sampleUpsert("owl-10", "term-10")),
		});
		expect(createRes.status).toBe(201);
		const flight = (await createRes.json()) as FlightRecord;

		const ackRes = await fetch(`${url}/api/v1/towers/${tower.id}/inbox/read`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({
				conditions: [{ flight_id: flight.id, flight_terminal: "owl-10@term-10", condition: "unregistered" }],
			}),
		});
		expect(ackRes.status).toBe(200);

		const ctrlBefore = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/controller`, { headers: bearer(token) })
		).json()) as ControllerState;
		expect(ctrlBefore.conditions).toEqual([{ flight_id: flight.id, flight_terminal: "owl-10@term-10", condition: "unregistered" }]);

		const moveRes = await fetch(`${url}/api/v1/towers/${tower.id}/flights/${flight.id}`, {
			method: "PUT",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(sampleUpsert("owl-10", "term-11")),
		});
		expect(moveRes.status).toBe(200);

		const ctrlAfter = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/controller`, { headers: bearer(token) })
		).json()) as ControllerState;
		expect(ctrlAfter.conditions).toHaveLength(0);

		const inboxAfter = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/inbox`, { headers: bearer(token) })
		).json()) as ControllerInboxResponse;
		expect(inboxAfter.conditions).toContainEqual({ flight_id: flight.id, flight_terminal: "owl-10@term-11", condition: "unregistered" });
	});

	test("inbox condition ack requires flight_id and sticks after the flight terminal changes", async () => {
		const { url, token } = await startServer();
		const tower = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/repo/ag-moved-term" }),
			})
		).json()) as Tower;

		const createRes = await fetch(`${url}/api/v1/towers/${tower.id}/flights`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(sampleUpsert("wren-10", "term-wren-1")),
		});
		expect(createRes.status).toBe(201);
		const flight = (await createRes.json()) as FlightRecord;

		const missingId = await fetch(`${url}/api/v1/towers/${tower.id}/inbox/read`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({
				conditions: [{ flight_terminal: "wren-10@term-wren-1", condition: "unregistered" }],
			}),
		});
		expect(missingId.status).toBe(400);

		const moveRes = await fetch(`${url}/api/v1/towers/${tower.id}/flights/${flight.id}`, {
			method: "PUT",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(sampleUpsert("wren-10", "term-wren-2")),
		});
		expect(moveRes.status).toBe(200);

		const ackRes = await fetch(`${url}/api/v1/towers/${tower.id}/inbox/read`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({
				conditions: [{ flight_id: flight.id, flight_terminal: "wren-10@term-wren-1", condition: "unregistered" }],
			}),
		});
		expect(ackRes.status).toBe(200);
		expect(await ackRes.json()).toMatchObject({ conditions: 0 });

		const inboxAfter = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/inbox`, { headers: bearer(token) })
		).json()) as ControllerInboxResponse;
		expect(inboxAfter.counts.conditions).toBe(0);
		expect(inboxAfter.conditions).toEqual([]);
	});
});
