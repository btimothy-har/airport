import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { testServerEnv } from "../../testing/server.ts";

type Tower = components["schemas"]["Tower"];
type FlightRecord = components["schemas"]["FlightRecord"];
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

function mkHome(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-tf-"));
	temps.push(dir);
	return dir;
}

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

function countRows(db: Database, table: string): number {
	const row = db.query(`SELECT COUNT(*) AS n FROM ${table}`).get();
	return row && typeof row === "object" && "n" in row && typeof row.n === "number" ? row.n : -1;
}

async function startServer(home: string) {
	const urlFile = path.join(home, "server.url");
	const proc = Bun.spawn([BIN, "serve", "--host", "127.0.0.1", "--port", "0"], {
		env: testServerEnv(home, { AIRPORT_SERVER_URL_FILE: urlFile }),
		stdout: "pipe",
		stderr: "pipe",
	});
	procs.push(proc);
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				const token = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
				return { url, token, dbPath: path.join(home, "airport.db") };
			}
		}
		// Real subprocess startup poll: external binary writes server.url asynchronously.
		await Bun.sleep(25);
	}
	throw new Error("server did not write server.url in time");
}

function sampleFlight(callsign: string, terminal: string, launched = 1000): FlightRecord {
	return {
		id: callsign,
		callsign,
		status: "open",
		closed_at: null,
		title: `Work for ${callsign}`,
		charter: `Charter for ${callsign}`,
		repo: { key: "/repo/a", label: "a", main: "/repo/a" },
		effort: "med",
		terminal,
		launched,
		copy: { kind: "full", path: `/wt/${callsign}`, branch: `wt/${callsign}`, base: "main" },
	};
}

