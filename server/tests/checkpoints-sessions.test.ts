import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { testServerEnv } from "../../testing/server.ts";

type Tower = components["schemas"]["Tower"];
type FlightRecord = components["schemas"]["FlightRecord"];
type SessionView = components["schemas"]["SessionView"];
type CompactionCheckpoint = components["schemas"]["CompactionCheckpoint"];
type CompactionCheckpointListResponse = components["schemas"]["CompactionCheckpointListResponse"];
type UpsertFlightRequest = components["schemas"]["UpsertFlightRequest"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];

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
			// Best-effort cleanup.
		}
	}
	while (temps.length) {
		fs.rmSync(temps.pop()!, { recursive: true, force: true });
	}
});

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

async function startServer() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-cp-sess-"));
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
		repo: { key: "/repo/cp", label: "cp", main: "/repo/cp" },
		effort: "med",
		terminal,
		launched: 1000,
		copy: { kind: "full", path: `/wt/${callsign}`, branch: `wt/${callsign}`, base: "main" },
	};
}

describe("checkpoints linked to sessions(id)", () => {
	test("rejects sessionless pilot (404) and human create (403), links checkpoints to session_id across replacements, and rejects unknown fields (400)", async () => {
		const { url, token } = await startServer();
		const tower = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/repo/cp" }),
			})
		).json()) as Tower;

		const flRes = await fetch(`${url}/api/v1/towers/${tower.id}/flights`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(sampleUpsert("wren-33", "t3")),
		});
		expect(flRes.status).toBe(201);
		const fl = (await flRes.json()) as FlightRecord;

		const pilotTok = (await (
			await fetch(`${url}/api/v1/tokens`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ role: "pilot", tower_id: tower.id, flight_id: fl.id }),
			})
		).json()) as MintTokenResponse;
		const pilotSecret = fs.readFileSync(pilotTok.token_file, "utf8").trim();

		const baseCp = {
			compaction_entry_id: "cmp-1",
			reason: "threshold",
			tokens_before: 12000,
			tokens_after: 3000,
			summary: "Compacted summary",
		};

		// Pilot with no session row returns 404 Not Found.
		expect(
			(
				await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints`, {
					method: "POST",
					headers: { ...bearer(pilotSecret), "content-type": "application/json" },
					body: JSON.stringify(baseCp),
				})
			).status,
		).toBe(404);

		// Human POST /checkpoints returns 403 Forbidden; unknown field as pilot returns 400 Bad Request.
		expect(
			(
				await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints`, {
					method: "POST",
					headers: { ...bearer(token), "content-type": "application/json" },
					body: JSON.stringify(baseCp),
				})
			).status,
		).toBe(403);
		expect(
			(
				await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints`, {
					method: "POST",
					headers: { ...bearer(pilotSecret), "content-type": "application/json" },
					body: JSON.stringify({ ...baseCp, extra_field: 1 }),
				})
			).status,
		).toBe(400);

		// Register session s1 with omp_session_id "omp-9", record checkpoint linked to s1.
		const s1 = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ agent_id: fl.pilot_agent_id, terminal: "t3", run_id: "r1", omp_session_id: "omp-9" }),
			})
		).json()) as SessionView;

		const cp1Res = await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints`, {
			method: "POST",
			headers: { ...bearer(pilotSecret), "content-type": "application/json" },
			body: JSON.stringify({ ...baseCp, session_id: s1.id, omp_session_id: "omp-9" }),
		});
		expect(cp1Res.status).toBe(201);
		const cp1 = (await cp1Res.json()) as CompactionCheckpoint;
		expect(cp1.session_id).toBe(s1.id);
		expect(cp1.agent_id).toBe(fl.pilot_agent_id);
		expect(cp1.omp_session_id).toBe("omp-9");
		expect(cp1.flight_id).toBe(fl.id);
		expect(cp1.callsign).toBe("wren-33");

		// Attempting to overwrite s1's omp_session_id via PATCH is refused (409); switching to omp-10
		// via POST opens a new session row, keeping cp1 on s1 (omp-9) while cp2 attaches to the new row (omp-10).
		const patchRes = await fetch(`${url}/api/v1/towers/${tower.id}/sessions/${s1.id}`, {
			method: "PATCH",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ omp_session_id: "omp-10" }),
		});
		expect(patchRes.status).toBe(409);

		const switchRes = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ agent_id: fl.pilot_agent_id, terminal: s1.terminal, run_id: s1.run_id, omp_session_id: "omp-10" }),
		});
		expect(switchRes.status).toBe(201);
		const s1b = (await switchRes.json()) as SessionView;
		expect(s1b.id).not.toBe(s1.id);

		const cp2Res = await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints`, {
			method: "POST",
			headers: { ...bearer(pilotSecret), "content-type": "application/json" },
			body: JSON.stringify({ ...baseCp, compaction_entry_id: "cmp-2", session_id: s1b.id }),
		});
		expect(cp2Res.status).toBe(201);
		const cp2 = (await cp2Res.json()) as CompactionCheckpoint;
		expect(cp2.session_id).toBe(s1b.id);
		expect(cp2.omp_session_id).toBe("omp-10");
		const fetchedCp1 = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints/${cp1.seq}`, { headers: bearer(token) })
		).json()) as CompactionCheckpoint;
		expect(fetchedCp1.omp_session_id).toBe("omp-9");
		const fetchedCp2 = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints/${cp2.seq}`, { headers: bearer(token) })
		).json()) as CompactionCheckpoint;
		expect(fetchedCp2.omp_session_id).toBe("omp-10");

		// Replace s1 with s2; checkpoints remain queryable by session_id=s1.id with preserved omp_session_ids.
		const s2 = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ agent_id: fl.pilot_agent_id, terminal: "t3", run_id: "r2", omp_session_id: "omp-11" }),
			})
		).json()) as SessionView;
		expect(s2.id).not.toBe(s1.id);

		for (const [sid, expOmp] of [
			[s1.id, "omp-9"],
			[s1b.id, "omp-10"],
		] as const) {
			const listed = (await (
				await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints?session_id=${sid}`, { headers: bearer(token) })
			).json()) as CompactionCheckpointListResponse;
			expect(listed.checkpoints.map(c => c.omp_session_id)).toEqual([expOmp]);
		}
		const listS1 = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints?session_id=${s1.id}`, { headers: bearer(token) })
		).json()) as CompactionCheckpointListResponse;
		expect(listS1.checkpoints[0]!.session_id).toBe(s1.id);
		expect(listS1.checkpoints[0]!.agent_id).toBe(fl.pilot_agent_id);
		expect(listS1.checkpoints[0]!.flight_id).toBe(fl.id);
		expect(listS1.checkpoints[0]!.callsign).toBe("wren-33");

		const cpEnded = await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints`, {
			method: "POST",
			headers: { ...bearer(pilotSecret), "content-type": "application/json" },
			body: JSON.stringify({ ...baseCp, compaction_entry_id: "cmp-3", session_id: s1.id }),
		});
		expect(cpEnded.status).toBe(201);
	});
});
