import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";

type Tower = components["schemas"]["Tower"];
type FlightRecord = components["schemas"]["FlightRecord"];
type FlightListResponse = components["schemas"]["FlightListResponse"];
type SessionRecord = components["schemas"]["SessionRecord"];
type SessionListResponse = components["schemas"]["SessionListResponse"];
type ControllerState = components["schemas"]["ControllerState"];
type ControllerNewsResponse = components["schemas"]["ControllerNewsResponse"];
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
		env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_ADMIN_TOKEN_FILE: path.join(home, "human-token"), AIRPORT_BIND: "127.0.0.1:0" },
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

async function createTower(url: string, auth: Record<string, string>, id: string) {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({ id, place_key: `/work/repo-${id}`, place_path: `/tmp/${id}` }),
	});
	expect(res.status).toBe(201);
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

function sampleFlight(id: string, overrides: Partial<FlightRecord> = {}): FlightRecord {
	return {
		id,
		title: `Work on ${id}`,
		charter: `Charter for ${id}`,
		repo: { key: "/tmp/repo-a/.git", label: "repo-a", main: "/tmp/repo-a", folder: null },
		effort: "med",
		terminal: `term-${id}`,
		launched: 1700000000000,
		copy: { kind: "full", path: `/tmp/wt/${id}`, branch: `wt/${id}`, base: "refs/remotes/origin/main", custom: null },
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
		await createTower(first.url, first.auth, "t1");

		const sse = await openSse(`${first.url}/api/v1/events?tower_id=t1&scope=flight_updated`, first.auth);
		try {
			const fLater = sampleFlight("falcon-10", { launched: 2000, effort: "hi" });
			const fEarlier = sampleFlight("heron-20", { launched: 1000, effort: "lo" });
			const fTie = sampleFlight("condor-15", { launched: 2000, effort: "med" });

			const putLater = await fetch(`${first.url}/api/v1/towers/t1/flights/falcon-10`, {
				method: "PUT",
				headers: { ...first.auth, "content-type": "application/json" },
				body: JSON.stringify(fLater),
			});
			expect(putLater.status).toBe(200);
			const evLater = await sse.nextEvent();
			expect(evLater.event).toBe("flight_updated");
			expect(evLater.data?.data).toEqual({ tower_id: "t1", flight_id: "falcon-10", removed: false });

			const putEarlier = await fetch(`${first.url}/api/v1/towers/t1/flights/heron-20`, {
				method: "PUT",
				headers: { ...first.auth, "content-type": "application/json" },
				body: JSON.stringify(fEarlier),
			});
			expect(putEarlier.status).toBe(200);
			const evEarlier = await sse.nextEvent();
			expect(evEarlier.data?.data).toEqual({ tower_id: "t1", flight_id: "heron-20", removed: false });

			const putTie = await fetch(`${first.url}/api/v1/towers/t1/flights/condor-15`, {
				method: "PUT",
				headers: { ...first.auth, "content-type": "application/json" },
				body: JSON.stringify(fTie),
			});
			expect(putTie.status).toBe(200);
			await sse.nextEvent();

			// Update existing flight in place.
			const fEarlierUpdated = sampleFlight("heron-20", {
				launched: 1000,
				title: "Updated title",
				effort: null,
			});
			const upd = await fetch(`${first.url}/api/v1/towers/t1/flights/heron-20`, {
				method: "PUT",
				headers: { ...first.auth, "content-type": "application/json" },
				body: JSON.stringify(fEarlierUpdated),
			});
			expect(upd.status).toBe(200);
			await sse.nextEvent();

			// Ordered by launched ASC, id ASC: heron-20 (1000), condor-15 (2000), falcon-10 (2000).
			const listed = await fetch(`${first.url}/api/v1/towers/t1/flights`, { headers: first.auth });
			expect(listed.status).toBe(200);
			expect(((await listed.json()) as FlightListResponse).flights).toEqual([fEarlierUpdated, fTie, fLater]);

			// Delete flight emits removed: true; deleting again returns 404.
			const del = await fetch(`${first.url}/api/v1/towers/t1/flights/heron-20`, {
				method: "DELETE",
				headers: first.auth,
			});
			expect(del.status).toBe(204);
			const evDel = await sse.nextEvent();
			expect(evDel.event).toBe("flight_updated");
			expect(evDel.data?.data).toEqual({ tower_id: "t1", flight_id: "heron-20", removed: true });

			const delAgain = await fetch(`${first.url}/api/v1/towers/t1/flights/heron-20`, {
				method: "DELETE",
				headers: first.auth,
			});
			expect(delAgain.status).toBe(404);
		} finally {
			sse.close();
		}

		// Survives SIGKILL and restart, and persisted flight_updated events replay from SQLite.
		first.proc.kill("SIGKILL");
		await first.proc.exited;
		const second = await startServer(home);
		const after = await fetch(`${second.url}/api/v1/towers/t1/flights`, { headers: second.auth });
		expect(after.status).toBe(200);
		expect(((await after.json()) as FlightListResponse).flights.map((f) => f.id)).toEqual([
			"condor-15",
			"falcon-10",
		]);

		const replay = await openSse(`${second.url}/api/v1/events?tower_id=t1&scope=flight_updated`, {
			...second.auth,
			"Last-Event-ID": "0",
		});
		try {
			const replayed = [];
			for (let i = 0; i < 5; i++) replayed.push((await replay.nextEvent()).data?.data);
			expect(replayed).toEqual([
				{ tower_id: "t1", flight_id: "falcon-10", removed: false },
				{ tower_id: "t1", flight_id: "heron-20", removed: false },
				{ tower_id: "t1", flight_id: "condor-15", removed: false },
				{ tower_id: "t1", flight_id: "heron-20", removed: false },
				{ tower_id: "t1", flight_id: "heron-20", removed: true },
			]);
		} finally {
			replay.close();
		}
	});

	test("flight validation rejects bad IDs, product words, path/body mismatch, blank fields, and missing tower", async () => {
		const home = mkHome();
		const { url, auth } = await startServer(home);
		await createTower(url, auth, "t1");

		const badCases: [string, string, FlightRecord][] = [
			["product word 'tower'", "tower", sampleFlight("tower")],
			["product word 'flight'", "flight", sampleFlight("flight")],
			["uppercase letter", "Falcon-10", sampleFlight("Falcon-10")],
			["underscore in id", "falcon_10", sampleFlight("falcon_10")],
			["starts with digit", "9falcon", sampleFlight("9falcon")],
			["too long (>24 chars)", "a".repeat(25), sampleFlight("a".repeat(25))],
			["path/body id mismatch", "falcon-10", sampleFlight("heron-20")],
			["blank title", "falcon-10", sampleFlight("falcon-10", { title: "   " })],
			["multiline title", "falcon-10", sampleFlight("falcon-10", { title: "line1\nline2" })],
			["title >80 chars", "falcon-10", sampleFlight("falcon-10", { title: "x".repeat(81) })],
			["charter >8000 chars", "falcon-10", sampleFlight("falcon-10", { charter: "x".repeat(8001) })],
			[
				"folder place repo",
				"falcon-10",
				sampleFlight("falcon-10", {
					repo: { key: "folder:/tmp/f", label: "f", main: "/tmp/f", folder: true },
				}),
			],
			["blank terminal", "falcon-10", sampleFlight("falcon-10", { terminal: "" })],
			[
				"blank copy.base",
				"falcon-10",
				sampleFlight("falcon-10", {
					copy: { path: "/tmp/wt/f", branch: "wt/f", base: "   ", custom: null },
				}),
			],
		];
		for (const [label, pathId, body] of badCases) {
			const res = await fetch(`${url}/api/v1/towers/t1/flights/${pathId}`, {
				method: "PUT",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
			expect(res.status, label).toBe(400);
		}

		expect((await fetch(`${url}/api/v1/towers/missing/flights`, { headers: auth })).status).toBe(404);
		expect(
			(
				await fetch(`${url}/api/v1/towers/missing/flights/falcon-10`, {
					method: "PUT",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify(sampleFlight("falcon-10")),
				})
			).status,
		).toBe(404);
	});

	test("flight upsert and delete enforce expected_terminal compare-and-swap", async () => {
		const home = mkHome();
		const { url, auth } = await startServer(home);
		await createTower(url, auth, "t1");

		const putFlight = (record: FlightRecord, expected?: string) => {
			const qs = expected !== undefined ? `?expected_terminal=${encodeURIComponent(expected)}` : "";
			return fetch(`${url}/api/v1/towers/t1/flights/${record.id}${qs}`, {
				method: "PUT",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(record),
			});
		};
		const delFlight = (id: string, expected?: string) => {
			const qs = expected !== undefined ? `?expected_terminal=${encodeURIComponent(expected)}` : "";
			return fetch(`${url}/api/v1/towers/t1/flights/${id}${qs}`, { method: "DELETE", headers: auth });
		};

		// Blank expected_terminal is rejected with 400.
		expect((await putFlight(sampleFlight("falcon-10", { terminal: "p1" }), "   ")).status).toBe(400);
		expect((await delFlight("falcon-10", "")).status).toBe(400);

		// Updating a non-existent flight while expecting a terminal fails with 409.
		expect((await putFlight(sampleFlight("falcon-10", { terminal: "p1" }), "p1")).status).toBe(409);

		// Two concurrent creates with expected_terminal=none: exactly one wins, the other gets 409.
		const [r1, r2] = await Promise.all([
			putFlight(sampleFlight("falcon-10", { terminal: "p1" }), "none"),
			putFlight(sampleFlight("falcon-10", { terminal: "p2" }), "none"),
		]);
		expect([r1.status, r2.status].sort()).toEqual([200, 409]);
		const winner = r1.status === 200 ? "p1" : "p2";
		const loser = winner === "p1" ? "p2" : "p1";

		// Updating with wrong expected_terminal gets 409; matching expected_terminal succeeds.
		expect((await putFlight(sampleFlight("falcon-10", { terminal: "p3" }), loser)).status).toBe(409);
		expect((await putFlight(sampleFlight("falcon-10", { terminal: "p3" }), winner)).status).toBe(200);

		// Deleting with stale expected_terminal or 'none' gets 409 and keeps the restarted record.
		expect((await delFlight("falcon-10", winner)).status).toBe(409);
		expect((await delFlight("falcon-10", "none")).status).toBe(409);
		const kept = (await (await fetch(`${url}/api/v1/towers/t1/flights`, { headers: auth })).json()) as {
			flights: FlightRecord[];
		};
		expect(kept.flights.map(f => f.terminal)).toEqual(["p3"]);

		// Deleting with matching expected_terminal succeeds.
		expect((await delFlight("falcon-10", "p3")).status).toBe(204);
		expect((await delFlight("falcon-10", "p3")).status).toBe(404);
	});
});

