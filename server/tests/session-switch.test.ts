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
type TicketView = components["schemas"]["TicketView"];
type CompactionCheckpointListResponse = components["schemas"]["CompactionCheckpointListResponse"];
type UpsertFlightRequest = components["schemas"]["UpsertFlightRequest"];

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

const sampleUpsert = (callsign: string, terminal: string, repoPath = "/repo/switch-test"): UpsertFlightRequest => ({
	callsign,
	title: `Flight ${callsign}`,
	charter: `Charter for ${callsign}`,
	repo: { key: repoPath, label: "switch-test", main: repoPath },
	effort: "med",
	copy: { kind: "full", path: `/wt/${callsign}`, branch: `feat/${callsign}`, base: "main" },
	terminal,
	launched: 1000,
});

async function startServer() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-sess-switch-"));
	temps.push(home);
	const urlFile = path.join(home, "server.url");
	const proc = Bun.spawn([BIN, "serve"], { env: testServerEnv(home), stdout: "pipe", stderr: "pipe" });
	procs.push(proc);
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			const tokFile = path.join(home, "human-token");
			if (url && fs.existsSync(tokFile)) {
				const token = fs.readFileSync(tokFile, "utf8").trim();
				if (token) return { url, token };
			}
		}
		// Real child-process startup polling against the spawned Rust binary.
		await Bun.sleep(25);
	}
	throw new Error("server did not start in time");
}

