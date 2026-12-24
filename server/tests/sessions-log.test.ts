import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { testServerEnv } from "../../testing/server.ts";

type Tower = components["schemas"]["Tower"];
type FlightRecord = components["schemas"]["FlightRecord"];
type SessionView = components["schemas"]["SessionView"];
type SessionViewListResponse = components["schemas"]["SessionViewListResponse"];
type AgentListResponse = components["schemas"]["AgentListResponse"];
type ControllerState = components["schemas"]["ControllerState"];
type UpsertFlightRequest = components["schemas"]["UpsertFlightRequest"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const RUN_ID_RE = /^run_[0-9a-f]{16}$/;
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
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-sess-log-"));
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
		repo: { key: "/repo/sess", label: "sess", main: "/repo/sess" },
		effort: "med",
		terminal,
		launched: 1000,
		copy: { kind: "full", path: `/wt/${callsign}`, branch: `wt/${callsign}`, base: "main" },
	};
}

describe("append-only sessions log, omp uniqueness, and condition ack resets", () => {
	test("replaces sessions append-only, preserves same-run re-registers, refuses ended runs and DELETE /sessions, and enforces live omp_session_id uniqueness", async () => {
		const { url, token } = await startServer();
		const tower = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/repo/sess" }),
			})
		).json()) as Tower;

		const f1Res = await fetch(`${url}/api/v1/towers/${tower.id}/flights`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(sampleUpsert("falcon-11", "t1")),
		});
		expect(f1Res.status).toBe(201);
		const f1 = (await f1Res.json()) as FlightRecord;
		const f2Res = await fetch(`${url}/api/v1/towers/${tower.id}/flights`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(sampleUpsert("heron-22", "t2")),
		});
		expect(f2Res.status).toBe(201);
		const f2 = (await f2Res.json()) as FlightRecord;

		// Register run r1 with omp_session_id "omp-1".
		// Acknowledge active "unregistered" condition for both f1 and f2 (launched=1000 is past the 15s grace window);
		// reject removed "unplaced"/"shared" and unknown fields with 400.
		for (const badBody of [
			{ conditions: [{ flight_id: f1.id, flight_terminal: "falcon-11@t1", condition: "unplaced" }] },
			{ conditions: [{ flight_id: f1.id, flight_terminal: "falcon-11@t1", condition: "shared" }] },
			{ unknown_field: true },
		]) {
			const res = await fetch(`${url}/api/v1/towers/${tower.id}/inbox/read`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(badBody),
			});
			expect(res.status).toBe(400);
		}
		const ackRes = await fetch(`${url}/api/v1/towers/${tower.id}/inbox/read`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({
				conditions: [
					{ flight_id: f1.id, flight_terminal: "falcon-11@t1", condition: "unregistered" },
					{ flight_id: f2.id, flight_terminal: "heron-22@t2", condition: "unregistered" },
				],
			}),
		});
		expect(ackRes.status).toBe(200);
		const stateBeforeStart = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/controller`, { headers: bearer(token) })
		).json()) as ControllerState;
		expect(stateBeforeStart.conditions).toHaveLength(2);

		// Register run r1 with omp_session_id "omp-1": clears f1's ack while preserving f2's ack.
		const s1Res = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ agent_id: f1.pilot_agent_id, terminal: "t1", run_id: "r1", omp_session_id: "omp-1" }),
		});
		expect(s1Res.status).toBe(201);
		const s1 = (await s1Res.json()) as SessionView;
		expect(s1.id).toMatch(RUN_ID_RE);
		expect(s1.agent_id).toBe(f1.pilot_agent_id);
		expect(s1.ended_at).toBeNull();
		const ag1Live = ((await (await fetch(`${url}/api/v1/towers/${tower.id}/agents?flight_id=${f1.id}`, { headers: bearer(token) })).json()) as { agents: Array<{ present: boolean; current_session_id: string | null }> }).agents[0]!;
		expect(ag1Live).toMatchObject({ present: true, current_session_id: s1.id });
		const stateAfterStart = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/controller`, { headers: bearer(token) })
		).json()) as ControllerState;
		expect(stateAfterStart.conditions.map(c => `${c.flight_terminal}:${c.condition}`)).toEqual(["heron-22@t2:unregistered"]);

		// Another agent cannot claim live omp_session_id "omp-1" (409).
		const ompConflict = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ agent_id: f2.pilot_agent_id, terminal: "t2", run_id: "r2a", omp_session_id: "omp-1" }),
		});
		expect(ompConflict.status).toBe(409);
		// PATCH omp_session_id collision against another live session also returns 409 (B7).
		const jh = { ...bearer(token), "content-type": "application/json" };
		const s2f2 = (await (await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, { method: "POST", headers: jh, body: JSON.stringify({ agent_id: f2.pilot_agent_id, terminal: "t2", run_id: "r2b", omp_session_id: "omp-2" }) })).json()) as SessionView;
		expect((await fetch(`${url}/api/v1/towers/${tower.id}/sessions/${s2f2.id}`, { method: "PATCH", headers: jh, body: JSON.stringify({ omp_session_id: "omp-1" }) })).status).toBe(409);

		// Put falcon-11 into a real `held` condition, ack it, then same-run re-register (run_id: "r1") keeps the ack (B5).
		const f1TokFile = ((await (await fetch(`${url}/api/v1/tokens`, { method: "POST", headers: jh, body: JSON.stringify({ role: "pilot", tower_id: tower.id, flight_id: f1.id }) })).json()) as { token_file: string }).token_file;
		const f1Jh = { ...bearer(fs.readFileSync(f1TokFile, "utf8").trim()), "content-type": "application/json" };
		const planRes = await fetch(`${url}/api/v1/plans/flight`, { method: "POST", headers: f1Jh, body: JSON.stringify({ flight_id: f1.id, base: "main", objectives: ["o"], tickets: [], steps: [{ id: "r", kind: "research", goal: "g", criteria: ["ok"] }, { id: "b", kind: "build", goal: "g", criteria: ["ok"] }] }) });
		expect(planRes.status).toBe(201);
		const pid = ((await planRes.json()) as { id: number }).id;
		expect((await fetch(`${url}/api/v1/plans/${pid}/steps/r/start`, { method: "POST", headers: f1Jh, body: JSON.stringify({}) })).status).toBe(200);
		expect((await fetch(`${url}/api/v1/plans/${pid}/act`, { method: "POST", headers: f1Jh, body: JSON.stringify({ by: "pilot", act: { op: "drop", id: "r", reason: "skip" } }) })).status).toBe(200);
		expect((await fetch(`${url}/api/v1/towers/${tower.id}/inbox/read`, { method: "POST", headers: jh, body: JSON.stringify({ conditions: [{ flight_id: f1.id, flight_terminal: "falcon-11@t1", condition: "held", hold_number: 1 }] }) })).status).toBe(200);
		const sameRun = (await (await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, { method: "POST", headers: jh, body: JSON.stringify({ agent_id: f1.pilot_agent_id, terminal: "t1", run_id: "r1", worktree: "/wt/falcon-11" }) })).json()) as SessionView;
		expect(sameRun.id).toBe(s1.id);
		const stateAfterSameRun = (await (await fetch(`${url}/api/v1/towers/${tower.id}/controller`, { headers: bearer(token) })).json()) as ControllerState;
		expect(stateAfterSameRun.conditions.some(c => c.flight_terminal === "falcon-11@t1" && c.condition === "held")).toBe(true);
		// New run_id "r2" marks s1 ended_reason="replaced" and inserts new run s2.
		const s2 = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ agent_id: f1.pilot_agent_id, terminal: "t1", run_id: "r2" }),
			})
		).json()) as SessionView;
		expect(s2.id).toMatch(RUN_ID_RE);
		expect(s2.id).not.toBe(s1.id);
		const ag1Replaced = ((await (await fetch(`${url}/api/v1/towers/${tower.id}/agents?flight_id=${f1.id}`, { headers: bearer(token) })).json()) as { agents: Array<{ present: boolean; current_session_id: string | null }> }).agents[0]!;
		expect(ag1Replaced).toMatchObject({ present: true, current_session_id: s2.id });
		const history = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/sessions?agent_id=${f1.pilot_agent_id}`, { headers: bearer(token) })
		).json()) as SessionViewListResponse;
		expect(history.sessions).toHaveLength(2);
		expect(history.sessions[0]!.id).toBe(s1.id);
		expect(history.sessions[0]!.ended_reason).toBe("replaced");
		expect(history.sessions[1]!.id).toBe(s2.id);
		expect(history.sessions[1]!.ended_at).toBeNull();
		// Once s1 ended, omp-1 can be reused by f2; re-registering ended r1 or patching s1 returns 409; DELETE /sessions returns 405.
		expect(
			(
				await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
					method: "POST",
					headers: { ...bearer(token), "content-type": "application/json" },
					body: JSON.stringify({ agent_id: f2.pilot_agent_id, terminal: "t2", run_id: "r2a", omp_session_id: "omp-1" }),
				})
			).status,
		).toBe(201);
		expect(
			(
				await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
					method: "POST",
					headers: { ...bearer(token), "content-type": "application/json" },
					body: JSON.stringify({ agent_id: f1.pilot_agent_id, terminal: "t1", run_id: "r1" }),
				})
			).status,
		).toBe(409);
		expect(
			(
				await fetch(`${url}/api/v1/towers/${tower.id}/sessions/${s1.id}`, {
					method: "PATCH",
					headers: { ...bearer(token), "content-type": "application/json" },
					body: JSON.stringify({ worktree: "/wt/other" }),
				})
			).status,
		).toBe(409);
		expect((await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, { method: "DELETE", headers: bearer(token) })).status).toBe(405);

		// Closing f1 ends s2 with ended_reason="closed" without deleting it and clears agent present/current_session_id.
		expect((await fetch(`${url}/api/v1/towers/${tower.id}/flights/${f1.id}`, { method: "DELETE", headers: bearer(token) })).status).toBe(204);
		const afterClose = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/sessions?agent_id=${f1.pilot_agent_id}`, { headers: bearer(token) })
		).json()) as SessionViewListResponse;
		expect(afterClose.sessions[1]!.ended_reason).toBe("closed");
		const agAfterClose = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/agents?flight_id=${f1.id}`, { headers: bearer(token) })
		).json()) as AgentListResponse;
		expect(agAfterClose.agents[0]!.present).toBe(false);
		expect(agAfterClose.agents[0]!.current_session_id).toBeNull();
	});

	test("enforces pilot auth on agent_id/run_id, controller:{tower} key, launch immutability, and 400 on contradictory register fields", async () => {
		const { url, token } = await startServer();
		const jsonHdrs = (tok: string) => ({ ...bearer(tok), "content-type": "application/json" });
		const tower = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: jsonHdrs(token),
				body: JSON.stringify({ place_key: "/repo/auth", controller: { terminal: "ctrl-launch", tab: "tab-1", launched: 1000, since: 1000 } }),
			})
		).json()) as Tower;
		const f1Res = await fetch(`${url}/api/v1/towers/${tower.id}/flights`, { method: "POST", headers: jsonHdrs(token), body: JSON.stringify(sampleUpsert("falcon-11", "t1")) });
		expect(f1Res.status).toBe(201);
		const f1 = (await f1Res.json()) as FlightRecord;
		const f2Res = await fetch(`${url}/api/v1/towers/${tower.id}/flights`, { method: "POST", headers: jsonHdrs(token), body: JSON.stringify(sampleUpsert("heron-22", "t2")) });
		expect(f2Res.status).toBe(201);
		const f2 = (await f2Res.json()) as FlightRecord;

		// Point #2: single controller session key spelling `controller:{tower}` (reject `{tower}/controller`).
		expect((await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, { method: "POST", headers: jsonHdrs(token), body: JSON.stringify({ key: `${tower.id}/controller`, terminal: "ctrl-other" }) })).status).toBe(404);
		const ctrlRes = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, { method: "POST", headers: jsonHdrs(token), body: JSON.stringify({ key: `controller:${tower.id}`, terminal: "ctrl-other" }) });
		expect(ctrlRes.status).toBe(201);
		const ctrlSess = (await ctrlRes.json()) as SessionView;
		expect(ctrlSess.key).toBe(`controller:${tower.id}`);
		const ctrlListed = (await (await fetch(`${url}/api/v1/towers/${tower.id}/sessions?prefix=${encodeURIComponent(`controller:${tower.id}`)}`, { headers: bearer(token) })).json()) as SessionViewListResponse;
		expect(ctrlListed.sessions.map(s => s.key)).toEqual([`controller:${tower.id}`]);

		// Point #6 & #7: registering `T/a@zz` uses `zz` on the session without altering launch terminal or controller launched/since.
		const zzRes = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, { method: "POST", headers: jsonHdrs(token), body: JSON.stringify({ key: `${tower.id}/falcon-11@zz` }) });
		expect(zzRes.status).toBe(201);
		const zzSess = (await zzRes.json()) as SessionView;
		expect(zzSess.terminal).toBe("zz");
		expect(zzSess.key).toBe(`${tower.id}/falcon-11@zz`);
		expect((await fetch(`${url}/api/v1/towers/${tower.id}/sessions/${zzSess.id}`, { method: "PATCH", headers: jsonHdrs(token), body: JSON.stringify({ terminal: "yy" }) })).status).toBe(404);
		const flightsAfter = (await (await fetch(`${url}/api/v1/towers/${tower.id}/flights`, { headers: bearer(token) })).json()) as { flights: FlightRecord[] };
		expect(flightsAfter.flights.find(f => f.id === f1.id)?.terminal).toBe("t1");
		const towerAfter = (await (await fetch(`${url}/api/v1/towers/${tower.id}`, { headers: bearer(token) })).json()) as Tower;
		expect(towerAfter.controller).toMatchObject({ terminal: "ctrl-launch", launched: 1000, since: 1000 });

		// Point #7: mismatched agent_id+key or mismatched key terminal vs req.terminal returns 400.
		expect((await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, { method: "POST", headers: jsonHdrs(token), body: JSON.stringify({ agent_id: f1.pilot_agent_id, key: `${tower.id}/heron-22@t2`, terminal: "t2" }) })).status).toBe(400);
		expect((await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, { method: "POST", headers: jsonHdrs(token), body: JSON.stringify({ key: `${tower.id}/falcon-11@t1`, terminal: "t2" }) })).status).toBe(400);

		// Point #1: pilot A gets 403 on POST with pilot B's agent_id and 403 on PATCH with controller's SessionId.
		const minted = (await (await fetch(`${url}/api/v1/tokens`, { method: "POST", headers: jsonHdrs(token), body: JSON.stringify({ role: "pilot", tower_id: tower.id, flight_id: f1.id }) })).json()) as { token_file: string };
		const pilotATok = fs.readFileSync(minted.token_file, "utf8").trim();
		expect((await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, { method: "POST", headers: jsonHdrs(pilotATok), body: JSON.stringify({ agent_id: f2.pilot_agent_id, terminal: "t1" }) })).status).toBe(403);
		expect((await fetch(`${url}/api/v1/towers/${tower.id}/sessions/${ctrlSess.id}`, { method: "PATCH", headers: jsonHdrs(pilotATok), body: JSON.stringify({ worktree: "/wt/hijack" }) })).status).toBe(403);
	});
});
