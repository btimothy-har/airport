import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";
import type { components } from "../../client/schema.d.ts";
import { putTestFlight, sendDirectMessage } from "./messages-fixture.ts";

type Tower = components["schemas"]["Tower"];
type FlightRecord = components["schemas"]["FlightRecord"];
type FlightListResponse = components["schemas"]["FlightListResponse"];
type SessionRecord = components["schemas"]["SessionView"];
type SessionListResponse = components["schemas"]["SessionListResponse"];
type ControllerState = components["schemas"]["ControllerState"];
type ControllerInboxResponse = components["schemas"]["ControllerInboxResponse"];
type ScrubContextResponse = components["schemas"]["ScrubContextResponse"];
type ServerEvent = components["schemas"]["ServerEvent"];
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
			// Best-effort cleanup: process may already have exited.
		}
	}
	while (temps.length) {
		fs.rmSync(temps.pop()!, { recursive: true, force: true });
	}
});

function mkHome(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-agents-"));
	temps.push(dir);
	return dir;
}

const bearer = (tok: string) => ({ authorization: `Bearer ${tok}` });

async function startServer(home: string) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
	const proc = Bun.spawn([BIN, "serve"], {
		env: testServerEnv(home),
		stdout: "pipe",
		stderr: "pipe",
	});
	procs.push(proc);
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				try {
					if ((await fetch(`${url}/api/v1/health`)).ok) {
						const token = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, token, auth: bearer(token) };
					}
				} catch {
					// Wait for socket readiness.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20);
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

async function createTower(url: string, auth: Record<string, string>, placeKey = "/work/repo-t1", placePath = "/tmp/t1") {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({ place_key: placeKey, folder: placePath }),
	});
	expect(res.status).toBe(201);
	return (await res.json()) as Tower;
}