describe("session conversation switch and set-once identity fields", () => {
	test("conversation switch opens a new row, preserves earlier omp_session_id, keeps claimed ticket and token working, separates checkpoints by session row, and switch-back opens a third row without reviving the first", async () => {
		const { url, token } = await startServer();
		const jh = (tok: string) => ({ ...bearer(tok), "content-type": "application/json" });

		const tower = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: jh(token),
				body: JSON.stringify({ place_key: "/repo/switch-test" }),
			})
		).json()) as Tower;
		const f1Res = await fetch(`${url}/api/v1/towers/${tower.id}/flights`, {
			method: "POST",
			headers: jh(token),
			body: JSON.stringify(sampleUpsert("falcon-11", "t1")),
		});
		expect(f1Res.status).toBe(201);
		const f1 = (await f1Res.json()) as FlightRecord;

		const tokFile = (
			(await (
				await fetch(`${url}/api/v1/tokens`, {
					method: "POST",
					headers: jh(token),
					body: JSON.stringify({ role: "pilot", tower_id: tower.id, flight_id: f1.id }),
				})
			).json()) as { token_file: string }
		).token_file;
		const pilotTok = fs.readFileSync(tokFile, "utf8").trim();

		// 1. Register initial conversation (omp-1) with worktree and transcript_path.
		const s1Res = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
			method: "POST",
			headers: jh(pilotTok),
			body: JSON.stringify({
				key: `${tower.id}/falcon-11@t1`,
				terminal: "t1",
				run_id: "run-proc-1",
				omp_session_id: "omp-1",
				worktree: "/wt/falcon-11",
				transcript_path: "/sessions/omp-1.jsonl",
			}),
		});
		expect(s1Res.status).toBe(201);
		const s1 = (await s1Res.json()) as SessionView;
		expect(s1).toMatchObject({
			agent_id: f1.pilot_agent_id,
			run_id: "run-proc-1",
			terminal: "t1",
			worktree: "/wt/falcon-11",
			omp_session_id: "omp-1",
			transcript_path: "/sessions/omp-1.jsonl",
			presence: "live",
			ended_reason: null,
		});

		// Claim a ticket and record a compaction checkpoint under s1.
		const ticket = (await (
			await fetch(`${url}/api/v1/tickets`, {
				method: "POST",
				headers: jh(token),
				body: JSON.stringify({ place_key: "/repo/switch-test", title: "Work item", body: "Details" }),
			})
		).json()) as { id: number };
		expect(
			(
				await fetch(`${url}/api/v1/tickets/${ticket.id}/updates`, {
					method: "POST",
					headers: jh(token),
					body: JSON.stringify({ state: "ready", text: "Ready" }),
				})
			).status,
		).toBe(201);
		const claimRes = await fetch(`${url}/api/v1/tickets/${ticket.id}/updates`, {
			method: "POST",
			headers: jh(pilotTok),
			body: JSON.stringify({ state: "claimed", text: "Claiming" }),
		});
		expect(claimRes.status).toBe(201);

		const cp1Res = await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints`, {
			method: "POST",
			headers: jh(pilotTok),
			body: JSON.stringify({
				session_key: `${tower.id}/falcon-11@t1`,
				flight_id: f1.id,
				omp_session_id: "omp-1",
				compaction_entry_id: "c-entry-1",
				reason: "threshold",
				tokens_before: 1000,
				summary: "First conversation summary",
			}),
		});
		expect(cp1Res.status).toBe(201);

		// 2. Switch conversation (/new -> omp-2) on the same process run_id.
		const s2Res = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
			method: "POST",
			headers: jh(pilotTok),
			body: JSON.stringify({
				key: `${tower.id}/falcon-11@t1`,
				terminal: "t1",
				run_id: "run-proc-1",
				omp_session_id: "omp-2",
				transcript_path: "/sessions/omp-2.jsonl",
			}),
		});
		expect(s2Res.status).toBe(201);
		const s2 = (await s2Res.json()) as SessionView;
		expect(s2.id).not.toBe(s1.id);
		expect(s2).toMatchObject({
			agent_id: f1.pilot_agent_id,
			run_id: "run-proc-1",
			terminal: "t1",
			worktree: "/wt/falcon-11",
			omp_session_id: "omp-2",
			transcript_path: "/sessions/omp-2.jsonl",
			presence: "live",
			ended_reason: null,
		});

		// Verify two rows: s1 ended ('switched') with omp-1 intact, s2 live with omp-2; agent_state current -> s2, present = true.
		const rowsAfterSwitch = (
			(await (
				await fetch(`${url}/api/v1/towers/${tower.id}/sessions?agent_id=${f1.pilot_agent_id}`, { headers: bearer(token) })
			).json()) as SessionViewListResponse
		).sessions;
		expect(rowsAfterSwitch).toHaveLength(2);
		expect(rowsAfterSwitch[0]).toMatchObject({
			id: s1.id,
			omp_session_id: "omp-1",
			transcript_path: "/sessions/omp-1.jsonl",
			presence: "ended",
			ended_reason: "switched",
		});
		expect(rowsAfterSwitch[1]).toMatchObject({
			id: s2.id,
			omp_session_id: "omp-2",
			presence: "live",
			ended_reason: null,
		});

		const agAfterSwitch = (
			(await (
				await fetch(`${url}/api/v1/towers/${tower.id}/agents?flight_id=${f1.id}`, { headers: bearer(token) })
			).json()) as AgentListResponse
		).agents[0]!;
		expect(agAfterSwitch).toMatchObject({ present: true, current_session_id: s2.id });

		// Claimed ticket stays claimed and no condition is raised.
		const ticketAfter = (await (
			await fetch(`${url}/api/v1/tickets/${ticket.id}`, { headers: bearer(pilotTok) })
		).json()) as TicketView;
		expect(ticketAfter.ticket.state).toBe("claimed");
		expect(ticketAfter.ticket.holding_flight_id).toBe(f1.id);
		const ctrlState = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/controller`, { headers: bearer(token) })
		).json()) as ControllerState;
		expect(ctrlState.conditions).toEqual([]);

		// New checkpoint attaches to s2; earlier checkpoint remains under s1.
		const cp2Res = await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints`, {
			method: "POST",
			headers: jh(pilotTok),
			body: JSON.stringify({
				session_key: `${tower.id}/falcon-11@t1`,
				flight_id: f1.id,
				omp_session_id: "omp-2",
				compaction_entry_id: "c-entry-2",
				reason: "threshold",
				tokens_before: 2000,
				summary: "Second conversation summary",
			}),
		});
		expect(cp2Res.status).toBe(201);

		const cpForS1 = (
			(await (
				await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints?session_id=${s1.id}`, { headers: bearer(token) })
			).json()) as CompactionCheckpointListResponse
		).checkpoints;
		const cpForS2 = (
			(await (
				await fetch(`${url}/api/v1/towers/${tower.id}/checkpoints?session_id=${s2.id}`, { headers: bearer(token) })
			).json()) as CompactionCheckpointListResponse
		).checkpoints;
		expect(cpForS1.map(c => c.compaction_entry_id)).toEqual(["c-entry-1"]);
		expect(cpForS2.map(c => c.compaction_entry_id)).toEqual(["c-entry-2"]);

		// 3. Switch BACK to earlier conversation omp-1 -> opens a THIRD row (never revives s1).
		const s3Res = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
			method: "POST",
			headers: jh(pilotTok),
			body: JSON.stringify({
				key: `${tower.id}/falcon-11@t1`,
				terminal: "t1",
				run_id: "run-proc-1",
				omp_session_id: "omp-1",
				transcript_path: "/sessions/omp-1.jsonl",
			}),
		});
		expect(s3Res.status).toBe(201);
		const s3 = (await s3Res.json()) as SessionView;
		expect(s3.id).not.toBe(s1.id);
		expect(s3.id).not.toBe(s2.id);
		expect(s3).toMatchObject({ omp_session_id: "omp-1", presence: "live", ended_reason: null, run_id: "run-proc-1" });

		const rowsAfterSwitchBack = (
			(await (
				await fetch(`${url}/api/v1/towers/${tower.id}/sessions?agent_id=${f1.pilot_agent_id}`, { headers: bearer(token) })
			).json()) as SessionViewListResponse
		).sessions;
		expect(rowsAfterSwitchBack.map(r => [r.id, r.omp_session_id, r.presence, r.ended_reason])).toEqual([
			[s1.id, "omp-1", "ended", "switched"],
			[s2.id, "omp-2", "ended", "switched"],
			[s3.id, "omp-1", "live", null],
		]);
	});

	test("same-value re-register and PATCH are idempotent no-ops; overwriting set omp_session_id, worktree, or transcript_path returns 409", async () => {
		const { url, token } = await startServer();
		const jh = { ...bearer(token), "content-type": "application/json" };

		const tower = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: jh,
				body: JSON.stringify({ place_key: "/repo/set-once" }),
			})
		).json()) as Tower;
		const f1Res = await fetch(`${url}/api/v1/towers/${tower.id}/flights`, {
			method: "POST",
			headers: jh,
			body: JSON.stringify(sampleUpsert("falcon-11", "t1")),
		});
		expect(f1Res.status).toBe(201);
		const f1 = (await f1Res.json()) as FlightRecord;

		const s1 = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
				method: "POST",
				headers: jh,
				body: JSON.stringify({
					agent_id: f1.pilot_agent_id,
					terminal: "t1",
					run_id: "r1",
					omp_session_id: "omp-1",
				}),
			})
		).json()) as SessionView;

		// Fill-when-NULL via PATCH succeeds (deferred main -> worktree case).
		const fillWt = await fetch(`${url}/api/v1/towers/${tower.id}/sessions/${s1.id}`, {
			method: "PATCH",
			headers: jh,
			body: JSON.stringify({ terminal: "t1", worktree: "/wt/a", transcript_path: "/t/1.jsonl" }),
		});
		expect(fillWt.status).toBe(200);

		// Same values on re-register (POST) and PATCH are idempotent no-ops.
		const samePost = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
			method: "POST",
			headers: jh,
			body: JSON.stringify({
				agent_id: f1.pilot_agent_id,
				terminal: "t1",
				run_id: "r1",
				omp_session_id: "omp-1",
				worktree: "/wt/a",
				transcript_path: "/t/1.jsonl",
			}),
		});
		expect(samePost.status).toBe(201);
		expect(((await samePost.json()) as SessionView).id).toBe(s1.id);

		const samePatch = await fetch(`${url}/api/v1/towers/${tower.id}/sessions/${s1.id}`, {
			method: "PATCH",
			headers: jh,
			body: JSON.stringify({ terminal: "t1", omp_session_id: "omp-1", worktree: "/wt/a", transcript_path: "/t/1.jsonl" }),
		});
		expect(samePatch.status).toBe(200);

		// Overwriting any already-set field via PATCH returns 409 Conflict.
		for (const body of [
			{ terminal: "t1", omp_session_id: "omp-other" },
			{ terminal: "t1", worktree: "/wt/other" },
			{ terminal: "t1", transcript_path: "/t/other.jsonl" },
		]) {
			const res = await fetch(`${url}/api/v1/towers/${tower.id}/sessions/${s1.id}`, {
				method: "PATCH",
				headers: jh,
				body: JSON.stringify(body),
			});
			expect(res.status).toBe(409);
		}

		// Overwriting transcript_path on same conversation + worktree via POST returns 409 Conflict.
		const tpConflict = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
			method: "POST",
			headers: jh,
			body: JSON.stringify({ agent_id: f1.pilot_agent_id, terminal: "t1", run_id: "r1", omp_session_id: "omp-1", transcript_path: "/t/other.jsonl" }),
		});
		expect(tpConflict.status).toBe(409);

		// Switching to a different working copy in the same conversation via POST opens a new row
		// (old row ended 'switched' with /wt/a intact, new row live with /wt/b and same omp-1).
		const wtSwitchRes = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
			method: "POST",
			headers: jh,
			body: JSON.stringify({ agent_id: f1.pilot_agent_id, terminal: "t1", run_id: "r1", omp_session_id: "omp-1", worktree: "/wt/b" }),
		});
		expect(wtSwitchRes.status).toBe(201);
		const s2 = (await wtSwitchRes.json()) as SessionView;
		expect(s2.id).not.toBe(s1.id);
		expect(s2).toMatchObject({ run_id: "r1", omp_session_id: "omp-1", worktree: "/wt/b", presence: "live", ended_reason: null });
		const rowsAfterWt = (
			(await (
				await fetch(`${url}/api/v1/towers/${tower.id}/sessions?agent_id=${f1.pilot_agent_id}`, { headers: bearer(token) })
			).json()) as SessionViewListResponse
		).sessions;
		expect(rowsAfterWt.map(r => [r.id, r.worktree, r.omp_session_id, r.presence, r.ended_reason])).toEqual([
			[s1.id, "/wt/a", "omp-1", "ended", "switched"],
			[s2.id, "/wt/b", "omp-1", "live", null],
		]);
	});
});