describe("towers and flights identity split", () => {
	test("splits towers/tower_state, enforces scratchpad FK, and uses folder_settings", async () => {
		const home = mkHome();
		const { url, token, dbPath } = await startServer(home);

		const createdRes = await fetch(`${url}/api/v1/towers`, {
			method: "POST",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ place_key: "/repo/one", folder: "/repo/one", label: "one" }),
		});
		expect(createdRes.status).toBe(201);
		const tower = (await createdRes.json()) as Tower;
		expect(tower.folder).toBe("/repo/one");
		expect(tower.label).toBe("one");
		expect(tower.ended_at).toBeNull();

		const patchedRes = await fetch(`${url}/api/v1/towers/${tower.id}`, {
			method: "PATCH",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ space_folder: "/space/one", reports_enabled: true }),
		});
		expect(patchedRes.status).toBe(200);
		const patched = (await patchedRes.json()) as Tower;
		expect(patched.space_folder).toBe("/space/one");
		expect(patched.reports_enabled).toBe(true);
		expect(patched.folder).toBe("/repo/one");
		expect(patched.label).toBe("one");
		const badCtrlTok = (await (
			await fetch(`${url}/api/v1/tokens`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ role: "controller", tower_id: "tw_missing", terminal_key: "t0" }),
			})
		).json()) as MintTokenResponse;
		const badCtrlSecret = fs.readFileSync(badCtrlTok.token_file, "utf8").trim();
		const badScratch = await fetch(`${url}/api/v1/towers/tw_missing/scratchpad`, {
			method: "POST",
			headers: { ...bearer(badCtrlSecret), "content-type": "application/json" },
			body: JSON.stringify({ text: "note", standing_rule: true }),
		});
		expect(badScratch.status).toBe(404);
		const db = new Database(dbPath, { readonly: true });
		const tableRows = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all();
		const tables = new Set(
			tableRows
				.filter((r): r is { name: string } => !!r && typeof r === "object" && "name" in r && typeof r.name === "string")
				.map(r => r.name),
		);
		expect(tables.has("towers")).toBe(true);
		expect(tables.has("tower_state")).toBe(true);
		expect(tables.has("flights")).toBe(true);
		expect(tables.has("flight_state")).toBe(true);
		expect(tables.has("folder_settings")).toBe(true);
		expect(tables.has("place_settings")).toBe(false);
		db.close();
	});

	test("mints fl_ ids, resolves by id or open callsign, retains closed flights, and allows callsign reuse", async () => {
		const home = mkHome();
		const { url, token } = await startServer(home);

		const tower = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/repo/fl", folder: "/repo/fl", label: "fl" }),
			})
		).json()) as Tower;

		const put1 = await fetch(`${url}/api/v1/towers/${tower.id}/flights/falcon-11?expected_terminal=none`, {
			method: "PUT",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(sampleFlight("falcon-11", "term-1", 100)),
		});
		expect(put1.status).toBe(200);
		const f1 = (await put1.json()) as FlightRecord;
		expect(f1.id).toMatch(FLIGHT_ID_RE);
		expect(f1.callsign).toBe("falcon-11");
		expect(f1.status).toBe("open");
		expect(f1.closed_at).toBeNull();

		const putUpdate = await fetch(`${url}/api/v1/towers/${tower.id}/flights/${f1.id}?expected_terminal=term-1`, {
			method: "PUT",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify({ ...f1, terminal: "term-2", launched: 200 }),
		});
		expect(putUpdate.status).toBe(200);
		const f1Updated = (await putUpdate.json()) as FlightRecord;
		expect(f1Updated.id).toBe(f1.id);
		expect(f1Updated.callsign).toBe("falcon-11");
		expect(f1Updated.terminal).toBe("term-2");

		const endBlocked = await fetch(`${url}/api/v1/towers/${tower.id}/end`, {
			method: "POST",
			headers: bearer(token),
		});
		expect(endBlocked.status).toBe(409);

		const del1 = await fetch(`${url}/api/v1/towers/${tower.id}/flights/${f1.id}?expected_terminal=term-2`, {
			method: "DELETE",
			headers: bearer(token),
		});
		expect(del1.status).toBe(204);

		const openList = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/flights`, { headers: bearer(token) })
		).json()) as FlightListResponse;
		expect(openList.flights).toHaveLength(0);

		const allList = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/flights?include_closed=true`, { headers: bearer(token) })
		).json()) as FlightListResponse;
		expect(allList.flights).toHaveLength(1);
		expect(allList.flights[0].id).toBe(f1.id);
		expect(allList.flights[0].status).toBe("closed");
		expect(typeof allList.flights[0].closed_at).toBe("number");

		const putClosed = await fetch(`${url}/api/v1/towers/${tower.id}/flights/${f1.id}`, {
			method: "PUT",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(f1Updated),
		});
		expect(putClosed.status).toBe(409);

		const delClosed = await fetch(`${url}/api/v1/towers/${tower.id}/flights/${f1.id}`, {
			method: "DELETE",
			headers: bearer(token),
		});
		expect(delClosed.status).toBe(409);

		const putUnknown = await fetch(`${url}/api/v1/towers/${tower.id}/flights/fl_0000000000000000`, {
			method: "PUT",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(f1Updated),
		});
		expect(putUnknown.status).toBe(404);

		for (const route of [
			{ path: "close", body: {} },
			{ path: "park", body: {} },
			{ path: "start", body: {} },
			{ path: "assign", body: { ticket: 1 } },
		]) {
			const closedResp = await fetch(`${url}/api/v1/machine/towers/${tower.id}/flights/${f1.id}/${route.path}`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(route.body),
			});
			expect(closedResp.status).toBe(409);

			const missingResp = await fetch(
				`${url}/api/v1/machine/towers/${tower.id}/flights/fl_0000000000000000/${route.path}`,
				{
					method: "POST",
					headers: { ...bearer(token), "content-type": "application/json" },
					body: JSON.stringify(route.body),
				},
			);
			expect(missingResp.status).toBe(404);
		}
		const put2 = await fetch(`${url}/api/v1/towers/${tower.id}/flights/falcon-11?expected_terminal=none`, {
			method: "PUT",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(sampleFlight("falcon-11", "term-3", 300)),
		});
		expect(put2.status).toBe(200);
		const f2 = (await put2.json()) as FlightRecord;
		expect(f2.id).toMatch(FLIGHT_ID_RE);
		expect(f2.id).not.toBe(f1.id);
		expect(f2.callsign).toBe("falcon-11");

		const bothList = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/flights?include_closed=true`, { headers: bearer(token) })
		).json()) as FlightListResponse;
		expect(bothList.flights).toHaveLength(2);

		const del2 = await fetch(`${url}/api/v1/towers/${tower.id}/flights/${f2.id}`, {
			method: "DELETE",
			headers: bearer(token),
		});
		expect(del2.status).toBe(204);

		const endOk = await fetch(`${url}/api/v1/towers/${tower.id}/end`, {
			method: "POST",
			headers: bearer(token),
		});
		expect(endOk.status).toBe(200);
	});

	test("tower status shows flight id, callsign, ticket holds, and done credit", async () => {
		const home = mkHome();
		const { url, token } = await startServer(home);

		const tower = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/repo/st", folder: "/repo/st", label: "st" }),
			})
		).json()) as Tower;

		const flight = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/flights/heron-12`, {
				method: "PUT",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(sampleFlight("heron-12", "t-heron", 100)),
			})
		).json()) as FlightRecord;

		const flightTok = (await (
			await fetch(`${url}/api/v1/tokens`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({
					role: "pilot",
					tower_id: tower.id,
					flight_id: flight.callsign,
					terminal_key: "t-heron",
				}),
			})
		).json()) as MintTokenResponse;

		for (const title of ["Held ticket", "Done ticket"]) {
			const filed = await (
				await fetch(`${url}/api/v1/tickets`, {
					method: "POST",
					headers: { ...bearer(token), "content-type": "application/json" },
					body: JSON.stringify({ place_key: "/repo/st", place_label: "st", title, body: "details" }),
				})
			).json();
			await fetch(`${url}/api/v1/tickets/${filed.id}/updates`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ state: "ready", text: "" }),
			});
		}
		const flightSecret = fs.readFileSync(flightTok.token_file, "utf8").trim();
		for (const [id, payload] of [
			[1, { state: "claimed", text: "taking it" }],
			[2, { state: "claimed", text: "" }],
			[2, { state: "done", text: "shipped" }],
		] as const) {
			const res = await fetch(`${url}/api/v1/tickets/${id}/updates`, {
				method: "POST",
				headers: { ...bearer(flightSecret), "content-type": "application/json" },
				body: JSON.stringify(payload),
			});
			expect(res.status).toBe(201);
		}
		const status = (await (
			await fetch(`${url}/api/v1/towers/${tower.id}/status`, { headers: bearer(token) })
		).json()) as TowerStatusResponse;
		expect(status.flights).toHaveLength(1);
		expect(status.flights[0].id).toBe(flight.id);
		expect(status.flights[0].callsign).toBe("heron-12");
		expect(status.flights[0].holds.map(t => t.id)).toEqual([1]);
		expect(status.queue.done.map(t => ({ id: t.id, done_by: t.done_by }))).toEqual([
			{ id: 2, done_by: `${tower.id}/heron-12@t-heron` },
		]);
	});

	test("preserves TLA+ invariants and monotone close across repeated tower/flight lifecycle", async () => {
		const home = mkHome();
		const { url, token, dbPath } = await startServer(home);

		const tower = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/repo/tla", folder: "/repo/tla", label: "tla" }),
			})
		).json()) as Tower;

		const seenIds = new Set<string>();
		const closedAtById = new Map<string, number>();
		const callsigns = ["wren-11", "kestrel-22", "osprey-33"];

		const checkInvariants = async () => {
			const all = (await (
				await fetch(`${url}/api/v1/towers/${tower.id}/flights?include_closed=true`, { headers: bearer(token) })
			).json()) as FlightListResponse;
			const openCallsigns = new Set<string>();
			for (const f of all.flights) {
				if (f.status === "open") {
					expect(f.closed_at).toBeNull();
					expect(openCallsigns.has(f.callsign)).toBe(false);
					openCallsigns.add(f.callsign);
					expect(closedAtById.has(f.id)).toBe(false);
				} else {
					expect(typeof f.closed_at).toBe("number");
					if (closedAtById.has(f.id)) {
						expect(f.closed_at).toBe(closedAtById.get(f.id));
					} else {
						closedAtById.set(f.id, f.closed_at!);
					}
				}
			}
			const db = new Database(dbPath, { readonly: true });
			expect(countRows(db, "flights")).toBe(countRows(db, "flight_state"));
			expect(countRows(db, "towers")).toBe(countRows(db, "tower_state"));
			db.close();
		};

		for (let round = 0; round < 3; round++) {
			for (const cs of callsigns) {
				const created = (await (
					await fetch(`${url}/api/v1/towers/${tower.id}/flights/${cs}?expected_terminal=none`, {
						method: "PUT",
						headers: { ...bearer(token), "content-type": "application/json" },
						body: JSON.stringify(sampleFlight(cs, `t-${cs}-${round}`, round + 1)),
					})
				).json()) as FlightRecord;
				expect(seenIds.has(created.id)).toBe(false);
				seenIds.add(created.id);
				await checkInvariants();

				await fetch(`${url}/api/v1/towers/${tower.id}/flights/${cs}`, {
					method: "PUT",
					headers: { ...bearer(token), "content-type": "application/json" },
					body: JSON.stringify({ ...created, terminal: `t-${cs}-${round}-b` }),
				});
				await checkInvariants();

				await fetch(`${url}/api/v1/towers/${tower.id}/flights/${created.id}`, {
					method: "DELETE",
					headers: bearer(token),
				});
				await checkInvariants();
			}
		}
		expect(seenIds.size).toBe(9);
	});

	test("enforces self-send by FlightId, defaults folder/label, isolates towers, and routes open/closed/reused flights", async () => {
		const home = mkHome();
		const { url, token } = await startServer(home);

		// E1: omitting folder and label derives folder = place_key and label = basename.
		const t1 = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/work/repo-alpha" }),
			})
		).json()) as Tower;
		expect(t1.folder).toBe("/work/repo-alpha");
		expect(t1.label).toBe("repo-alpha");

		const t2 = (await (
			await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ place_key: "/work/repo-beta" }),
			})
		).json()) as Tower;

		// E6: same callsign open simultaneously in two towers gets distinct fl_ IDs.
		const f1 = (await (
			await fetch(`${url}/api/v1/towers/${t1.id}/flights/falcon-11`, {
				method: "PUT",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(sampleFlight("falcon-11", "term-a", 100)),
			})
		).json()) as FlightRecord;
		const f2Other = (await (
			await fetch(`${url}/api/v1/towers/${t2.id}/flights/falcon-11`, {
				method: "PUT",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(sampleFlight("falcon-11", "term-b", 100)),
			})
		).json()) as FlightRecord;
		expect(f1.id).toMatch(FLIGHT_ID_RE);
		expect(f2Other.id).toMatch(FLIGHT_ID_RE);
		expect(f1.id).not.toBe(f2Other.id);
		expect(f1.status).toBe("open");
		expect(f2Other.status).toBe("open");

		// B1: pilot cannot message itself by callsign OR by its own FlightId.
		const pilotTok = (await (
			await fetch(`${url}/api/v1/tokens`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ role: "pilot", tower_id: t1.id, flight_id: "falcon-11", terminal_key: "term-a" }),
			})
		).json()) as MintTokenResponse;
		const pilotSecret = fs.readFileSync(pilotTok.token_file, "utf8").trim();
		for (const target of ["falcon-11", f1.id]) {
			const selfSend = await fetch(`${url}/api/v1/machine/towers/${t1.id}/messages`, {
				method: "POST",
				headers: { ...bearer(pilotSecret), "content-type": "application/json" },
				body: JSON.stringify({ to: target, text: "hello self" }),
			});
			expect(selfSend.status).toBe(400);
			const body = await selfSend.json();
			expect(body.message).toBe("a flight does not send to itself");
		}

		// E8: machine route called with an open flight's FlightId resolves it (503 Herdr disconnected, not 404/409).
		const parkOpenById = await fetch(`${url}/api/v1/machine/towers/${t1.id}/flights/${f1.id}/park`, {
			method: "POST",
			headers: bearer(token),
		});
		expect(parkOpenById.status).toBe(503);

		// E10: another tower's FlightId returns 404 on PUT and machine routes.
		const putForeign = await fetch(`${url}/api/v1/towers/${t1.id}/flights/${f2Other.id}`, {
			method: "PUT",
			headers: { ...bearer(token), "content-type": "application/json" },
			body: JSON.stringify(f2Other),
		});
		expect(putForeign.status).toBe(404);
		const parkForeign = await fetch(`${url}/api/v1/machine/towers/${t1.id}/flights/${f2Other.id}/park`, {
			method: "POST",
			headers: bearer(token),
		});
		expect(parkForeign.status).toBe(404);

		// Close f1, then check E9 (messages to closed FlightId -> 409) and E11/E19 (reuse callsign, close by callsign).
		expect(
			(await fetch(`${url}/api/v1/towers/${t1.id}/flights/${f1.id}`, { method: "DELETE", headers: bearer(token) })).status,
		).toBe(204);
		const closedList = (await (
			await fetch(`${url}/api/v1/towers/${t1.id}/flights?include_closed=true`, { headers: bearer(token) })
		).json()) as FlightListResponse;
		const f1ClosedAt = closedList.flights.find(f => f.id === f1.id)!.closed_at;
		expect(typeof f1ClosedAt).toBe("number");

		const ctrlTok = (await (
			await fetch(`${url}/api/v1/tokens`, {
				method: "POST",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify({ role: "controller", tower_id: t1.id, terminal_key: "ctrl-a" }),
			})
		).json()) as MintTokenResponse;
		const ctrlSecret = fs.readFileSync(ctrlTok.token_file, "utf8").trim();
		const msgClosed = await fetch(`${url}/api/v1/machine/towers/${t1.id}/messages`, {
			method: "POST",
			headers: { ...bearer(ctrlSecret), "content-type": "application/json" },
			body: JSON.stringify({ to: f1.id, text: "too late" }),
		});
		expect(msgClosed.status).toBe(409);

		// E11 & E19: reuse falcon-11 -> new fl_ id; deleting by callsign closes only the new open flight.
		const f1Reused = (await (
			await fetch(`${url}/api/v1/towers/${t1.id}/flights/falcon-11?expected_terminal=none`, {
				method: "PUT",
				headers: { ...bearer(token), "content-type": "application/json" },
				body: JSON.stringify(sampleFlight("falcon-11", "term-a2", 200)),
			})
		).json()) as FlightRecord;
		expect(f1Reused.id).toMatch(FLIGHT_ID_RE);
		expect(f1Reused.id).not.toBe(f1.id);
		expect(
			(await fetch(`${url}/api/v1/towers/${t1.id}/flights/falcon-11`, { method: "DELETE", headers: bearer(token) })).status,
		).toBe(204);
		const afterReuseClose = (await (
			await fetch(`${url}/api/v1/towers/${t1.id}/flights?include_closed=true`, { headers: bearer(token) })
		).json()) as FlightListResponse;
		expect(afterReuseClose.flights).toHaveLength(2);
		expect(afterReuseClose.flights.find(f => f.id === f1.id)!.closed_at).toBe(f1ClosedAt);
		expect(afterReuseClose.flights.find(f => f.id === f1Reused.id)!.status).toBe("closed");
	});
});
