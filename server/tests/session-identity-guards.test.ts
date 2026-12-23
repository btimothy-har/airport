import { afterEach, describe, expect, test } from "bun:test";
import type { components } from "../../client/schema.d.ts";
import { cleanupTestServers, mintTokenFile, mkHome, startServer } from "../../testing/server.ts";

type CompactionCheckpoint = components["schemas"]["CompactionCheckpoint"];
type CompactionCheckpointListResponse = components["schemas"]["CompactionCheckpointListResponse"];
type SessionView = components["schemas"]["SessionView"];

afterEach(cleanupTestServers);

function bearer(token: string): Record<string, string> {
	return { authorization: `Bearer ${token}` };
}

async function setupTower(url: string, human: string): Promise<string> {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: { ...bearer(human), "content-type": "application/json" },
		body: JSON.stringify({ place_key: "/work/repo", folder: "/work/repo", label: "repo" }),
	});
	expect(res.status).toBe(201);
	return ((await res.json()) as { id: string }).id;
}

async function upsertFlight(
	url: string,
	human: string,
	towerId: string,
	callsign: string,
	terminal: string,
	worktree: string,
): Promise<{ id: string; pilot_agent_id: string }> {
	const res = await fetch(`${url}/api/v1/towers/${towerId}/flights/${callsign}`, {
		method: "PUT",
		headers: { ...bearer(human), "content-type": "application/json" },
		body: JSON.stringify({
			callsign,
			title: `Flight ${callsign}`,
			charter: "c",
			repo: { key: "/work/repo", label: "repo", main: "/work/repo" },
			terminal,
			launched: 1_000,
			copy: { kind: "full", path: worktree, branch: `wt/${callsign}`, base: "main" },
		}),
	});
	expect(res.status).toBe(200);
	return (await res.json()) as { id: string; pilot_agent_id: string };
}

describe("session, checkpoint, and plan identity guards", () => {
	test("new flight reusing a closed flight callsign cannot read or post into the closed flight's checkpoints, and callsigns in flight_id fields return 400", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const towerId = await setupTower(srv.url, srv.humanToken);

		// First flight `owl-1`: register session and record checkpoint C1.
		const f1 = await upsertFlight(srv.url, srv.humanToken, towerId, "owl-1", "t1", "/work/wt-1");
		const pilot1 = (await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: f1.id })).token;
		const reg1 = await fetch(`${srv.url}/api/v1/towers/${towerId}/sessions`, {
			method: "POST",
			headers: { ...bearer(pilot1), "content-type": "application/json" },
			body: JSON.stringify({ terminal: "t1", worktree: "/work/wt-1", run_id: "run_0000000000000001" }),
		});
		expect(reg1.status).toBe(201);
		const sess1 = (await reg1.json()) as SessionView;

		// Callsign in CreateCompactionCheckpointRequest.flight_id -> 400.
		const badCp = await fetch(`${srv.url}/api/v1/towers/${towerId}/checkpoints`, {
			method: "POST",
			headers: { ...bearer(pilot1), "content-type": "application/json" },
			body: JSON.stringify({
				session_id: sess1.id,
				flight_id: "owl-1",
				compaction_entry_id: "e0",
				reason: "threshold",
				tokens_before: 100,
				summary: "bad",
			}),
		});
		expect(badCp.status).toBe(400);

		// Valid checkpoint with opaque flight_id -> 201.
		const okCp = await fetch(`${srv.url}/api/v1/towers/${towerId}/checkpoints`, {
			method: "POST",
			headers: { ...bearer(pilot1), "content-type": "application/json" },
			body: JSON.stringify({
				session_id: sess1.id,
				flight_id: f1.id,
				compaction_entry_id: "e1",
				reason: "threshold",
				tokens_before: 100,
				summary: "first flight summary",
			}),
		});
		expect(okCp.status).toBe(201);
		const cp1 = (await okCp.json()) as CompactionCheckpoint;

		// Callsign in CreateFlightPlanRequest.flight_id -> 400.
		const badPlan = await fetch(`${srv.url}/api/v1/plans/flight`, {
			method: "POST",
			headers: { ...bearer(pilot1), "content-type": "application/json" },
			body: JSON.stringify({
				flight_id: "owl-1",
				objectives: ["obj"],
				steps: [{ id: "research", kind: "research", goal: "g", criteria: ["c"] }],
				base: "origin/main",
			}),
		});
		expect(badPlan.status).toBe(400);

		// Close first flight and create a second flight reusing callsign `owl-1`.
		expect((await fetch(`${srv.url}/api/v1/towers/${towerId}/flights/${f1.id}`, {
			method: "DELETE",
			headers: bearer(srv.humanToken),
		})).status).toBe(204);

		const f2 = await upsertFlight(srv.url, srv.humanToken, towerId, "owl-1", "t2", "/work/wt-2");
		expect(f2.id).not.toBe(f1.id);
		const pilot2 = (await mintTokenFile(srv, { role: "pilot", tower_id: towerId, flight_id: f2.id })).token;

		// Second flight cannot list or read first flight's checkpoint.
		const list2 = await fetch(`${srv.url}/api/v1/towers/${towerId}/checkpoints`, { headers: bearer(pilot2) });
		expect(list2.status).toBe(200);
		expect(((await list2.json()) as CompactionCheckpointListResponse).checkpoints).toEqual([]);

		const get2 = await fetch(`${srv.url}/api/v1/towers/${towerId}/checkpoints/${cp1.seq}`, { headers: bearer(pilot2) });
		expect(get2.status).toBe(403);

		// Second flight cannot post a checkpoint into first flight's session_id.
		const steal = await fetch(`${srv.url}/api/v1/towers/${towerId}/checkpoints`, {
			method: "POST",
			headers: { ...bearer(pilot2), "content-type": "application/json" },
			body: JSON.stringify({
				session_id: sess1.id,
				compaction_entry_id: "e2",
				reason: "threshold",
				tokens_before: 100,
				summary: "stolen",
			}),
		});
		expect(steal.status).toBe(403);
	});

	test("re-registering the same run_id with a differing terminal is refused 404 without rewriting terminal", async () => {
		const home = mkHome();
		const srv = await startServer(home);
		const towerId = await setupTower(srv.url, srv.humanToken);
		const f = await upsertFlight(srv.url, srv.humanToken, towerId, "wren-2", "t1", "/work/wt-wren");

		const first = await fetch(`${srv.url}/api/v1/towers/${towerId}/sessions`, {
			method: "POST",
			headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
			body: JSON.stringify({
				agent_id: f.pilot_agent_id,
				terminal: "t1",
				worktree: "/work/wt-wren",
				run_id: "run_0000000000000002",
			}),
		});
		expect(first.status).toBe(201);

		const mismatch = await fetch(`${srv.url}/api/v1/towers/${towerId}/sessions`, {
			method: "POST",
			headers: { ...bearer(srv.humanToken), "content-type": "application/json" },
			body: JSON.stringify({
				agent_id: f.pilot_agent_id,
				terminal: "t-other",
				run_id: "run_0000000000000002",
			}),
		});
		expect(mismatch.status).toBe(404);

		const listed = await fetch(`${srv.url}/api/v1/towers/${towerId}/sessions?agent_id=${f.pilot_agent_id}`, {
			headers: bearer(srv.humanToken),
		});
		expect(listed.status).toBe(200);
		const sessions = ((await listed.json()) as { sessions: SessionView[] }).sessions;
		expect(sessions).toHaveLength(1);
		expect(sessions[0]!.terminal).toBe("t1");
	});
});
