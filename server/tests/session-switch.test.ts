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

		// Verify two rows: s1 ended ('switched') with omp-1 intact, s2 live with omp-2; derived agent presence is live with current_session_id -> s2.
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

	async function setupFlight(placeKey: string) {
		const { url, token } = await startServer();
		const jh = { ...bearer(token), "content-type": "application/json" };
		const tower = (await (
			await fetch(`${url}/api/v1/towers`, { method: "POST", headers: jh, body: JSON.stringify({ place_key: placeKey }) })
		).json()) as Tower;
		const f1Res = await fetch(`${url}/api/v1/towers/${tower.id}/flights`, {
			method: "POST",
			headers: jh,
			body: JSON.stringify(sampleUpsert("falcon-11", "t1")),
		});
		expect(f1Res.status).toBe(201);
		const f1 = (await f1Res.json()) as FlightRecord;
		const postSession = async (body: Record<string, unknown>) => {
			const res = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
				method: "POST",
				headers: jh,
				body: JSON.stringify({ agent_id: f1.pilot_agent_id, terminal: "t1", ...body }),
			});
			expect(res.status).toBe(201);
			return (await res.json()) as SessionView;
		};
		return { url, token, jh, tower, f1, postSession };
	}

	test("same-conversation re-register leaves null and set worktree, omp_session_id, and transcript_path untouched", async () => {
		const { url, token, tower, f1, postSession } = await setupFlight("/repo/insert-only");

		const sNull = await postSession({ run_id: "r-null" });
		expect(sNull).toMatchObject({ id: sNull.id, worktree: null, omp_session_id: null, transcript_path: null });
		const lateExplicit = await postSession({
			run_id: "r-null",
			worktree: "/wt/late",
			omp_session_id: "omp-late",
			transcript_path: "/t/late.jsonl",
		});
		expect(lateExplicit).toMatchObject({ id: sNull.id, worktree: null, omp_session_id: null, transcript_path: null, presence: "live" });
		const lateOmittedRun = await postSession({
			worktree: "/wt/late-2",
			omp_session_id: "omp-late-2",
			transcript_path: "/t/late-2.jsonl",
		});
		expect(lateOmittedRun).toMatchObject({ id: sNull.id, worktree: null, omp_session_id: null, transcript_path: null, presence: "live" });

		const sSet = await postSession({
			run_id: "r-set",
			omp_session_id: "omp-1",
			worktree: "/wt/a",
			transcript_path: "/t/1.jsonl",
		});
		expect(sSet.id).not.toBe(sNull.id);
		expect((await postSession({ run_id: "r-set", omp_session_id: "omp-1", worktree: "/wt/a", transcript_path: "/t/1.jsonl" })).id).toBe(sSet.id);
		const diffPost = await postSession({
			run_id: "r-set",
			omp_session_id: "omp-1",
			worktree: "/wt/other",
			transcript_path: "/t/other.jsonl",
		});
		expect(diffPost).toMatchObject({ id: sSet.id, worktree: "/wt/a", omp_session_id: "omp-1", transcript_path: "/t/1.jsonl", presence: "live", ended_reason: null });

		const listed = ((await (await fetch(`${url}/api/v1/towers/${tower.id}/sessions?agent_id=${f1.pilot_agent_id}`, { headers: bearer(token) })).json()) as SessionViewListResponse).sessions;
		expect(listed).toHaveLength(2);
		expect(listed[0]).toMatchObject({ id: sNull.id, worktree: null, omp_session_id: null, transcript_path: null, ended_reason: "replaced" });
		expect(listed[1]).toMatchObject({ id: sSet.id, worktree: "/wt/a", omp_session_id: "omp-1", transcript_path: "/t/1.jsonl", presence: "live" });
	});

	test("PATCH /sessions/{id} and {encoded_key} return 404 and leave the row untouched", async () => {
		const { url, token, jh, tower, f1, postSession } = await setupFlight("/repo/patch-removed");
		const s1 = await postSession({
			run_id: "r1",
			worktree: "/wt/original",
			omp_session_id: "omp-original",
			transcript_path: "/t/original.jsonl",
		});

		for (const ref of [s1.id, encodeURIComponent(s1.key)]) {
			const res = await fetch(`${url}/api/v1/towers/${tower.id}/sessions/${ref}`, {
				method: "PATCH",
				headers: jh,
				body: JSON.stringify({ terminal: "t1", worktree: "/wt/changed", omp_session_id: "omp-changed", transcript_path: "/t/changed.jsonl" }),
			});
			expect(res.status, `PATCH ref=${ref}`).toBe(404);
		}

		const listed = ((await (await fetch(`${url}/api/v1/towers/${tower.id}/sessions?agent_id=${f1.pilot_agent_id}`, { headers: bearer(token) })).json()) as SessionViewListResponse).sessions;
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({ id: s1.id, worktree: "/wt/original", omp_session_id: "omp-original", transcript_path: "/t/original.jsonl", presence: "live" });
	});
});