async function mintToken(url: string, humanAuth: Record<string, string>, body: Record<string, unknown>): Promise<string> {
	const res = await fetch(`${url}/api/v1/tokens`, {
		method: "POST",
		headers: { ...humanAuth, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	expect(res.status).toBe(201);
	const data = (await res.json()) as MintTokenResponse;
	return fs.readFileSync(data.token_file, "utf8").trim();
}

function sampleFlight(callsign: string, overrides: Record<string, unknown> = {}) {
	return {
		callsign,
		title: `Work on ${callsign}`,
		charter: `Charter for ${callsign}`,
		repo: { key: "/tmp/repo-a/.git", label: "repo-a", main: "/tmp/repo-a", folder: null },
		effort: "med",
		terminal: `term-${callsign}`,
		launched: 1700000000000,
		copy: { kind: "full", path: `/tmp/wt/${callsign}`, branch: `wt/${callsign}`, base: "refs/remotes/origin/main" },
		...overrides,
	};
}

async function openSse(url: string, headers: Record<string, string>) {
	const ac = new AbortController();
	const res = await fetch(url, { headers, signal: ac.signal });
	expect(res.status).toBe(200);
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";

	async function nextEvent(timeoutMs = 3000): Promise<{ event?: string; data?: ServerEvent }> {
		const timer = setTimeout(() => ac.abort(), timeoutMs);
		try {
			while (true) {
				const sep = buf.indexOf("\n\n");
				if (sep !== -1) {
					const raw = buf.slice(0, sep);
					buf = buf.slice(sep + 2);
					if (!raw.trim() || raw.startsWith(":")) continue;
					const frame: { event?: string; data?: ServerEvent } = {};
					for (const line of raw.split("\n")) {
						if (line.startsWith("event:")) frame.event = line.slice(6).trim();
						else if (line.startsWith("data:")) frame.data = JSON.parse(line.slice(5).trim()) as ServerEvent;
					}
					return frame;
				}
				const { value, done } = await reader.read();
				if (done) throw new Error("SSE closed unexpectedly");
				buf += dec.decode(value, { stream: true });
			}
		} finally {
			clearTimeout(timer);
		}
	}

	return { nextEvent, close: () => ac.abort() };
}

describe("agents flights endpoints", () => {
	test("flight upsert, update, list ordering, delete, SSE flight_updated events, and restart persistence", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const { id: towerId } = await createTower(first.url, first.auth);

		let savedLater!: FlightRecord;
		let savedEarlier!: FlightRecord;
		let savedTie!: FlightRecord;
		const sse = await openSse(`${first.url}/api/v1/events?tower_id=${towerId}&scope=flight_updated`, first.auth);
		try {
			const fLater = sampleFlight("falcon-10", { launched: 2000, effort: "hi" });
			const fEarlier = sampleFlight("heron-20", { launched: 1000, effort: "lo" });
			const fTie = sampleFlight("condor-15", { launched: 2000, effort: "med" });

			const putLater = await fetch(`${first.url}/api/v1/towers/${towerId}/flights`, {
				method: "POST",
				headers: { ...first.auth, "content-type": "application/json" },
				body: JSON.stringify(fLater),
			});
			expect(putLater.status).toBe(201);
			savedLater = (await putLater.json()) as FlightRecord;
			expect(savedLater.id).toMatch(/^fl_[0-9a-f]{16}$/);
			expect(savedLater.callsign).toBe("falcon-10");
			const evLater = await sse.nextEvent();
			expect(evLater.event).toBe("flight_updated");
			expect(evLater.data?.data).toEqual({ tower_id: towerId, flight_id: savedLater.id, callsign: "falcon-10", removed: false });

			const putEarlier = await fetch(`${first.url}/api/v1/towers/${towerId}/flights`, {
				method: "POST",
				headers: { ...first.auth, "content-type": "application/json" },
				body: JSON.stringify(fEarlier),
			});
			expect(putEarlier.status).toBe(201);
			savedEarlier = (await putEarlier.json()) as FlightRecord;
			expect(savedEarlier.id).toMatch(/^fl_[0-9a-f]{16}$/);
			expect(savedEarlier.callsign).toBe("heron-20");
			const evEarlier = await sse.nextEvent();
			expect(evEarlier.data?.data).toEqual({ tower_id: towerId, flight_id: savedEarlier.id, callsign: "heron-20", removed: false });

			const putTie = await fetch(`${first.url}/api/v1/towers/${towerId}/flights`, {
				method: "POST",
				headers: { ...first.auth, "content-type": "application/json" },
				body: JSON.stringify(fTie),
			});
			expect(putTie.status).toBe(201);
			savedTie = (await putTie.json()) as FlightRecord;
			await sse.nextEvent();

			// Update existing flight in place (mutable field: terminal).
			const fEarlierUpdated = sampleFlight("heron-20", {
				launched: 1000,
				effort: "lo",
				terminal: "term-heron-20-updated",
			});
			const upd = await fetch(`${first.url}/api/v1/towers/${towerId}/flights/${savedEarlier.id}`, {
				method: "PUT",
				headers: { ...first.auth, "content-type": "application/json" },
				body: JSON.stringify(fEarlierUpdated),
			});
			expect(upd.status).toBe(200);
			const savedEarlierUpdated = (await upd.json()) as FlightRecord;
			await sse.nextEvent();

			// Ordered by launched ASC, callsign ASC, id ASC: heron-20 (1000), condor-15 (2000), falcon-10 (2000).
			const listed = await fetch(`${first.url}/api/v1/towers/${towerId}/flights`, { headers: first.auth });
			expect(listed.status).toBe(200);
			expect(((await listed.json()) as FlightListResponse).flights).toEqual([savedEarlierUpdated, savedTie, savedLater]);

			// Delete flight emits removed: true; deleting again returns 404.
			const del = await fetch(`${first.url}/api/v1/towers/${towerId}/flights/${savedEarlier.id}`, {
				method: "DELETE",
				headers: first.auth,
			});
			expect(del.status).toBe(204);
			const evDel = await sse.nextEvent();
			expect(evDel.event).toBe("flight_updated");
			expect(evDel.data?.data).toEqual({ tower_id: towerId, flight_id: savedEarlier.id, callsign: "heron-20", removed: true });

			const delAgain = await fetch(`${first.url}/api/v1/towers/${towerId}/flights/${savedEarlier.id}`, {
				method: "DELETE",
				headers: first.auth,
			});
			expect(delAgain.status).toBe(409);
		} finally {
			sse.close();
		}

		// Survives SIGKILL and restart, and persisted flight_updated events replay from SQLite.
		first.proc.kill("SIGKILL");
		await first.proc.exited;
		const second = await startServer(home);
		const after = await fetch(`${second.url}/api/v1/towers/${towerId}/flights`, { headers: second.auth });
		expect(after.status).toBe(200);
		expect(((await after.json()) as FlightListResponse).flights.map((f) => f.callsign)).toEqual(["condor-15", "falcon-10"]);

		const replay = await openSse(`${second.url}/api/v1/events?tower_id=${towerId}&scope=flight_updated`, {
			...second.auth,
			"Last-Event-ID": "0",
		});
		try {
			const replayed = [];
			for (let i = 0; i < 5; i++) replayed.push((await replay.nextEvent()).data?.data);
			expect(replayed).toEqual([
				{ tower_id: towerId, flight_id: savedLater.id, callsign: "falcon-10", removed: false },
				{ tower_id: towerId, flight_id: savedEarlier.id, callsign: "heron-20", removed: false },
				{ tower_id: towerId, flight_id: savedTie.id, callsign: "condor-15", removed: false },
				{ tower_id: towerId, flight_id: savedEarlier.id, callsign: "heron-20", removed: false },
				{ tower_id: towerId, flight_id: savedEarlier.id, callsign: "heron-20", removed: true },
			]);
		} finally {
			replay.close();
		}
	});

	test("flight validation rejects bad IDs, product words, path/body mismatch, blank fields, and missing tower", async () => {
		const home = mkHome();
		const { url, auth } = await startServer(home);
		const { id: towerId } = await createTower(url, auth);

		const badCases: [string, Record<string, unknown>][] = [
			["product word 'tower'", sampleFlight("tower")],
			["product word 'flight'", sampleFlight("flight")],
			["uppercase letter", sampleFlight("Falcon-10")],
			["underscore in id", sampleFlight("falcon_10")],
			["starts with digit", sampleFlight("9falcon")],
			["too long (>24 chars)", sampleFlight("a".repeat(25))],
			["blank title", sampleFlight("falcon-10", { title: "   " })],
			["multiline title", sampleFlight("falcon-10", { title: "line1\nline2" })],
			["title >80 chars", sampleFlight("falcon-10", { title: "x".repeat(81) })],
			["charter >8000 chars", sampleFlight("falcon-10", { charter: "x".repeat(8001) })],
			[
				"folder place repo",
				sampleFlight("falcon-10", {
					repo: { key: "folder:/tmp/f", label: "f", main: "/tmp/f", folder: true },
				}),
			],
			["blank terminal", sampleFlight("falcon-10", { terminal: "" })],
			[
				"blank copy.base",
				sampleFlight("falcon-10", {
					copy: { kind: "full", path: "/tmp/wt/f", branch: "wt/f", base: "   " },
				}),
			],
		];
		for (const [label, body] of badCases) {
			const res = await fetch(`${url}/api/v1/towers/${towerId}/flights`, {
				method: "POST",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			expect(res.status, label).toBe(400);
		}

		// Callsign in PUT/DELETE flight path is rejected with 400.
		expect(
			(
				await fetch(`${url}/api/v1/towers/${towerId}/flights/falcon-10`, {
					method: "PUT",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify(sampleFlight("falcon-10")),
				})
			).status,
		).toBe(400);

		expect((await fetch(`${url}/api/v1/towers/missing/flights`, { headers: auth })).status).toBe(404);
		expect(
			(
				await fetch(`${url}/api/v1/towers/missing/flights`, {
					method: "POST",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify(sampleFlight("falcon-10")),
				})
			).status,
		).toBe(404);
	});

	test("flight upsert and delete enforce expected_terminal compare-and-swap", async () => {
		const home = mkHome();
		const { url, auth } = await startServer(home);
		const { id: towerId } = await createTower(url, auth);

		const postFlight = (record: { callsign: string } & Record<string, unknown>) =>
			fetch(`${url}/api/v1/towers/${towerId}/flights`, {
				method: "POST",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(record),
			});
		const putFlight = (flightId: string, record: { callsign: string } & Record<string, unknown>, expected?: string) => {
			const qs = expected !== undefined ? `?expected_terminal=${encodeURIComponent(expected)}` : "";
			return fetch(`${url}/api/v1/towers/${towerId}/flights/${flightId}${qs}`, {
				method: "PUT",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(record),
			});
		};
		const delFlight = (id: string, expected?: string) => {
			const qs = expected !== undefined ? `?expected_terminal=${encodeURIComponent(expected)}` : "";
			return fetch(`${url}/api/v1/towers/${towerId}/flights/${id}${qs}`, { method: "DELETE", headers: auth });
		};

		const missingId = "fl_0000000000000001";
		// Blank expected_terminal is rejected with 400.
		expect((await putFlight(missingId, sampleFlight("falcon-10", { terminal: "p1" }), "   ")).status).toBe(400);
		expect((await delFlight(missingId, "")).status).toBe(400);

		// Updating a non-existent flight fails with 404.
		expect((await putFlight(missingId, sampleFlight("falcon-10", { terminal: "p1" }), "p1")).status).toBe(404);

		// Two concurrent creates of the same callsign: exactly one wins, the other gets 409.
		const [r1, r2] = await Promise.all([
			postFlight(sampleFlight("falcon-10", { terminal: "p1" })),
			postFlight(sampleFlight("falcon-10", { terminal: "p2" })),
		]);
		expect([r1.status, r2.status].sort()).toEqual([201, 409]);
		const winnerRes = r1.status === 201 ? r1 : r2;
		const winnerFlight = (await winnerRes.json()) as FlightRecord;
		const winner = r1.status === 201 ? "p1" : "p2";
		const loser = winner === "p1" ? "p2" : "p1";

		// Updating with wrong expected_terminal gets 409; matching expected_terminal succeeds.
		expect((await putFlight(winnerFlight.id, sampleFlight("falcon-10", { terminal: "p3" }), loser)).status).toBe(409);
		expect((await putFlight(winnerFlight.id, sampleFlight("falcon-10", { terminal: "p3" }), winner)).status).toBe(200);

		// Deleting with stale expected_terminal or 'none' gets 409 and keeps the restarted record.
		expect((await delFlight(winnerFlight.id, winner)).status).toBe(409);
		expect((await delFlight(winnerFlight.id, "none")).status).toBe(409);
		const kept = (await (await fetch(`${url}/api/v1/towers/${towerId}/flights`, { headers: auth })).json()) as {
			flights: FlightRecord[];
		};
		expect(kept.flights.map(f => f.terminal)).toEqual(["p3"]);

		// Deleting with matching expected_terminal succeeds; deleting again returns 409 (closed).
		expect((await delFlight(winnerFlight.id, "p3")).status).toBe(204);
		expect((await delFlight(winnerFlight.id, "p3")).status).toBe(409);
	});
});

describe("agents sessions endpoints", () => {
	test("sessions enforce newest-first order, re-register preservation, literal prefix matching, terminal-matched PATCH, and forget", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const { url, auth } = first;
		const { id: towerId } = await createTower(url, auth);

		const register = async (key: string, terminal: string, run_id?: string) => {
			const res = await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
				method: "POST",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify({ key, terminal, ...(run_id ? { run_id } : {}) }),
			});
			expect(res.status).toBe(201);
			return (await res.json()) as SessionRecord;
		};

		await putTestFlight(url, auth, towerId, "fix-build", { terminal: "s1" });
		await putTestFlight(url, auth, towerId, "fixxbuild", { terminal: "s5" });
		const s1 = await register(`${towerId}/fix-build@s1`, "s1", "r1");
		await register(`${towerId}/fixxbuild@s5`, "s5", "r5");
		await register(`${towerId}/fix-build@s2`, "s2", "r2");

		// PATCH updates worktree and omp_session_id independently on the live session.
		const encKey2 = encodeURIComponent(`${towerId}/fix-build@s2`);
		const p1 = await fetch(`${url}/api/v1/towers/${towerId}/sessions/${encKey2}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ terminal: "s2", worktree: "/tmp/wt-s2" }),
		});
		expect(p1.status).toBe(200);
		expect((await p1.json()) as SessionRecord).toMatchObject({
			key: `${towerId}/fix-build@s2`,
			terminal: "s2",
			worktree: "/tmp/wt-s2",
			omp_session_id: null,
		});

		const p2 = await fetch(`${url}/api/v1/towers/${towerId}/sessions/${encKey2}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ terminal: "s2", omp_session_id: "omp-2" }),
		});
		expect(p2.status).toBe(200);
		expect((await p2.json()) as SessionRecord).toMatchObject({
			key: `${towerId}/fix-build@s2`,
			terminal: "s2",
			worktree: "/tmp/wt-s2",
			omp_session_id: "omp-2",
		});

		// PATCH on an ended session ID returns 409 and does not overwrite.
		const endedPatch = await fetch(`${url}/api/v1/towers/${towerId}/sessions/${encodeURIComponent(s1.id!)}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ worktree: "/tmp/bad" }),
		});
		expect(endedPatch.status).toBe(409);

		// Re-registering the live session preserves existing fields rather than clearing them.
		const rereg = await register(`${towerId}/fix-build@s2`, "s2");
		expect(rereg).toMatchObject({ key: `${towerId}/fix-build@s2`, terminal: "s2", worktree: "/tmp/wt-s2", omp_session_id: "omp-2" });
		await register(`${towerId}/fix-build@s3`, "s3", "r3");

		// Prefix filter returns matching sessions in append-only (started_at ASC, id ASC) order.
		const filtered = await fetch(
			`${url}/api/v1/towers/${towerId}/sessions?prefix=${encodeURIComponent(`${towerId}/fix-build@`)}`,
			{ headers: auth },
		);
		expect(filtered.status).toBe(200);
		const filteredRows = ((await filtered.json()) as SessionListResponse).sessions;
		expect(filteredRows.map((s) => s.key)).toEqual([
			`${towerId}/fix-build@s1`,
			`${towerId}/fix-build@s2`,
			`${towerId}/fix-build@s3`,
		]);
		expect(filteredRows[1]).toMatchObject({ key: `${towerId}/fix-build@s2`, terminal: "s2", worktree: "/tmp/wt-s2", omp_session_id: "omp-2" });

		// DELETE /sessions is removed (405 Method Not Allowed).
		expect((await fetch(`${url}/api/v1/towers/${towerId}/sessions?prefix=${encodeURIComponent(`${towerId}/fix-build@`)}`, { method: "DELETE", headers: auth })).status).toBe(405);
		expect((await fetch(`${url}/api/v1/towers/${towerId}/sessions`, { method: "DELETE", headers: auth })).status).toBe(405);
		expect(
			(
				await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
					method: "POST",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify({ key: "   ", terminal: "s9" }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
					method: "POST",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify({ key: `${towerId}/a@s9`, terminal: "   " }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${url}/api/v1/towers/${towerId}/sessions/${encodeURIComponent(`${towerId}/fixxbuild@s5`)}`, {
					method: "PATCH",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify({ terminal: "s5", worktree: "   " }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${url}/api/v1/towers/${towerId}/sessions/${encodeURIComponent(`${towerId}/fixxbuild@s5`)}`, {
					method: "PATCH",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify({ terminal: "s5", omp_session_id: "   " }),
				})
			).status,
		).toBe(400);
		expect((await fetch(`${url}/api/v1/towers/missing/sessions`, { headers: auth })).status).toBe(404);

		// Sessions persist across SIGKILL and restart.
		first.proc.kill("SIGKILL");
		await first.proc.exited;
		const second = await startServer(home);
		const after = await fetch(`${second.url}/api/v1/towers/${towerId}/sessions`, { headers: second.auth });
		expect(after.status).toBe(200);
		expect(((await after.json()) as SessionListResponse).sessions.map((s) => s.key)).toEqual([
			`${towerId}/fix-build@s1`, `${towerId}/fixxbuild@s5`, `${towerId}/fix-build@s2`, `${towerId}/fix-build@s3`,
		]);
	});
});

type RoleCase = [string, string, string, unknown | undefined, number, number, number, number, number];

interface RoleHeaders {
	humanAuth: Record<string, string>;
	ctrl1: Record<string, string>;
	ctrl2: Record<string, string>;
	pilot1: Record<string, string>;
	pilot2: Record<string, string>;
	f1Id: string;
}

async function mintRoles(
	url: string,
	humanAuth: Record<string, string>,
	towerId: string,
	otherTowerId: string,
): Promise<RoleHeaders> {
	const f1Res = await fetch(`${url}/api/v1/towers/${towerId}/flights`, {
		method: "POST",
		headers: { ...humanAuth, "content-type": "application/json" },
		body: JSON.stringify({ ...sampleFlight("falcon-10"), terminal: "p1" }),
	});
	expect(f1Res.status).toBe(201);
	const f1 = (await f1Res.json()) as { id: string };
	const f2Res = await fetch(`${url}/api/v1/towers/${otherTowerId}/flights`, {
		method: "POST",
		headers: { ...humanAuth, "content-type": "application/json" },
		body: JSON.stringify({ ...sampleFlight("heron-20"), terminal: "p2" }),
	});
	expect(f2Res.status).toBe(201);
	const f2 = (await f2Res.json()) as { id: string };
	const ctrl1 = bearer(
		await mintToken(url, humanAuth, { role: "controller", tower_id: towerId }),
	);
	const ctrl2 = bearer(
		await mintToken(url, humanAuth, { role: "controller", tower_id: otherTowerId }),
	);
	const pilot1 = bearer(
		await mintToken(url, humanAuth, {
			role: "pilot",
			tower_id: towerId,
			flight_id: f1.id,
		}),
	);
	const pilot2 = bearer(
		await mintToken(url, humanAuth, {
			role: "pilot",
			tower_id: otherTowerId,
			flight_id: f2.id,
		}),
	);
	return { humanAuth, ctrl1, ctrl2, pilot1, pilot2, f1Id: f1.id };
}

async function assertRoleMatrix(
	url: string,
	roles: RoleHeaders,
	cases: RoleCase[],
) {
	for (const [label, method, route, body, expUnauth, expHuman, expCtrl1, expPilot1, expOther] of cases) {
		const call = (headers: Record<string, string>) =>
			fetch(`${url}${route}`, {
				method,
				headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
				body: body === undefined ? undefined : JSON.stringify(body),
			});
		expect((await call({})).status, `${label} unauth`).toBe(expUnauth);
		expect((await call(roles.humanAuth)).status, `${label} human`).toBe(expHuman);
		expect((await call(roles.ctrl1)).status, `${label} ctrl1`).toBe(expCtrl1);
		expect((await call(roles.pilot1)).status, `${label} pilot1`).toBe(expPilot1);
		expect((await call(roles.ctrl2)).status, `${label} ctrl2`).toBe(expOther);
		expect((await call(roles.pilot2)).status, `${label} pilot2`).toBe(expOther);
	}
}

describe("agents flights and sessions role matrix", () => {
	test("enforces 401 unauthenticated, 403 cross-tower, and pilot permissions on flights and sessions", async () => {
		const home = mkHome();
		const { url, auth: humanAuth } = await startServer(home);
		const { id: towerId } = await createTower(url, humanAuth);
		const { id: otherTowerId } = await createTower(url, humanAuth, "/work/repo-t2", "/tmp/t2");

		const roles = await mintRoles(url, humanAuth, towerId, otherTowerId);
		const { ctrl1, ctrl2, pilot1 } = roles;

		const f = { ...sampleFlight("falcon-10"), terminal: "p1" };
		const encKey = encodeURIComponent(`${towerId}/falcon-10@p1`);

		// Seed one flight and one session via controller 1 so GET/PATCH/DELETE hit real rows.
		const putRes = await fetch(`${url}/api/v1/towers/${towerId}/flights/${roles.f1Id}`, {
			method: "PUT",
			headers: { ...ctrl1, "content-type": "application/json" },
			body: JSON.stringify(f),
		});
		expect(putRes.status).toBe(200);
		const falcon = (await putRes.json()) as { pilot_agent_id: string };
		expect(
			(
				await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
					method: "POST",
					headers: { ...pilot1, "content-type": "application/json" },
					body: JSON.stringify({ key: `${towerId}/falcon-10@p1`, terminal: "p1" }),
				})
			).status,
		).toBe(201);

		const matrix: RoleCase[] = [
			["GET flights", "GET", `/api/v1/towers/${towerId}/flights`, undefined, 401, 200, 200, 200, 403],
			["PUT flight", "PUT", `/api/v1/towers/${towerId}/flights/${roles.f1Id}`, f, 401, 200, 200, 403, 403],
			["GET sessions", "GET", `/api/v1/towers/${towerId}/sessions`, undefined, 401, 200, 200, 200, 403],
			[
				"POST session own terminal",
				"POST",
				`/api/v1/towers/${towerId}/sessions`,
				{ key: `${towerId}/falcon-10@p1`, terminal: "p1" },
				401,
				201,
				201,
				201,
				403,
			],
			[
				"PATCH session own terminal",
				"PATCH",
				`/api/v1/towers/${towerId}/sessions/${encKey}`,
				{ terminal: "p1", worktree: "/tmp/wt" },
				401,
				200,
				200,
				200,
				403,
			],
		];

		await assertRoleMatrix(url, roles, matrix);

		// Pilot cannot register or update another terminal's session in the same tower.
		expect(
			(
				await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
					method: "POST",
					headers: { ...pilot1, "content-type": "application/json" },
					body: JSON.stringify({ key: `${towerId}/other@t9`, terminal: "t9" }),
				})
			).status,
		).toBe(403);
		expect(
			(
				await fetch(`${url}/api/v1/towers/${towerId}/sessions/${encKey}`, {
					method: "PATCH",
					headers: { ...pilot1, "content-type": "application/json" },
					body: JSON.stringify({ terminal: "t9", worktree: "/tmp/wt" }),
				})
			).status,
		).toBe(403);
		// Pilot cannot register or update another flight's session key even with its own terminal.
		expect(
			(
				await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
					method: "POST",
					headers: { ...pilot1, "content-type": "application/json" },
					body: JSON.stringify({ key: `${towerId}/heron-20@p2`, terminal: "p1" }),
				})
			).status,
		).toBe(403);
		expect(
			(
				await fetch(`${url}/api/v1/towers/${towerId}/sessions/${encodeURIComponent(`${towerId}/heron-20@p2`)}`, {
					method: "PATCH",
					headers: { ...pilot1, "content-type": "application/json" },
					body: JSON.stringify({ terminal: "p1", worktree: "/tmp/hijack" }),
				})
			).status,
		).toBe(403);

		// DELETE flight: unauth 401, pilot1 403, ctrl2 403, ctrl1 204.
		expect((await fetch(`${url}/api/v1/towers/${towerId}/flights/${roles.f1Id}`, { method: "DELETE" })).status).toBe(401);
		expect(
			(await fetch(`${url}/api/v1/towers/${towerId}/flights/${roles.f1Id}`, { method: "DELETE", headers: pilot1 })).status,
		).toBe(403);
		expect(
			(await fetch(`${url}/api/v1/towers/${towerId}/flights/${roles.f1Id}`, { method: "DELETE", headers: ctrl2 })).status,
		).toBe(403);
		expect(
			(await fetch(`${url}/api/v1/towers/${towerId}/flights/${roles.f1Id}`, { method: "DELETE", headers: ctrl1 })).status,
		).toBe(204);
	});
});

describe("agents towers, controller, and scrub-context endpoints", () => {
	test("concurrent tower updates on disjoint fields and flight mutations lose no writes and persist across restart", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const { url, auth } = first;
		const { id: towerId } = await createTower(url, auth, "/work/repo-t1", "/tmp/repo-main");

		const patch = (body: Record<string, unknown>) =>
			fetch(`${url}/api/v1/towers/${towerId}`, {
				method: "PATCH",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(body),
			});

		const ctrlRec = { terminal: "t1m0", tab: "tab-1", since: 1000, launched: 1001 };
		const repoRef = { key: "/tmp/repo-main/.git", label: "repo-main", main: "/tmp/repo-main", folder: null };
		const [rReports, rCtrl, rSpace, rRepo, rFlight] = await Promise.all([
			patch({ reports_enabled: true }),
			patch({ controller: ctrlRec }),
			patch({ space_folder: "/tmp/space-t1" }),
			patch({ repo: repoRef }),
			fetch(`${url}/api/v1/towers/${towerId}/flights`, {
				method: "POST",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(sampleFlight("falcon-10")),
			}),
		]);
		expect([rReports.status, rCtrl.status, rSpace.status, rRepo.status, rFlight.status]).toEqual([
			200, 200, 200, 200, 201,
		]);

		// Validation: blank strings, folder repo, changing repo key -> 400; missing tower -> 404.
		expect((await patch({ space_folder: "" })).status).toBe(400);
		expect((await patch({ repo: { key: "folder:/tmp/f", label: "f", main: "/tmp/f", folder: true } })).status).toBe(
			400,
		);
		expect((await patch({ repo: { key: "/tmp/other/.git", label: "other", main: "/tmp/other" } })).status).toBe(400);
		expect(
			(
				await fetch(`${url}/api/v1/towers/missing`, {
					method: "PATCH",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify({ reports_enabled: true }),
				})
			).status,
		).toBe(404);

		// Restart and verify all concurrent writes (including flight) survived.
		first.proc.kill("SIGKILL");
		await first.proc.exited;
		const second = await startServer(home);
		const got = await fetch(`${second.url}/api/v1/towers/${towerId}`, { headers: second.auth });
		expect(got.status).toBe(200);
		const tower = (await got.json()) as Tower;
		expect(tower.reports_enabled).toBe(true);
		expect(tower.controller).toMatchObject({ terminal: "t1m0", tab: "tab-1", since: 1000, launched: 1001 });
		expect(tower.space_folder).toBe("/tmp/space-t1");
		expect(tower.repo).toEqual(repoRef);
		// place_key and folder stay immutable from creation.
		expect(tower.place_key).toBe("/work/repo-t1");
		expect(tower.folder).toBe("/tmp/repo-main");
		const flightsAfter = await fetch(`${second.url}/api/v1/towers/${towerId}/flights`, { headers: second.auth });
		expect(((await flightsAfter.json()) as FlightListResponse).flights.map((f) => f.callsign)).toEqual(["falcon-10"]);
	});

	test("controller state, watch bounds, inbox, forward-only read marks, and exact condition clears", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const { url, auth } = first;
		// Create two towers for distinct places.
		const { id: towerId } = await createTower(url, auth);
		const { id: otherTowerId } = await createTower(url, auth, "/work/repo-other", "/tmp/t3");

		// Default controller state: watch_seconds=30, log_cursor=0, empty conditions.
		const initRes = await fetch(`${url}/api/v1/towers/${towerId}/controller`, { headers: auth });
		expect(initRes.status).toBe(200);
		expect((await initRes.json()) as ControllerState).toEqual({
			tower_id: towerId,
			watch_seconds: 30,
			log_cursor: 0,
			message_cursor: 0,
			conditions: [],
		});

		// Watch seconds validation (0..=86400).
		for (const badWatch of [-1, 86401]) {
			const bad = await fetch(`${url}/api/v1/towers/${towerId}/controller`, {
				method: "PATCH",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify({ watch_seconds: badWatch }),
			});
			expect(bad.status).toBe(400);
		}
		for (const okWatch of [0, 86400, 45]) {
			const setWatch = await fetch(`${url}/api/v1/towers/${towerId}/controller`, {
				method: "PATCH",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify({ watch_seconds: okWatch }),
			});
			expect(setWatch.status).toBe(200);
			expect(((await setWatch.json()) as ControllerState).watch_seconds).toBe(okWatch);
		}
		expect(
			(
				await fetch(`${url}/api/v1/towers/${towerId}`, {
					method: "PATCH",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify({ reports_enabled: true }),
				})
			).status,
		).toBe(200);
		const postJson = (p: string, body: unknown) =>
			fetch(`${url}${p}`, {
				method: "POST",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(body),
			});

		// Create two tickets and a pilot direct message so cursors are within the clamped range.
		expect(
			(await postJson("/api/v1/tickets", { place_key: "/work/repo-t1", place_label: "Repo T1", title: "T1", body: "b" })).status,
		).toBe(201);
		expect(
			(await postJson("/api/v1/tickets", { place_key: "/work/repo-t1", place_label: "Repo T1", title: "T2", body: "b" })).status,
		).toBe(201);
		const f1Id = await putTestFlight(url, auth, towerId, "f1", { terminal: "t1" });
		const pilotTokRes = await postJson("/api/v1/tokens", {
			role: "pilot",
			tower_id: towerId,
			flight_id: f1Id,
		});
		expect(pilotTokRes.status).toBe(201);
		const pilotTokData: { token_file: string } = await pilotTokRes.json();
		const pilotAuth = { authorization: `Bearer ${fs.readFileSync(pilotTokData.token_file, "utf8").trim()}` };
		await sendDirectMessage(url, pilotAuth, towerId, "controller", "Hello");
		const preInbox = (await (await fetch(`${url}/api/v1/towers/${towerId}/inbox`, { headers: auth })).json()) as ControllerInboxResponse;
		const messageId = preInbox.messages[0]!.id;
		// Per-tower isolation: advancing otherTowerId's cursor does not move towerId's cursor.
		expect((await postJson(`/api/v1/towers/${otherTowerId}/inbox/read`, { cursor: 2 })).status).toBe(200);
		expect(((await (await fetch(`${url}/api/v1/towers/${towerId}/controller`, { headers: auth })).json()) as ControllerState).log_cursor).toBe(0);
		expect(((await (await fetch(`${url}/api/v1/towers/${otherTowerId}/controller`, { headers: auth })).json()) as ControllerState).log_cursor).toBe(2);

		// Mark read advances cursors forward only.
		expect((await postJson(`/api/v1/towers/${towerId}/inbox/read`, { cursor: 2, message_cursor: messageId })).status).toBe(200);
		// Lower cursors must not move cursors backwards.
		expect((await postJson(`/api/v1/towers/${towerId}/inbox/read`, { cursor: 1, message_cursor: 0 })).status).toBe(200);

		const inboxRes = await fetch(`${url}/api/v1/towers/${towerId}/inbox`, { headers: auth });
		expect(inboxRes.status).toBe(200);
		expect((await inboxRes.json()) as ControllerInboxResponse).toEqual({
			counts: { total: 0, updates: 0, messages: 0, conditions: 0 },
			updates: [],
			messages: [],
			conditions: [],
			cursor: 2,
			message_cursor: messageId,
		});

		// Seed controller_condition_acks rows and verify cleared_conditions deletes only exact (flight_id, condition, hold_number) matches.
		const f2Id = await putTestFlight(url, auth, towerId, "f2", { terminal: "t2" });
		const f3Id = await putTestFlight(url, auth, towerId, "f3", { terminal: "t3" });
		const seedDb = new Database(path.join(home, "airport.db"));
		try {
			const ctrlId = seedDb.query<{ id: string }, [string]>("SELECT id FROM agents WHERE tower_id = ? AND kind = 'controller'").get(towerId)!.id;
			seedDb.run(
				"INSERT INTO controller_condition_acks (agent_id, flight_id, condition, hold_number) VALUES (?, ?, 'error', NULL), (?, ?, 'ended', NULL), (?, ?, 'held', 1)",
				[ctrlId, f1Id, ctrlId, f2Id, ctrlId, f3Id],
			);
		} finally {
			seedDb.close();
		}
		expect(
			(
				await postJson(`/api/v1/towers/${towerId}/inbox/read`, {
					cleared_conditions: [
						{ flight_id: f2Id, flight_terminal: "f2@t2", condition: "idle" }, // wrong condition: must stay
						{ flight_id: f1Id, flight_terminal: "f1@t1", condition: "error" }, // exact match: must delete
						{ flight_id: f3Id, flight_terminal: "f3@t3", condition: "held", hold_number: 2 }, // wrong hold_number: must stay
					],
				})
			).status,
		).toBe(200);
		const t1State: ControllerState = await (await fetch(`${url}/api/v1/towers/${towerId}/controller`, { headers: auth })).json();
		expect(t1State).toMatchObject({
			log_cursor: 2,
			message_cursor: messageId,
			conditions: [
				{ flight_id: f2Id, flight_terminal: "f2@t2", condition: "ended" },
				{ flight_id: f3Id, flight_terminal: "f3@t3", condition: "held", hold_number: 1 },
			],
		});
		expect(
			(
				await postJson(`/api/v1/towers/${towerId}/inbox/read`, {
					cleared_conditions: [{ flight_id: f3Id, flight_terminal: "f3@t3", condition: "held", hold_number: 1 }],
				})
			).status,
		).toBe(200);
		const t1AfterClear: ControllerState = await (
			await fetch(`${url}/api/v1/towers/${towerId}/controller`, { headers: auth })
		).json();
		expect(t1AfterClear.conditions).toEqual([{ flight_id: f2Id, flight_terminal: "f2@t2", condition: "ended" }]);

		// Invalid cursor, blank or missing flight_id, negative message_cursor, hold_number on non-held, and hold_number < 1 return 400.
		for (const badBody of [
			{ cursor: -1 },
			{ conditions: [{ flight_id: "   ", flight_terminal: "f1@t1", condition: "idle" }] },
			{ conditions: [{ flight_terminal: "f1@t1", condition: "idle" }] },
			{ message_cursor: -1 },
			{ conditions: [{ flight_id: f1Id, flight_terminal: "f1@t1", condition: "idle", hold_number: 1 }] },
			{ conditions: [{ flight_id: f1Id, flight_terminal: "f1@t1", condition: "held", hold_number: 0 }] },
		]) {
			expect((await postJson(`/api/v1/towers/${towerId}/inbox/read`, badBody)).status).toBe(400);
		}

		// Controller state, cursors, and condition marks persist across SIGKILL and restart.
		first.proc.kill("SIGKILL");
		await first.proc.exited;
		const second = await startServer(home);
		const t1After: ControllerState = await (
			await fetch(`${second.url}/api/v1/towers/${towerId}/controller`, { headers: second.auth })
		).json();
		expect(t1After).toEqual({
			tower_id: towerId,
			watch_seconds: 45,
			log_cursor: 2,
			message_cursor: messageId,
			conditions: [{ flight_id: f2Id, flight_terminal: "f2@t2", condition: "ended" }],
		});
		const t1InboxAfter: ControllerInboxResponse = await (
			await fetch(`${second.url}/api/v1/towers/${towerId}/inbox`, { headers: second.auth })
		).json();
		expect(t1InboxAfter).toMatchObject({ cursor: 2, message_cursor: messageId, conditions: [] });
	});

	test("scrub-context aggregates reports_enabled, deduplicated place_paths, worktrees, and flight_titles", async () => {
		const home = mkHome();
		const { url, auth } = await startServer(home);
		const { id: towerId } = await createTower(url, auth, "/work/repo-t1", "/tmp/folder-t1");

		await fetch(`${url}/api/v1/towers/${towerId}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({
				reports_enabled: true,
				space_folder: "/tmp/space-t1",
				repo: { key: "/tmp/repo-a/.git", label: "repo-a", main: "/tmp/folder-t1", folder: null },
			}),
		});
		await fetch(`${url}/api/v1/towers/${towerId}/flights`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify(
				sampleFlight("falcon-10", {
					title: "Secret Flight Title",
					repo: { key: "/tmp/repo-b/.git", label: "repo-b", main: "/tmp/repo-b", folder: null },
				}),
			),
		});
		await fetch(`${url}/api/v1/towers/${towerId}/flights`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify(
				sampleFlight("heron-20", {
					title: "Second Flight",
					repo: { key: "/tmp/repo-b/.git", label: "repo-b", main: "/tmp/repo-b", folder: null },
				}),
			),
		});
		await fetch(`${url}/api/v1/towers/${towerId}/sessions`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ key: `${towerId}/falcon-10@p1`, terminal: "p1" }),
		});
		await fetch(`${url}/api/v1/towers/${towerId}/sessions/${encodeURIComponent(`${towerId}/falcon-10@p1`)}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ terminal: "p1", worktree: "/tmp/wt/extra" }),
		});

		const res = await fetch(`${url}/api/v1/towers/${towerId}/scrub-context`, { headers: auth });
		expect(res.status).toBe(200);
		expect((await res.json()) as ScrubContextResponse).toEqual({
			reports_enabled: true,
			place_paths: ["/work/repo-t1", "/tmp/folder-t1", "/tmp/space-t1", "/tmp/repo-b"],
			worktrees: ["/tmp/wt/falcon-10", "/tmp/wt/heron-20", "/tmp/wt/extra"],
			flight_titles: ["Secret Flight Title", "Second Flight"],
			ticket_titles: [],
		});
		expect((await fetch(`${url}/api/v1/towers/missing/scrub-context`, { headers: auth })).status).toBe(404);
	});

	test("enforces role matrix on tower patch, controller endpoints, and scrub-context", async () => {
		const home = mkHome();
		const { url, auth: humanAuth } = await startServer(home);
		const { id: towerId } = await createTower(url, humanAuth, "/work/repo-same", "/tmp/t1");
		await createTower(url, humanAuth, "/work/repo-old", "/tmp/t1-old");
		const { id: otherTowerId } = await createTower(url, humanAuth, "/work/repo-other", "/tmp/t2");

		const roles = await mintRoles(url, humanAuth, towerId, otherTowerId);
		const matrix: RoleCase[] = [
			["PATCH tower space_folder", "PATCH", `/api/v1/towers/${towerId}`, { space_folder: "/tmp/updated" }, 401, 200, 200, 403, 403],
			["PATCH tower reports_enabled", "PATCH", `/api/v1/towers/${towerId}`, { reports_enabled: true }, 401, 200, 403, 403, 403],
			["GET controller", "GET", `/api/v1/towers/${towerId}/controller`, undefined, 401, 200, 200, 403, 403],
			["PATCH controller", "PATCH", `/api/v1/towers/${towerId}/controller`, { watch_seconds: 30 }, 401, 200, 200, 403, 403],
			["GET controller inbox", "GET", `/api/v1/towers/${towerId}/inbox`, undefined, 401, 200, 200, 403, 403],
			["POST inbox read", "POST", `/api/v1/towers/${towerId}/inbox/read`, { cursor: 0 }, 401, 200, 200, 403, 403],
			["GET scrub-context", "GET", `/api/v1/towers/${towerId}/scrub-context`, undefined, 401, 200, 200, 200, 403],
		];

		await assertRoleMatrix(url, roles, matrix);
	});

	test("controller inbox returns unread pilot direct messages of own tower only, never seeds message_cursor on read, and persists read marks across restart", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const { url, auth } = first;
		const { id: towerId } = await createTower(url, auth);
		const { id: otherTowerId } = await createTower(url, auth, "/work/repo-t2", "/tmp/t2");

		const mint = async (body: Record<string, string>) => {
			const res = await fetch(`${url}/api/v1/tokens`, {
				method: "POST",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			expect(res.status).toBe(201);
			const data: { token_file: string } = await res.json();
			return { authorization: `Bearer ${fs.readFileSync(data.token_file, "utf8").trim()}` };
		};
		const f1Id = await putTestFlight(url, auth, towerId, "falcon-1", { terminal: "p1" });
		const f2Id = await putTestFlight(url, auth, otherTowerId, "heron-2", { terminal: "p2" });
		const ctrl1 = await mint({ role: "controller", tower_id: towerId });
		const pilot1 = await mint({ role: "pilot", tower_id: towerId, flight_id: f1Id });
		const pilot2 = await mint({ role: "pilot", tower_id: otherTowerId, flight_id: f2Id });

		const post = (base: string, p: string, headers: Record<string, string>, body: unknown) =>
			fetch(`${base}${p}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
		const fetchInbox = async (base: string) =>
			(await (await fetch(`${base}/api/v1/towers/${towerId}/inbox`, { headers: ctrl1 })).json()) as ControllerInboxResponse;

		// Pilot1 sends before the first poll; pilot2 sends in the other tower.
		await sendDirectMessage(url, pilot1, towerId, "controller", "Need a \u202eruling");
		await sendDirectMessage(url, pilot2, otherTowerId, "controller", "Not for t1");

		// Reading inbox must NOT seed or advance message_cursor: pilotMsg1Id stays unread across polls.
		const firstRead = await fetchInbox(url);
		expect(firstRead.messages).toHaveLength(1);
		const pilotMsg1Id = firstRead.messages[0]!.id;
		for (let i = 0; i < 2; i++) {
			const inbox = await fetchInbox(url);
			expect(inbox.messages.map(m => m.id)).toEqual([pilotMsg1Id]);
			expect(inbox.messages[0]!.text).toBe("Need a \ufffdruling");
			expect(inbox.message_cursor).toBe(pilotMsg1Id);
		}

		// Marking read with message_cursor persists across server restart and does not move backwards.
		expect((await post(url, `/api/v1/towers/${towerId}/inbox/read`, ctrl1, { message_cursor: pilotMsg1Id })).status).toBe(200);
		expect((await post(url, `/api/v1/towers/${towerId}/inbox/read`, ctrl1, { message_cursor: 0 })).status).toBe(200);

		first.proc.kill("SIGKILL");
		await first.proc.exited;
		const second = await startServer(home);
		const afterRestart = await fetchInbox(second.url);
		expect(afterRestart.messages).toEqual([]);
		expect(afterRestart.message_cursor).toBe(pilotMsg1Id);

		// A new message from the first tower’s pilot shows up after the persisted cursor.
		await sendDirectMessage(second.url, pilot1, towerId, "controller", "Follow-up");
		const afterMsg2 = await fetchInbox(second.url);
		expect(afterMsg2.messages.map(m => m.text)).toEqual(["Follow-up"]);
		expect(afterMsg2.messages[0]!.id).toBeGreaterThan(pilotMsg1Id);
		expect(afterMsg2.message_cursor).toBe(afterMsg2.messages[0]!.id);
	});
});
