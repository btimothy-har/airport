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
type UpsertFlightRequest = components["schemas"]["UpsertFlightRequest"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const OPENAPI_PATH = path.resolve(import.meta.dir, "../../contract/openapi.json");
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

const sampleFlight = (callsign: string, terminal: string): UpsertFlightRequest => ({
	callsign,
	title: `Flight ${callsign}`,
	charter: `Charter for ${callsign}`,
	repo: { key: "/repo/insert-only", label: "insert-only", main: "/repo/insert-only" },
	effort: "med",
	copy: { kind: "full", path: `/wt/${callsign}`, branch: `feat/${callsign}`, base: "main" },
	terminal,
	launched: 1000,
});

async function startServer() {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-sess-insert-only-"));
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
		// Real subprocess startup poll against the spawned server binary.
		await Bun.sleep(25);
	}
	throw new Error("server did not start in time");
}

async function createTowerAndFlight(url: string, token: string, callsign = "falcon-11", terminal = "t1") {
	const jh = { ...bearer(token), "content-type": "application/json" };
	const tower = (await (
		await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: jh,
			body: JSON.stringify({ place_key: "/repo/insert-only" }),
		})
	).json()) as Tower;
	const flightRes = await fetch(`${url}/api/v1/towers/${tower.id}/flights`, {
		method: "POST",
		headers: jh,
		body: JSON.stringify(sampleFlight(callsign, terminal)),
	});
	expect(flightRes.status).toBe(201);
	const flight = (await flightRes.json()) as FlightRecord;
	return { tower, flight, jh };
}

describe("session facts are insert-only and PATCH session route is removed", () => {
	test("same-conversation re-register leaves null and set worktree, omp_session_id, and transcript_path untouched", async () => {
		const { url, token } = await startServer();
		const { tower, flight, jh } = await createTowerAndFlight(url, token);

		const post = async (body: Record<string, unknown>) => {
			const res = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
				method: "POST",
				headers: jh,
				body: JSON.stringify({ agent_id: flight.pilot_agent_id, terminal: "t1", ...body }),
			});
			expect(res.status).toBe(201);
			return (await res.json()) as SessionView;
		};

		// Null at insert: late worktree, omp_session_id, and transcript_path are ignored on same-run re-register
		// (both with explicit run_id and with run_id omitted).
		const sNull = await post({ run_id: "r-null" });
		expect(sNull).toMatchObject({
			agent_id: flight.pilot_agent_id,
			run_id: "r-null",
			worktree: null,
			omp_session_id: null,
			transcript_path: null,
		});
		const afterExplicit = await post({
			run_id: "r-null",
			worktree: "/wt/late",
			omp_session_id: "omp-late",
			transcript_path: "/t/late.jsonl",
		});
		expect(afterExplicit).toMatchObject({
			id: sNull.id,
			worktree: null,
			omp_session_id: null,
			transcript_path: null,
		});
		const afterOmittedRun = await post({
			worktree: "/wt/late-2",
			omp_session_id: "omp-late-2",
			transcript_path: "/t/late-2.jsonl",
		});
		expect(afterOmittedRun).toMatchObject({
			id: sNull.id,
			worktree: null,
			omp_session_id: null,
			transcript_path: null,
		});

		// Set at insert: same-conversation re-register with different values leaves all three untouched
		// and skips conflict errors because no write occurs.
		const sSet = await post({
			run_id: "r-set",
			worktree: "/wt/home",
			omp_session_id: "omp-home",
			transcript_path: "/t/home.jsonl",
		});
		expect(sSet.id).not.toBe(sNull.id);
		const afterDifferent = await post({
			run_id: "r-set",
			worktree: "/wt/other",
			omp_session_id: "omp-home",
			transcript_path: "/t/other.jsonl",
		});
		expect(afterDifferent).toMatchObject({
			id: sSet.id,
			worktree: "/wt/home",
			omp_session_id: "omp-home",
			transcript_path: "/t/home.jsonl",
			presence: "live",
		});

		const listed = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/sessions?agent_id=${flight.pilot_agent_id}`, {
				headers: bearer(token),
			})
		).json()) as SessionViewListResponse;
		expect(listed.sessions).toHaveLength(2);
		expect(listed.sessions[0]).toMatchObject({
			id: sNull.id,
			worktree: null,
			omp_session_id: null,
			transcript_path: null,
			ended_reason: "replaced",
		});
		expect(listed.sessions[1]).toMatchObject({
			id: sSet.id,
			worktree: "/wt/home",
			omp_session_id: "omp-home",
			transcript_path: "/t/home.jsonl",
			presence: "live",
		});
	});

	test("PATCH /sessions/{id} and {encoded_key} return 404 without modifying the row, and OpenAPI has no PATCH session path", async () => {
		const { url, token } = await startServer();
		const { tower, flight, jh } = await createTowerAndFlight(url, token);

		const s1Res = await fetch(`${url}/api/v1/towers/${tower.id}/sessions`, {
			method: "POST",
			headers: jh,
			body: JSON.stringify({
				agent_id: flight.pilot_agent_id,
				terminal: "t1",
				run_id: "r1",
				worktree: "/wt/original",
				omp_session_id: "omp-original",
				transcript_path: "/t/original.jsonl",
			}),
		});
		expect(s1Res.status).toBe(201);
		const s1 = (await s1Res.json()) as SessionView;

		for (const ref of [s1.id, encodeURIComponent(s1.key)]) {
			const res = await fetch(`${url}/api/v1/towers/${tower.id}/sessions/${ref}`, {
				method: "PATCH",
				headers: jh,
				body: JSON.stringify({
					terminal: "t1",
					worktree: "/wt/changed",
					omp_session_id: "omp-changed",
					transcript_path: "/t/changed.jsonl",
				}),
			});
			expect(res.status, `PATCH ref=${ref}`).toBe(404);
		}

		const listed = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/sessions?agent_id=${flight.pilot_agent_id}`, {
				headers: bearer(token),
			})
		).json()) as SessionViewListResponse;
		expect(listed.sessions).toHaveLength(1);
		expect(listed.sessions[0]).toMatchObject({
			id: s1.id,
			worktree: "/wt/original",
			omp_session_id: "omp-original",
			transcript_path: "/t/original.jsonl",
			presence: "live",
		});

		const openapi = JSON.parse(fs.readFileSync(OPENAPI_PATH, "utf8")) as {
			paths: Record<string, Record<string, unknown>>;
			components: { schemas: Record<string, unknown> };
		};
		for (const [pathTemplate, ops] of Object.entries(openapi.paths)) {
			if (pathTemplate.includes("/sessions")) {
				expect(ops.patch, `unexpected PATCH on ${pathTemplate}`).toBeUndefined();
			}
		}
		expect(openapi.components.schemas.UpdateSessionRequest).toBeUndefined();
	});
});
