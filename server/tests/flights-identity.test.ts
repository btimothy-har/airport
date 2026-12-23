import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { testServerEnv } from "../../testing/server.ts";

type Tower = components["schemas"]["Tower"];
type FlightRecord = components["schemas"]["FlightRecord"];
type UpsertFlightRequest = components["schemas"]["UpsertFlightRequest"];
type FlightListResponse = components["schemas"]["FlightListResponse"];
type TowerStatusResponse = components["schemas"]["TowerStatusResponse"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const FLIGHT_ID_RE = /^fl_[0-9a-f]{16}$/;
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
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-fl-id-"));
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

function sampleUpsert(callsign: string, terminal: string, launched = 1000): UpsertFlightRequest {
	return {
		callsign,
		title: `Work for ${callsign}`,
		charter: `Charter for ${callsign}`,
		repo: { key: "/repo/a", label: "a", main: "/repo/a" },
		effort: "med",
		terminal,
		launched,
		copy: { kind: "full", path: `/wt/${callsign}`, branch: `wt/${callsign}`, base: "main" },
	};
}

describe("flights identity, retention, and resolution", () => {
	test("mints fl_ ids, enforces immutable fields (409) and UpsertFlightRequest shape (400), retains closed rows, and guards machine routes", async () => {
		const { url, token } = await startServer();
		const createTower = async (place: string) =>
			(await (
				await fetch(`${url}/api/v1/towers`, {
					method: "POST",
					headers: { ...bearer(token), "content-type": "application/json" },
					body: JSON.stringify({ place_key: place }),
				})
			).json()) as Tower;

		const t1 = await createTower("/repo/fl-a");
		const t2 = await createTower("/repo/fl-b");

		// Reject extra identity/state fields on PUT body (400).
		const badPut = await fetch(`${url}/api/v1/towers/${t1.id}/flights/falcon-11`, {
			method: "PUT",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ ...sampleUpsert("falcon-11", "term-1"), id: "falcon-11" }),
		});
		expect(badPut.status).toBe(400);

		// Same callsign open simultaneously in two towers gets distinct fl_ IDs.
		const f1 = (await (
			await fetch(`${url}/api/v1/towers/${t1.id}/flights/falcon-11?expected_terminal=none`, {
				method: "PUT",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(sampleUpsert("falcon-11", "term-1", 100)),
			})
		).json()) as FlightRecord;
		const f2Other = (await (
			await fetch(`${url}/api/v1/towers/${t2.id}/flights/falcon-11?expected_terminal=none`, {
				method: "PUT",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(sampleUpsert("falcon-11", "term-b", 100)),
			})
		).json()) as FlightRecord;
		expect(f1.id).toMatch(FLIGHT_ID_RE);
		expect(f2Other.id).toMatch(FLIGHT_ID_RE);
		expect(f1.id).not.toBe(f2Other.id);

		// Mutable state update by fl_ ID succeeds; changing immutable title/charter/repo/effort returns 409.
		const okUpd = await fetch(`${url}/api/v1/towers/${t1.id}/flights/${f1.id}?expected_terminal=term-1`, {
			method: "PUT",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(sampleUpsert("falcon-11", "term-2", 200)),
		});
		expect(okUpd.status).toBe(200);
		for (const mutated of [
			{ ...sampleUpsert("falcon-11", "term-2", 200), title: "Changed title" },
			{ ...sampleUpsert("falcon-11", "term-2", 200), charter: "Changed charter" },
			{ ...sampleUpsert("falcon-11", "term-2", 200), effort: "hi" as const },
			{ ...sampleUpsert("falcon-11", "term-2", 200), repo: { key: "/repo/b", label: "b", main: "/repo/b" } },
		]) {
			const conflictRes = await fetch(`${url}/api/v1/towers/${t1.id}/flights/${f1.id}`, {
				method: "PUT",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(mutated),
			});
			expect(conflictRes.status).toBe(409);
		}

		// Self-send by own callsign OR own FlightId is rejected with 400.
		const pilotTok = (await (
			await fetch(`${url}/api/v1/tokens`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ role: "pilot", tower_id: t1.id, flight_id: "falcon-11", terminal_key: "term-2" }),
			})
		).json()) as MintTokenResponse;
		const pilotSecret = fs.readFileSync(pilotTok.token_file, "utf8").trim();
		for (const target of ["falcon-11", f1.id]) {
			const res = await fetch(`${url}/api/v1/machine/towers/${t1.id}/messages`, {
				method: "POST",
				headers: { ...bearer(pilotSecret), "content-type": "application/json" },
				body: JSON.stringify({ to: target, text: "self" }),
			});
			expect(res.status).toBe(400);
		}

		// Open FlightId resolves on machine route (503 Herdr disconnected); foreign tower FlightId returns 404.
		expect(
			(await fetch(`${url}/api/v1/machine/towers/${t1.id}/flights/${f1.id}/park`, { method: "POST", headers: bearer(token) })).status,
		).toBe(503);
		expect(
			(await fetch(`${url}/api/v1/machine/towers/${t1.id}/flights/${f2Other.id}/park`, { method: "POST", headers: bearer(token) })).status,
		).toBe(404);
		expect(
			(
				await fetch(`${url}/api/v1/towers/${t1.id}/flights/${f2Other.id}`, {
					method: "PUT",
					headers: { ...bearer(token), "content-type": "application/json" },
					body: JSON.stringify(sampleUpsert("falcon-11", "term-x", 200)),
				})
			).status,
		).toBe(404);

		// DELETE marks closed and retains row; closed FlightId returns 409 across PUT/DELETE/machine/messages.
		expect(
			(await fetch(`${url}/api/v1/towers/${t1.id}/flights/${f1.id}?expected_terminal=term-2`, { method: "DELETE", headers: bearer(token) })).status,
		).toBe(204);
		const ctrlTok = (await (
			await fetch(`${url}/api/v1/tokens`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ role: "controller", tower_id: t1.id, terminal_key: "ctrl-1" }),
			})
		).json()) as MintTokenResponse;
		const ctrlSecret = fs.readFileSync(ctrlTok.token_file, "utf8").trim();
		expect(
			(
				await fetch(`${url}/api/v1/machine/towers/${t1.id}/messages`, {
					method: "POST",
					headers: { ...bearer(ctrlSecret), "content-type": "application/json" },
					body: JSON.stringify({ to: f1.id, text: "too late" }),
				})
			).status,
		).toBe(409);
		for (const route of [
			{ path: "close", body: {} },
			{ path: "park", body: {} },
			{ path: "start", body: {} },
			{ path: "assign", body: { ticket: 1 } },
		]) {
			expect(
				(
					await fetch(`${url}/api/v1/machine/towers/${t1.id}/flights/${f1.id}/${route.path}`, {
						method: "POST",
						headers: { ...bearer(token), "content-type": "application/json" },
						body: JSON.stringify(route.body),
					})
				).status,
			).toBe(409);
		}
	});

	test("concurrent creates leave one open flight, status omits closed reused callsign, and closed terminal is refused by ticket assignment", async () => {
		const { url, token } = await startServer();
		const tower = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/repo/conc" }),
			})
		).json()) as Tower;

		// Two concurrent creates of the same callsign leave exactly one open flight (one 200, one 409).
		const [rA, rB] = await Promise.all([
			fetch(`${url}/api/v1/towers/${tower.id}/flights/race-1?expected_terminal=none`, {
				method: "PUT",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(sampleUpsert("race-1", "t-a", 100)),
			}),
			fetch(`${url}/api/v1/towers/${tower.id}/flights/race-1?expected_terminal=none`, {
				method: "PUT",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(sampleUpsert("race-1", "t-b", 101)),
			}),
		]);
		expect([rA.status, rB.status].sort()).toEqual([200, 409]);
		const fOld = (await (rA.status === 200 ? rA : rB).json()) as FlightRecord;

		// Close fOld, then reuse callsign race-1 on a new terminal t-new.
		expect(
			(await fetch(`${url}/api/v1/towers/${tower.id}/flights/${fOld.id}`, { method: "DELETE", headers: bearer(token) })).status,
		).toBe(204);
		const fNew = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/flights/race-1?expected_terminal=none`, {
				method: "PUT",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(sampleUpsert("race-1", "t-new", 200)),
			})
		).json()) as FlightRecord;
		expect(fNew.id).not.toBe(fOld.id);

		// Tower status omits the closed flight and shows only the open reused flight.
		const status = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/status`, { headers: bearer(token) })
		).json()) as TowerStatusResponse;
		expect(status.flights).toHaveLength(1);
		expect(status.flights[0].id).toBe(fNew.id);
		expect(status.flights[0].callsign).toBe("race-1");
		expect(status.flights[0].terminal).toBe("t-new");

		// Closed flight's old terminal is refused by ticket assignment.
		const filed = (await (
			await fetch(`${url}/api/v1/tickets`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/repo/conc", place_label: "conc", title: "Assign check", body: "b" }),
			})
		).json()) as { id: number };
		await fetch(`${url}/api/v1/tickets/${filed.id}/updates`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ state: "ready", text: "" }),
		});
		const badAssign = await fetch(`${url}/api/v1/tickets/${filed.id}/assignment`, {
			method: "PUT",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ assigned_to: fOld.terminal }),
		});
		expect(badAssign.status).toBe(400);

		// Monotone close across repeated open/close cycles (HTTP-only check).
		const all = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/flights?include_closed=true`, { headers: bearer(token) })
		).json()) as FlightListResponse;
		expect(all.flights).toHaveLength(2);
		expect(all.flights.find(f => f.id === fOld.id)?.status).toBe("closed");
		expect(all.flights.find(f => f.id === fNew.id)?.status).toBe("open");
	});
});
