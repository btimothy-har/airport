import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";

type FlightRecord = components["schemas"]["FlightRecord"];
type FlightListResponse = components["schemas"]["FlightListResponse"];
type SessionRecord = components["schemas"]["SessionRecord"];
type SessionListResponse = components["schemas"]["SessionListResponse"];
type ServerEvent = components["schemas"]["ServerEvent"];
type MintTokenResponse = components["schemas"]["MintTokenResponse"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../target/debug/airport");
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
		env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_BIND: "127.0.0.1:0" },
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
		body: JSON.stringify({ id, place_key: `repo-${id}`, place_path: `/tmp/${id}` }),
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
		copy: { path: `/tmp/wt/${id}`, branch: `wt/${id}`, base: "refs/remotes/origin/main", custom: null },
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
			const f2 = sampleFlight("heron-20", { launched: 2000, effort: "hi" });
			const f1 = sampleFlight("falcon-10", { launched: 1000, effort: "lo" });

			const put2 = await fetch(`${first.url}/api/v1/towers/t1/flights/heron-20`, {
				method: "PUT",
				headers: { ...first.auth, "content-type": "application/json" },
				body: JSON.stringify(f2),
			});
			expect(put2.status).toBe(200);
			expect((await put2.json()) as FlightRecord).toEqual(f2);
			const ev2 = await sse.nextEvent();
			expect(ev2.event).toBe("flight_updated");
			expect(ev2.data?.data).toEqual({ tower_id: "t1", flight_id: "heron-20", removed: false });

			const put1 = await fetch(`${first.url}/api/v1/towers/t1/flights/falcon-10`, {
				method: "PUT",
				headers: { ...first.auth, "content-type": "application/json" },
				body: JSON.stringify(f1),
			});
			expect(put1.status).toBe(200);
			const ev1 = await sse.nextEvent();
			expect(ev1.data?.data).toEqual({ tower_id: "t1", flight_id: "falcon-10", removed: false });

			// Update existing flight in place.
			const f1Updated = sampleFlight("falcon-10", { launched: 1000, title: "Updated title", effort: null });
			const upd = await fetch(`${first.url}/api/v1/towers/t1/flights/falcon-10`, {
				method: "PUT",
				headers: { ...first.auth, "content-type": "application/json" },
				body: JSON.stringify(f1Updated),
			});
			expect(upd.status).toBe(200);
			await sse.nextEvent();

			const listed = await fetch(`${first.url}/api/v1/towers/t1/flights`, { headers: first.auth });
			expect(listed.status).toBe(200);
			expect(((await listed.json()) as FlightListResponse).flights).toEqual([f1Updated, f2]);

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

		// Survives SIGKILL and restart.
		first.proc.kill("SIGKILL");
		await first.proc.exited;
		const second = await startServer(home);
		const after = await fetch(`${second.url}/api/v1/towers/t1/flights`, { headers: second.auth });
		expect(after.status).toBe(200);
		expect(((await after.json()) as FlightListResponse).flights.map((f) => f.id)).toEqual(["falcon-10"]);
	});

	test("flight validation rejects bad IDs, product words, path/body mismatch, blank fields, and missing tower", async () => {
		const home = mkHome();
		const { url, auth } = await startServer(home);
		await createTower(url, auth, "t1");

		const badCases: [string, string, FlightRecord][] = [
			["product word 'tower'", "tower", sampleFlight("tower")],
			["product word 'flight'", "flight", sampleFlight("flight")],
			["uppercase letter", "Falcon-10", sampleFlight("Falcon-10")],
			["starts with digit", "9falcon", sampleFlight("9falcon")],
			["too long (>24 chars)", "a".repeat(25), sampleFlight("a".repeat(25))],
			["path/body id mismatch", "falcon-10", sampleFlight("heron-20")],
			["blank title", "falcon-10", sampleFlight("falcon-10", { title: "   " })],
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
});

describe("agents sessions endpoints", () => {
	test("sessions enforce newest-first order, re-register reset, literal prefix matching, terminal-matched PATCH, and forget", async () => {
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
		expect((await p1.json()) as SessionRecord).toEqual({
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
		expect((await p2.json()) as SessionRecord).toEqual({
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

		// Set fields on s1, then re-register s1 to verify fields clear and s1 moves to the front.
		const encKey1 = encodeURIComponent("t1/fix_build@s1");
		const setS1 = await fetch(`${url}/api/v1/towers/t1/sessions/${encKey1}`, {
			method: "PATCH",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({ terminal: "s1", worktree: "/tmp/wt-s1", omp_session_id: "omp-1" }),
		});
		expect(setS1.status).toBe(200);
		const rereg = await register("t1/fix_build@s1", "s1");
		expect(rereg).toEqual({ key: "t1/fix_build@s1", terminal: "s1", worktree: null, omp_session_id: null });

		// Literal `_` prefix does not match `fixXbuild`.
		const filtered = await fetch(
			`${url}/api/v1/towers/t1/sessions?prefix=${encodeURIComponent("t1/fix_build@")}`,
			{ headers: auth },
		);
		expect(filtered.status).toBe(200);
		const filteredRows = ((await filtered.json()) as SessionListResponse).sessions;
		expect(filteredRows.map((s) => s.key)).toEqual([
			"t1/fix_build@s1",
			"t1/fix_build@s3",
			"t1/fix_build@s2",
		]);
		expect(filteredRows[0]).toEqual({ key: "t1/fix_build@s1", terminal: "s1", worktree: null, omp_session_id: null });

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
				await fetch(`${url}/api/v1/towers/t1/sessions/${encodeURIComponent("t1/fixXbuild@s5")}`, {
					method: "PATCH",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify({ terminal: "s5", worktree: "   " }),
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

describe("agents flights and sessions role matrix", () => {
	test("enforces 401 unauthenticated, 403 cross-tower, and pilot permissions on flights and sessions", async () => {
		const home = mkHome();
		const { url, auth: humanAuth } = await startServer(home);
		await createTower(url, humanAuth, "t1");
		await createTower(url, humanAuth, "t2");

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

		type Case = [string, string, string, unknown | undefined, number, number, number, number, number];
		// [label, method, path, body, unauth, human, ctrl1, pilot1, otherTower(ctrl2/pilot2)]
		const matrix: Case[] = [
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

		for (const [label, method, route, body, expUnauth, expHuman, expCtrl1, expPilot1, expOther] of matrix) {
			const call = (headers: Record<string, string>) =>
				fetch(`${url}${route}`, {
					method,
					headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
					body: body === undefined ? undefined : JSON.stringify(body),
				});
			expect((await call({})).status, `${label} unauth`).toBe(expUnauth);
			expect((await call(humanAuth)).status, `${label} human`).toBe(expHuman);
			expect((await call(ctrl1)).status, `${label} ctrl1`).toBe(expCtrl1);
			expect((await call(pilot1)).status, `${label} pilot1`).toBe(expPilot1);
			expect((await call(ctrl2)).status, `${label} ctrl2`).toBe(expOther);
			expect((await call(pilot2)).status, `${label} pilot2`).toBe(expOther);
		}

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