describe("agents sessions endpoints", () => {
	test("sessions enforce newest-first order, re-register preservation, literal prefix matching, terminal-matched PATCH, and forget", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const { url, auth } = first;
		await createTower(url, auth, "t1");

		const register = async (key: string, terminal: string) => {
			const res = await fetch(`${url}/api/v1/towers/t1/sessions`, {
				method: "POST",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify({ key, terminal }),
			});
			expect(res.status).toBe(201);
			return (await res.json()) as SessionRecord;
		};

		await register("t1/fix_build@s1", "s1");
		await register("t1/fixXbuild@s5", "s5");
		await register("t1/fix_build@s2", "s2");
		await register("t1/fix_build@s3", "s3");

		// PATCH updates worktree and omp_session_id independently when terminal matches.
		const encKey2 = encodeURIComponent("t1/fix_build@s2");
		const p1 = await fetch(`${url}/api/v1/towers/t1/sessions/${encKey2}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ terminal: "s2", worktree: "/tmp/wt-s2" }),
		});
		expect(p1.status).toBe(200);
		expect((await p1.json()) as SessionRecord).toMatchObject({
			key: "t1/fix_build@s2",
			terminal: "s2",
			worktree: "/tmp/wt-s2",
			omp_session_id: null,
		});

		const p2 = await fetch(`${url}/api/v1/towers/t1/sessions/${encKey2}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ terminal: "s2", omp_session_id: "omp-2" }),
		});
		expect(p2.status).toBe(200);
		expect((await p2.json()) as SessionRecord).toMatchObject({
			key: "t1/fix_build@s2",
			terminal: "s2",
			worktree: "/tmp/wt-s2",
			omp_session_id: "omp-2",
		});

		// Wrong terminal returns 404 and does not overwrite.
		const wrongTerm = await fetch(`${url}/api/v1/towers/t1/sessions/${encKey2}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ terminal: "other", worktree: "/tmp/bad" }),
		});
		expect(wrongTerm.status).toBe(404);

		// Set fields on s1, then re-register s1 to verify fields are preserved rather than cleared.
		const encKey1 = encodeURIComponent("t1/fix_build@s1");
		const setS1 = await fetch(`${url}/api/v1/towers/t1/sessions/${encKey1}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ terminal: "s1", worktree: "/tmp/wt-s1", omp_session_id: "omp-1" }),
		});
		expect(setS1.status).toBe(200);
		const rereg = await register("t1/fix_build@s1", "s1");
		expect(rereg).toMatchObject({ key: "t1/fix_build@s1", terminal: "s1", worktree: "/tmp/wt-s1", omp_session_id: "omp-1" });

		// Literal `_` prefix does not match `fixXbuild`.
		const filtered = await fetch(
			`${url}/api/v1/towers/t1/sessions?prefix=${encodeURIComponent("t1/fix_build@")}`,
			{ headers: auth },
		);
		expect(filtered.status).toBe(200);
		const filteredRows = ((await filtered.json()) as SessionListResponse).sessions;
		expect(filteredRows.map((s) => s.key)).toEqual([
			"t1/fix_build@s3",
			"t1/fix_build@s2",
			"t1/fix_build@s1",
		]);
		expect(filteredRows[2]).toMatchObject({ key: "t1/fix_build@s1", terminal: "s1", worktree: "/tmp/wt-s1", omp_session_id: "omp-1" });

		// Forget removes only matching literal prefix.
		const forgot = await fetch(
			`${url}/api/v1/towers/t1/sessions?prefix=${encodeURIComponent("t1/fix_build@")}`,
			{ method: "DELETE", headers: auth },
		);
		expect(forgot.status).toBe(204);

		const remaining = await fetch(`${url}/api/v1/towers/t1/sessions`, { headers: auth });
		expect(remaining.status).toBe(200);
		expect(((await remaining.json()) as SessionListResponse).sessions.map((s) => s.key)).toEqual([
			"t1/fixXbuild@s5",
		]);

		// Validation and not-found guards: missing prefix, blank register/update fields, missing tower.
		expect((await fetch(`${url}/api/v1/towers/t1/sessions`, { method: "DELETE", headers: auth })).status).toBe(400);
		expect(
			(
				await fetch(`${url}/api/v1/towers/t1/sessions`, {
					method: "POST",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify({ key: "   ", terminal: "s9" }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${url}/api/v1/towers/t1/sessions`, {
					method: "POST",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify({ key: "t1/a@s9", terminal: "   " }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${url}/api/v1/towers/t1/sessions/${encodeURIComponent("t1/fixXbuild@s5")}`, {
					method: "PATCH",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify({ terminal: "s5", worktree: "   " }),
				})
			).status,
		).toBe(400);
		expect(
			(
				await fetch(`${url}/api/v1/towers/t1/sessions/${encodeURIComponent("t1/fixXbuild@s5")}`, {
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
		const after = await fetch(`${second.url}/api/v1/towers/t1/sessions`, { headers: second.auth });
		expect(after.status).toBe(200);
		expect(((await after.json()) as SessionListResponse).sessions.map((s) => s.key)).toEqual([
			"t1/fixXbuild@s5",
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
}

async function mintRoles(url: string, humanAuth: Record<string, string>): Promise<RoleHeaders> {
	const ctrl1 = bearer(
		await mintToken(url, humanAuth, { role: "controller", tower_id: "t1", terminal_key: "c1" }),
	);
	const ctrl2 = bearer(
		await mintToken(url, humanAuth, { role: "controller", tower_id: "t2", terminal_key: "c2" }),
	);
	const pilot1 = bearer(
		await mintToken(url, humanAuth, {
			role: "pilot",
			tower_id: "t1",
			flight_id: "falcon-10",
			terminal_key: "p1",
		}),
	);
	const pilot2 = bearer(
		await mintToken(url, humanAuth, {
			role: "pilot",
			tower_id: "t2",
			flight_id: "heron-20",
			terminal_key: "p2",
		}),
	);
	return { humanAuth, ctrl1, ctrl2, pilot1, pilot2 };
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
		await createTower(url, humanAuth, "t1");
		await createTower(url, humanAuth, "t2");

		const roles = await mintRoles(url, humanAuth);
		const { ctrl1, ctrl2, pilot1 } = roles;

		const f = sampleFlight("falcon-10");
		const encKey = encodeURIComponent("t1/falcon-10@p1");

		// Seed one flight and one session via controller 1 so GET/PATCH/DELETE hit real rows.
		expect(
			(
				await fetch(`${url}/api/v1/towers/t1/flights/falcon-10`, {
					method: "PUT",
					headers: { ...ctrl1, "content-type": "application/json" },
					body: JSON.stringify(f),
				})
			).status,
		).toBe(200);
		expect(
			(
				await fetch(`${url}/api/v1/towers/t1/sessions`, {
					method: "POST",
					headers: { ...pilot1, "content-type": "application/json" },
					body: JSON.stringify({ key: "t1/falcon-10@p1", terminal: "p1" }),
				})
			).status,
		).toBe(201);

		const matrix: RoleCase[] = [
			["GET flights", "GET", "/api/v1/towers/t1/flights", undefined, 401, 200, 200, 200, 403],
			["PUT flight", "PUT", "/api/v1/towers/t1/flights/falcon-10", f, 401, 200, 200, 403, 403],
			["GET sessions", "GET", "/api/v1/towers/t1/sessions", undefined, 401, 200, 200, 200, 403],
			[
				"POST session own terminal",
				"POST",
				"/api/v1/towers/t1/sessions",
				{ key: "t1/falcon-10@p1", terminal: "p1" },
				401,
				201,
				201,
				201,
				403,
			],
			[
				"PATCH session own terminal",
				"PATCH",
				`/api/v1/towers/t1/sessions/${encKey}`,
				{ terminal: "p1", worktree: "/tmp/wt" },
				401,
				200,
				200,
				200,
				403,
			],
			[
				"DELETE sessions",
				"DELETE",
				"/api/v1/towers/t1/sessions?prefix=none",
				undefined,
				401,
				204,
				204,
				403,
				403,
			],
		];

		await assertRoleMatrix(url, roles, matrix);

		// Pilot cannot register or update another terminal's session in the same tower.
		expect(
			(
				await fetch(`${url}/api/v1/towers/t1/sessions`, {
					method: "POST",
					headers: { ...pilot1, "content-type": "application/json" },
					body: JSON.stringify({ key: "t1/other@t9", terminal: "t9" }),
				})
			).status,
		).toBe(403);
		expect(
			(
				await fetch(`${url}/api/v1/towers/t1/sessions/${encKey}`, {
					method: "PATCH",
					headers: { ...pilot1, "content-type": "application/json" },
					body: JSON.stringify({ terminal: "t9", worktree: "/tmp/wt" }),
				})
			).status,
		).toBe(403);
		// Pilot cannot register or update another flight's session key even with its own terminal.
		expect(
			(
				await fetch(`${url}/api/v1/towers/t1/sessions`, {
					method: "POST",
					headers: { ...pilot1, "content-type": "application/json" },
					body: JSON.stringify({ key: "t1/heron-20@p2", terminal: "p1" }),
				})
			).status,
		).toBe(403);
		expect(
			(
				await fetch(`${url}/api/v1/towers/t1/sessions/${encodeURIComponent("t1/heron-20@p2")}`, {
					method: "PATCH",
					headers: { ...pilot1, "content-type": "application/json" },
					body: JSON.stringify({ terminal: "p1", worktree: "/tmp/hijack" }),
				})
			).status,
		).toBe(403);

		// DELETE flight: unauth 401, pilot1 403, ctrl2 403, ctrl1 204.
		expect((await fetch(`${url}/api/v1/towers/t1/flights/falcon-10`, { method: "DELETE" })).status).toBe(401);
		expect(
			(await fetch(`${url}/api/v1/towers/t1/flights/falcon-10`, { method: "DELETE", headers: pilot1 })).status,
		).toBe(403);
		expect(
			(await fetch(`${url}/api/v1/towers/t1/flights/falcon-10`, { method: "DELETE", headers: ctrl2 })).status,
		).toBe(403);
		expect(
			(await fetch(`${url}/api/v1/towers/t1/flights/falcon-10`, { method: "DELETE", headers: ctrl1 })).status,
		).toBe(204);
	});
});

describe("agents towers, controller, and scrub-context endpoints", () => {
	test("concurrent tower updates on disjoint fields and flight mutations lose no writes and persist across restart", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const { url, auth } = first;
		await createTower(url, auth, "t1");

		const patch = (body: Record<string, unknown>) =>
			fetch(`${url}/api/v1/towers/t1`, {
				method: "PATCH",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(body),
			});

		const ctrlRec = { terminal: "t1m0", tab: "tab-1", since: 1000, launched: 1001 };
		const repoRef = { key: "/tmp/repo-main/.git", label: "repo-main", main: "/tmp/repo-main", folder: null };
		const [rLabel, rReports, rCtrl, rSpace, rRepo, rFlight] = await Promise.all([
			patch({ label: "Main Tower" }),
			patch({ reports_enabled: true }),
			patch({ controller: ctrlRec }),
			patch({ space_folder: "/tmp/space-t1" }),
			patch({ repo: repoRef }),
			fetch(`${url}/api/v1/towers/t1/flights/falcon-10`, {
				method: "PUT",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(sampleFlight("falcon-10")),
			}),
		]);
		expect([rLabel.status, rReports.status, rCtrl.status, rSpace.status, rRepo.status, rFlight.status]).toEqual([
			200, 200, 200, 200, 200, 200,
		]);

		// Validation: blank strings, folder repo, changing repo key -> 400; missing tower -> 404.
		expect((await patch({ label: "   " })).status).toBe(400);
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

		// Restart and verify all concurrent writes (including order-independent repo_label/place_path and flight) survived.
		first.proc.kill("SIGKILL");
		await first.proc.exited;
		const second = await startServer(home);
		const got = await fetch(`${second.url}/api/v1/towers/t1`, { headers: second.auth });
		expect(got.status).toBe(200);
		const tower = (await got.json()) as Tower;
		expect(tower.label).toBe("Main Tower");
		expect(tower.reports_enabled).toBe(true);
		expect(tower.controller_terminal_key).toBe("t1m0");
		expect(tower.controller).toEqual(ctrlRec);
		expect(tower.space_folder).toBe("/tmp/space-t1");
		expect(tower.repo).toEqual(repoRef);
		// place_key stays immutable from creation; repo_label and place_path reflect merged repo deterministically.
		expect(tower.place_key).toBe("/work/repo-t1");
		expect(tower.repo_label).toBe("repo-main");
		expect(tower.place_path).toBe("/tmp/repo-main");
		const flightsAfter = await fetch(`${second.url}/api/v1/towers/t1/flights`, { headers: second.auth });
		expect(((await flightsAfter.json()) as FlightListResponse).flights.map((f) => f.id)).toEqual(["falcon-10"]);
	});

	test("controller state, watch bounds, news, forward-only read marks, exact condition clears, and take-up", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const { url, auth } = first;
		// Create three towers for the same place_key and one tower for a different place_key.
		for (const [id, place_key] of [
			["t1", "/work/repo-shared"],
			["t2", "/work/repo-shared"],
			["t2b", "/work/repo-shared"],
			["t3", "/work/repo-other"],
		]) {
			const res = await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify({ id, place_key, place_path: `/tmp/${id}` }),
			});
			expect(res.status).toBe(201);
		}

		// Default controller state: watch_seconds=30, log_cursor=0, empty conditions.
		const initRes = await fetch(`${url}/api/v1/towers/t1/controller`, { headers: auth });
		expect(initRes.status).toBe(200);
		expect((await initRes.json()) as ControllerState).toEqual({
			tower_id: "t1",
			watch_seconds: 30,
			log_cursor: 0,
			post_cursor: 0,
			conditions: [],
		});

		// Watch seconds validation (0..=86400).
		for (const badWatch of [-1, 86401]) {
			const bad = await fetch(`${url}/api/v1/towers/t1/controller`, {
				method: "PATCH",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify({ watch_seconds: badWatch }),
			});
			expect(bad.status).toBe(400);
		}
		for (const okWatch of [0, 86400, 45]) {
			const setWatch = await fetch(`${url}/api/v1/towers/t1/controller`, {
				method: "PATCH",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify({ watch_seconds: okWatch }),
			});
			expect(setWatch.status).toBe(200);
			expect(((await setWatch.json()) as ControllerState).watch_seconds).toBe(okWatch);
		}
		// Enable reports on t1 to verify take-up carries reports_enabled forward.
		expect(
			(
				await fetch(`${url}/api/v1/towers/t1`, {
					method: "PATCH",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify({ reports_enabled: true }),
				})
			).status,
		).toBe(200);
		// Mark read advances cursor forward only, upserts conditions, and clears only exact (flight_terminal, condition) matches.
		const read1 = await fetch(`${url}/api/v1/towers/t1/controller/read`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({
				cursor: 5,
				post_cursor: 3,
				conditions: [
					{ flight_terminal: "f1@t1", condition: "blocked" },
					{ flight_terminal: "f2@t2", condition: "ended" },
				],
			}),
		});
		expect(read1.status).toBe(204);

		// Lower cursor (2) must not move cursor backwards; mismatched cleared condition keeps row, exact match deletes it.
		const read2 = await fetch(`${url}/api/v1/towers/t1/controller/read`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({
				cursor: 2,
				conditions: [{ flight_terminal: "f1@t1", condition: "error" }],
				cleared_conditions: [
					{ flight_terminal: "f2@t2", condition: "idle" }, // wrong condition: must stay
					{ flight_terminal: "f1@t1", condition: "error" }, // exact match: must delete
				],
			}),
		});
		expect(read2.status).toBe(204);

		const newsRes = await fetch(`${url}/api/v1/towers/t1/controller/news`, { headers: auth });
		expect(newsRes.status).toBe(200);
		expect((await newsRes.json()) as ControllerNewsResponse).toEqual({
			updates: [],
			cursor: 5,
			posts: [],
			post_cursor: 3,
			conditions: [{ flight_terminal: "f2@t2", condition: "ended" }],
		});

		// Per-tower condition isolation: setting/clearing on t3 does not affect t1.
		expect(
			(
				await fetch(`${url}/api/v1/towers/t3/controller/read`, {
					method: "POST",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify({ cursor: 1, conditions: [{ flight_terminal: "f2@t2", condition: "blocked" }] }),
				})
			).status,
		).toBe(204);
		expect(
			((await (await fetch(`${url}/api/v1/towers/t1/controller`, { headers: auth })).json()) as ControllerState)
				.conditions,
		).toEqual([{ flight_terminal: "f2@t2", condition: "ended" }]);

		const postJson = (p: string, body: unknown) =>
			fetch(`${url}${p}`, {
				method: "POST",
				headers: { ...auth, "content-type": "application/json" },
				body: JSON.stringify(body),
			});

		// Invalid cursor or blank flight_terminal returns 400.
		expect((await postJson("/api/v1/towers/t1/controller/read", { cursor: -1 })).status).toBe(400);
		expect(
			(await postJson("/api/v1/towers/t1/controller/read", { cursor: 0, conditions: [{ flight_terminal: "   ", condition: "idle" }] })).status,
		).toBe(400);


		// Negative post_cursor, hold_number on non-held condition, and hold_number < 1 return 400.
		for (const badBody of [
			{ cursor: 0, post_cursor: -1 },
			{ cursor: 0, conditions: [{ flight_terminal: "f1@t1", condition: "idle", hold_number: 1 }] },
			{ cursor: 0, conditions: [{ flight_terminal: "f1@t1", condition: "held", hold_number: 0 }] },
		]) {
			expect((await postJson("/api/v1/towers/t1/controller/read", badBody)).status).toBe(400);
		}

		// Hold number round-trip: exact hold_number clears only that hold; a newer hold stays unread.
		const readNews = async () =>
			(await (await fetch(`${url}/api/v1/towers/t1/controller/news`, { headers: auth })).json()) as ControllerNewsResponse;
		expect(
			(await postJson("/api/v1/towers/t1/controller/read", {
				cursor: 5,
				conditions: [{ flight_terminal: "f3@t3", condition: "held", hold_number: 1 }],
			})).status,
		).toBe(204);
		expect(
			(await postJson("/api/v1/towers/t1/controller/read", {
				cursor: 5,
				cleared_conditions: [{ flight_terminal: "f3@t3", condition: "held", hold_number: 2 }],
			})).status,
		).toBe(204);
		expect((await readNews()).conditions).toContainEqual({
			flight_terminal: "f3@t3",
			condition: "held",
			hold_number: 1,
		});
		expect(
			(await postJson("/api/v1/towers/t1/controller/read", {
				cursor: 5,
				conditions: [{ flight_terminal: "f3@t3", condition: "held", hold_number: 2 }],
			})).status,
		).toBe(204);
		expect((await readNews()).conditions).toContainEqual({
			flight_terminal: "f3@t3",
			condition: "held",
			hold_number: 2,
		});
		expect(
			(await postJson("/api/v1/towers/t1/controller/read", {
				cursor: 5,
				cleared_conditions: [{ flight_terminal: "f3@t3", condition: "held", hold_number: 2 }],
			})).status,
		).toBe(204);
		expect((await readNews()).conditions).toEqual([{ flight_terminal: "f2@t2", condition: "ended" }]);
		// Take-up strict authorization: different place_key or missing tower -> 403; self -> 400.
		expect((await postJson("/api/v1/towers/t3/controller/take-up", { from_tower_id: "t1" })).status).toBe(403);
		expect((await postJson("/api/v1/towers/t2/controller/take-up", { from_tower_id: "missing" })).status).toBe(403);
		expect((await postJson("/api/v1/towers/t2/controller/take-up", { from_tower_id: "t2" })).status).toBe(400);

		// Valid take-up (t2 takes up from t1, same place_key): moves watch_seconds & log_cursor and sets taken_from.
		expect((await postJson("/api/v1/towers/t2/controller/take-up", { from_tower_id: "t1" })).status).toBe(204);
		const t2State = (await (
			await fetch(`${url}/api/v1/towers/t2/controller`, { headers: auth })
		).json()) as ControllerState;
		expect(t2State.watch_seconds).toBe(45);
		expect(t2State.log_cursor).toBe(5);

		const t1StateAfter = (await (
			await fetch(`${url}/api/v1/towers/t1/controller`, { headers: auth })
		).json()) as ControllerState;
		expect(t1StateAfter.watch_seconds).toBe(30);
		expect(t1StateAfter.log_cursor).toBe(0);

		const t2Tower = (await (await fetch(`${url}/api/v1/towers/t2`, { headers: auth })).json()) as Tower;
		expect(t2Tower.taken_from).toBe("t1");
		expect(t2Tower.reports_enabled).toBe(true);

		// Conflict refusals: t2 cannot take up from a different tower (t2b), and t2b cannot take up already-taken t1.
		expect((await postJson("/api/v1/towers/t2/controller/take-up", { from_tower_id: "t2b" })).status).toBe(403);
		expect((await postJson("/api/v1/towers/t2b/controller/take-up", { from_tower_id: "t1" })).status).toBe(403);

		// Controller state and conditions persist across SIGKILL and restart.
		first.proc.kill("SIGKILL");
		await first.proc.exited;
		const second = await startServer(home);
		const t2After = (await (
			await fetch(`${second.url}/api/v1/towers/t2/controller`, { headers: second.auth })
		).json()) as ControllerState;
		expect(t2After).toEqual({ tower_id: "t2", watch_seconds: 45, log_cursor: 5, post_cursor: 3, conditions: [] });
		const t1NewsAfter = (await (
			await fetch(`${second.url}/api/v1/towers/t1/controller/news`, { headers: second.auth })
		).json()) as ControllerNewsResponse;
		expect(t1NewsAfter.conditions).toEqual([{ flight_terminal: "f2@t2", condition: "ended" }]);
	});

	test("scrub-context aggregates reports_enabled, deduplicated place_paths, worktrees, and flight_titles", async () => {
		const home = mkHome();
		const { url, auth } = await startServer(home);
		await createTower(url, auth, "t1");

		await fetch(`${url}/api/v1/towers/t1`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({
				reports_enabled: true,
				folder: "/tmp/folder-t1",
				space_folder: "/tmp/space-t1",
				repo: { key: "/tmp/repo-a/.git", label: "repo-a", main: "/tmp/repo-a", folder: null },
			}),
		});
		await fetch(`${url}/api/v1/towers/t1/flights/falcon-10`, {
			method: "PUT",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify(
				sampleFlight("falcon-10", {
					title: "Secret Flight Title",
					repo: { key: "/tmp/repo-b/.git", label: "repo-b", main: "/tmp/repo-b", folder: null },
				}),
			),
		});
		await fetch(`${url}/api/v1/towers/t1/flights/heron-20`, {
			method: "PUT",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify(
				sampleFlight("heron-20", {
					title: "Second Flight",
					repo: { key: "/tmp/repo-b/.git", label: "repo-b", main: "/tmp/repo-b", folder: null },
				}),
			),
		});
		await fetch(`${url}/api/v1/towers/t1/sessions`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ key: "t1/falcon-10@p1", terminal: "p1" }),
		});
		await fetch(`${url}/api/v1/towers/t1/sessions/${encodeURIComponent("t1/falcon-10@p1")}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ terminal: "p1", worktree: "/tmp/wt/extra" }),
		});

		const res = await fetch(`${url}/api/v1/towers/t1/scrub-context`, { headers: auth });
		expect(res.status).toBe(200);
		expect((await res.json()) as ScrubContextResponse).toEqual({
			reports_enabled: true,
			place_paths: ["/work/repo-t1", "/tmp/repo-a", "/tmp/folder-t1", "/tmp/space-t1", "/tmp/repo-b"],
			worktrees: ["/tmp/wt/falcon-10", "/tmp/wt/heron-20", "/tmp/wt/extra"],
			flight_titles: ["Secret Flight Title", "Second Flight"],
			ticket_titles: [],
		});
		expect((await fetch(`${url}/api/v1/towers/missing/scrub-context`, { headers: auth })).status).toBe(404);
	});

	test("enforces role matrix on tower patch, controller endpoints, take-up, and scrub-context", async () => {
		const home = mkHome();
		const { url, auth: humanAuth } = await startServer(home);
		for (const [id, place_key] of [
			["t1", "/work/repo-same"],
			["t1-old", "/work/repo-same"],
			["t2", "/work/repo-other"],
		]) {
			const res = await fetch(`${url}/api/v1/towers`, {
				method: "POST",
				headers: { ...humanAuth, "content-type": "application/json" },
				body: JSON.stringify({ id, place_key, place_path: `/tmp/${id}` }),
			});
			expect(res.status).toBe(201);
		}

		const roles = await mintRoles(url, humanAuth);
		const matrix: RoleCase[] = [
			["PATCH tower label", "PATCH", "/api/v1/towers/t1", { label: "Updated" }, 401, 200, 200, 403, 403],
			["PATCH tower reports_enabled", "PATCH", "/api/v1/towers/t1", { reports_enabled: true }, 401, 200, 403, 403, 403],
			["GET controller", "GET", "/api/v1/towers/t1/controller", undefined, 401, 200, 200, 403, 403],
			["PATCH controller", "PATCH", "/api/v1/towers/t1/controller", { watch_seconds: 30 }, 401, 200, 200, 403, 403],
			["GET controller news", "GET", "/api/v1/towers/t1/controller/news", undefined, 401, 200, 200, 403, 403],
			["POST controller read", "POST", "/api/v1/towers/t1/controller/read", { cursor: 0 }, 401, 204, 204, 403, 403],
			[
				"POST controller take-up",
				"POST",
				"/api/v1/towers/t1/controller/take-up",
				{ from_tower_id: "t1-old" },
				401,
				204,
				204,
				403,
				403,
			],
			["GET scrub-context", "GET", "/api/v1/towers/t1/scrub-context", undefined, 401, 200, 200, 200, 403],
		];

		await assertRoleMatrix(url, roles, matrix);
	});

	test("controller news returns unread pilot board posts of own tower only, never seeds post_cursor on read, and persists read marks across restart", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const { url, auth } = first;
		await createTower(url, auth, "t1");
		await createTower(url, auth, "t2");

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
		const ctrl1 = await mint({ role: "controller", tower_id: "t1", terminal_key: "ctrl1" });
		const pilot1 = await mint({ role: "pilot", tower_id: "t1", flight_id: "falcon-1", terminal_key: "p1" });
		const pilot2 = await mint({ role: "pilot", tower_id: "t2", flight_id: "heron-2", terminal_key: "p2" });

		const post = (base: string, p: string, headers: Record<string, string>, body: unknown) =>
			fetch(`${base}${p}`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
		const fetchNews = async (base: string) =>
			(await (await fetch(`${base}/api/v1/towers/t1/controller/news`, { headers: ctrl1 })).json()) as ControllerNewsResponse;

		// Pilot of t1 posts BEFORE controller's first news poll; controller replies; pilot of t2 posts in t2.
		const t1Topic = await post(url, "/api/v1/towers/t1/message-board/topics", pilot1, {
			title: "From falcon-1",
			text: "Need a \u202eruling",
		});
		expect(t1Topic.status).toBe(201);
		const t1TopicView: { id: number; posts: { id: number }[] } = await t1Topic.json();
		const pilotPost1Id = t1TopicView.posts[0].id;

		expect((await post(url, `/api/v1/message-board/topics/${t1TopicView.id}/posts`, ctrl1, { text: "Controller reply" })).status).toBe(201);
		expect((await post(url, "/api/v1/towers/t2/message-board/topics", pilot2, { title: "Other tower", text: "Not for t1" })).status).toBe(201);

		// start_news and reading news must NOT seed or advance post_cursor: pilotPost1Id stays unread across polls.
		expect(
			(
				await fetch(`${url}/api/v1/towers/t1/controller`, {
					method: "PATCH",
					headers: { ...ctrl1, "content-type": "application/json" },
					body: JSON.stringify({ start_news: true }),
				})
			).status,
		).toBe(200);
		for (let i = 0; i < 2; i++) {
			const news = await fetchNews(url);
			expect(news.posts.map(p => p.id)).toEqual([pilotPost1Id]);
			expect(news.posts[0].text).toBe("Need a \ufffdruling");
			expect(news.post_cursor).toBe(pilotPost1Id);
		}

		// Marking read with post_cursor persists across server restart and does not move backwards.
		expect((await post(url, "/api/v1/towers/t1/controller/read", ctrl1, { cursor: 0, post_cursor: pilotPost1Id })).status).toBe(204);
		expect((await post(url, "/api/v1/towers/t1/controller/read", ctrl1, { cursor: 0, post_cursor: 0 })).status).toBe(204);

		first.proc.kill("SIGKILL");
		await first.proc.exited;
		const second = await startServer(home);
		const afterRestart = await fetchNews(second.url);
		expect(afterRestart.posts).toEqual([]);
		expect(afterRestart.post_cursor).toBe(pilotPost1Id);

		// A new post from t1's pilot shows up after the persisted cursor.
		const pilotPost2Res = await post(second.url, `/api/v1/message-board/topics/${t1TopicView.id}/posts`, pilot1, {
			text: "Follow-up",
		});
		expect(pilotPost2Res.status).toBe(201);
		const pilotPost2: { id: number } = await pilotPost2Res.json();
		const afterPost2 = await fetchNews(second.url);
		expect(afterPost2.posts.map(p => p.id)).toEqual([pilotPost2.id]);
		expect(afterPost2.post_cursor).toBe(pilotPost2.id);
	});
});
