import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";
import { type HerdrStandIn, startHerdrStandIn } from "../../testing/herdr-standin.ts";

interface TowerStatusResponse {
	tower_id: string;
	label: string | null;
	place_key: string;
	place_path: string;
	server_commit: string;
	controller_presence: "live" | "out_of_contact" | "ended" | null;
	place?: { folder: string; setup_command?: string | null } | null;
	flights: Array<{
		id: string;
		title: string;
		terminal: string;
		effort: string | null;
		repo: { key: string; label: string; main: string };
		copy: { kind: string; path: string; branch: string };
		presence: string | null;
		worktree: string | null;
		omp_session_id: string | null;
		activity: string | null;
		condition: string | null;
		hold_number?: number | null;
		plan: { id: number; state: string; holds: number; active_step: string | null } | null;
		holds: Array<{ id: number; title: string; state: string }>;
		assigned: Array<{ id: number; title: string; state: string; assigned_to?: string | null }>;
	}>;
	queue: {
		ready: Array<{ id: number; title: string; state: string }>;
		fresh: Array<{ id: number; title: string; state: string }>;
		done: Array<{ id: number; title: string; state: string; done_by?: string | null }>;
	};
}

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];
const aborters: AbortController[] = [];

const standIns: HerdrStandIn[] = [];

afterEach(async () => {
	while (aborters.length) aborters.pop()!.abort();
	while (procs.length) {
		const p = procs.pop()!;
		try {
			p.kill("SIGKILL");
			await p.exited;
		} catch {
			// Best-effort cleanup.
		}
	}
	while (standIns.length) await standIns.pop()!.close();
	while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

function mkHome(prefix = "airport-status-") {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

async function startServer(home: string, extraEnv: Record<string, string> = {}) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
	const proc = Bun.spawn([BIN, "serve"], {
		env: testServerEnv(home, extraEnv),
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
						const humanToken = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, humanToken, home };
					}
				} catch {
					// Not listening yet.
				}
			}
		}
		if (proc.exitCode !== null) {
			const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
			throw new Error(`airport-server exited ${proc.exitCode}: ${stderr}`);
		}
		await Bun.sleep(25);
	}
	throw new Error("airport-server did not become ready");
}

async function req<T>(url: string, token: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
	const res = await fetch(url, {
		...init,
		headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
	});
	const text = await res.text();
	return { status: res.status, body: (text ? JSON.parse(text) : undefined) as T };
}

async function createTower(baseUrl: string, humanToken: string, id: string, place_key: string) {
	expect(
		(
			await req(`${baseUrl}/api/v1/towers`, humanToken, {
				method: "POST",
				body: JSON.stringify({ id, place_key, place_path: place_key }),
			})
		).status,
	).toBe(201);
}

async function mintToken(
	baseUrl: string,
	humanToken: string,
	role: "controller" | "pilot",
	tower_id: string,
	flight_id?: string,
	terminal_key?: string,
): Promise<string> {
	const res = await req<{ token_file: string }>(`${baseUrl}/api/v1/tokens`, humanToken, {
		method: "POST",
		body: JSON.stringify({
			role,
			tower_id,
			flight_id: flight_id ?? null,
			terminal_key: terminal_key ?? (role === "controller" ? `controller:${tower_id}` : "p1"),
		}),
	});
	expect(res.status).toBe(201);
	return fs.readFileSync(res.body.token_file, "utf8").trim();
}

async function putFlight(baseUrl: string, token: string, towerId: string, id: string, terminal: string) {
	expect(
		(
			await req(`${baseUrl}/api/v1/towers/${towerId}/flights/${id}`, token, {
				method: "PUT",
				body: JSON.stringify({
					id,
					title: `flight ${id}`,
					charter: "c",
					repo: { key: "/work/p1/.git", label: "p1", main: "/work/p1", folder: null },
					effort: "med",
					terminal,
					launched: Date.now(),
					copy: { kind: "full", path: `/work/wt/${id}`, branch: `feat/${id}`, base: "refs/remotes/origin/main", custom: null },
				}),
			})
		).status,
	).toBe(200);
}

async function openSse(baseUrl: string, token: string, query: string) {
	const ac = new AbortController();
	aborters.push(ac);
	const res = await fetch(`${baseUrl}/api/v1/events${query}`, {
		headers: { Authorization: `Bearer ${token}` },
		signal: ac.signal,
	});
	expect(res.status).toBe(200);
	return { close: () => ac.abort() };
}

async function waitForPresence(
	baseUrl: string,
	token: string,
	towerId: string,
	key: string,
	expected: "live" | "out_of_contact" | "ended",
	timeoutMs = 2000,
) {
	const deadline = Date.now() + timeoutMs;
	let last: string | undefined;
	while (Date.now() < deadline) {
		const res = await req<{ sessions: Array<{ key: string; presence: string }> }>(
			`${baseUrl}/api/v1/towers/${encodeURIComponent(towerId)}/sessions`,
			token,
		);
		expect(res.status).toBe(200);
		last = res.body.sessions.find((s) => s.key === key)?.presence;
		if (last === expected) return;
		await Bun.sleep(20); // Poll subprocess HTTP state until async presence transition completes.
	}
	throw new Error(`timed out waiting for ${key} presence=${expected}; last=${String(last)}`);
}

describe("read-only tower status endpoint", () => {
	test("returns complete flights, activity, conditions, plans, holds, assigned, and queue with zero DB writes and no machine-only conditions", async () => {
		const home = mkHome();
		const standIn = await startHerdrStandIn(home, [
			{ address: "p1", state: "live", status: { state: "working" }, status_ms: Date.now() },
			{ address: "p2", state: "live" },
		]);
		standIns.push(standIn);
		const { url, humanToken } = await startServer(home, {
			AIRPORT_PRESENCE_GRACE_MS: "80",
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
		});
		await standIn.waitConnected(1);
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");
		const pilot1 = await mintToken(url, humanToken, "pilot", "t1", "f1", "p1");
		const pilot2 = await mintToken(url, humanToken, "pilot", "t1", "f2", "p2");

		// Configure place settings so we can verify place inclusion/redaction.
		expect(
			(
				await req(`${url}/api/v1/places`, humanToken, {
					method: "PUT",
					body: JSON.stringify({ folder: "/work/p1", setup_command: "bin/setup" }),
				})
			).status,
		).toBe(200);
		expect(
			(
				await req(`${url}/api/v1/towers/t1`, humanToken, {
					method: "PATCH",
					body: JSON.stringify({ label: "Main Tower" }),
				})
			).status,
		).toBe(200);

		// f1: live, working, active plan, holds a claimed ticket.
		await putFlight(url, humanToken, "t1", "f1", "p1");
		await req(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r1" }),
		});
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1`, humanToken, {
			method: "PATCH",
			body: JSON.stringify({ terminal: "p1", omp_session_id: "omp-f1" }),
		});
		await openSse(url, pilot1, `?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`);
		await waitForPresence(url, humanToken, "t1", "t1/f1@p1", "live");
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/activity`, pilot1, {
			method: "POST",
			body: JSON.stringify({ activity: "working", run_id: "r1" }),
		});
		const plan = await req<{ id: number }>(`${url}/api/v1/plans`, pilot1, {
			method: "POST",
			body: JSON.stringify({
				omp_session_id: "omp-f1",
				base: "main",
				objectives: ["obj"],
				tickets: [],
				steps: [
					{ id: "build", kind: "build", goal: "g", criteria: ["ok"] },
					{ id: "review", kind: "review", goal: "r", criteria: [] },
				],
			}),
		});
		expect(plan.status).toBe(201);
		expect(
			(
				await req(`${url}/api/v1/plans/${plan.body.id}/act`, pilot1, {
					method: "POST",
					body: JSON.stringify({ by: "pilot", act: { op: "start", id: "build" } }),
				})
			).status,
		).toBe(200);

		// f2: out_of_contact (connected once, then disconnected past grace) + machine-only shared row in flight_conditions.
		await putFlight(url, humanToken, "t1", "f2", "p2");
		await req(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f2@p2", terminal: "p2", run_id: "r2" }),
		});
		const s2 = await openSse(url, pilot2, `?tower_id=t1&session_key=${encodeURIComponent("t1/f2@p2")}&run_id=r2`);
		await waitForPresence(url, humanToken, "t1", "t1/f2@p2", "live");
		s2.close();
		await waitForPresence(url, humanToken, "t1", "t1/f2@p2", "out_of_contact");
		await req(`${url}/api/v1/towers/t1/controller/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ cursor: 0, conditions: [{ flight_terminal: "f2@p2", condition: "shared" }] }),
		});

		// Tickets: claimed by f1, ready unassigned, new (fresh), and done.
		const tClaimed = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "claimed one", body: "b" }),
		});
		await req(`${url}/api/v1/tickets/${tClaimed.body.id}/updates`, ctrl, {
			method: "POST",
			body: JSON.stringify({ state: "ready", text: "r" }),
		});
		await req(`${url}/api/v1/tickets/${tClaimed.body.id}/updates`, pilot1, {
			method: "POST",
			body: JSON.stringify({ state: "claimed", text: "c" }),
		});

		const tReady = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "ready one", body: "b" }),
		});
		await req(`${url}/api/v1/tickets/${tReady.body.id}/updates`, ctrl, {
			method: "POST",
			body: JSON.stringify({ state: "ready", text: "r" }),
		});

		const tAssigned = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "assigned one", body: "b" }),
		});
		await req(`${url}/api/v1/tickets/${tAssigned.body.id}/updates`, ctrl, {
			method: "POST",
			body: JSON.stringify({ state: "ready", text: "r" }),
		});
		expect(
			(
				await req(`${url}/api/v1/tickets/${tAssigned.body.id}/assignment`, ctrl, {
					method: "PUT",
					body: JSON.stringify({ terminal_key: "p1" }),
				})
			).status,
		).toBe(200);
		const tNew = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "fresh one", body: "b" }),
		});

		const tDone = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "done one", body: "b" }),
		});
		await req(`${url}/api/v1/tickets/${tDone.body.id}/updates`, ctrl, {
			method: "POST",
			body: JSON.stringify({ state: "ready", text: "r" }),
		});
		await req(`${url}/api/v1/tickets/${tDone.body.id}/updates`, pilot1, {
			method: "POST",
			body: JSON.stringify({ state: "claimed", text: "c" }),
		});
		await req(`${url}/api/v1/tickets/${tDone.body.id}/updates`, pilot1, {
			method: "POST",
			body: JSON.stringify({ state: "done", text: "finished" }),
		});

		// Verify zero SQLite writes during GET /status.
		const db = new Database(path.join(home, "airport.db"), { readonly: true });
		const beforeVersion = db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;

		const st = await req<TowerStatusResponse>(`${url}/api/v1/towers/t1/status`, ctrl);
		expect(st.status).toBe(200);

		const afterVersion = db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
		db.close();
		expect(afterVersion).toBe(beforeVersion);

		expect(st.body.tower_id).toBe("t1");
		expect(st.body.label).toBe("Main Tower");
		expect(st.body.place_key).toBe("/work/p1");
		expect(st.body.server_commit.length).toBeGreaterThan(0);
		expect(st.body.controller_presence).toBeNull();
		expect(st.body.place?.folder).toBe("/work/p1");

		const f1 = st.body.flights.find((f) => f.id === "f1")!;
		expect(f1.effort).toBe("med");
		expect(f1.repo.label).toBe("p1");
		expect(f1.copy.branch).toBe("feat/f1");
		expect(f1.presence).toBe("live");
		expect(f1.activity).toBe("working");
		expect(f1.condition).toBeNull();
		expect(f1.omp_session_id).toBe("omp-f1");
		expect(f1.worktree).toBeNull();
		// Sibling pilot on t1 (f2) sees place omitted AND f1.plan redacted (None).
		const pilot2Status = await req<TowerStatusResponse>(`${url}/api/v1/towers/t1/status`, pilot2);
		expect(pilot2Status.status).toBe(200);
		expect(pilot2Status.body.place).toBeUndefined();
		expect(pilot2Status.body.flights.find((f) => f.id === "f1")!.plan).toBeNull();
		expect(f1.plan).toEqual({ id: plan.body.id, state: "active", holds: 0, active_step: "build" });
		expect(f1.holds.map((t) => t.id)).toEqual([tClaimed.body.id]);
		expect(f1.assigned.map((t) => t.id)).toEqual([tAssigned.body.id]);

		const f2 = st.body.flights.find((f) => f.id === "f2")!;
		expect(f2.presence).toBe("out_of_contact");
		expect(f2.condition).toBe("out_of_contact");
		expect(st.body.flights.some((f) => f.condition === "shared" || f.condition === "unplaced")).toBe(false);

		expect(st.body.queue.ready.map((t) => t.id)).toEqual([tReady.body.id, tAssigned.body.id]);
		expect(st.body.queue.fresh.map((t) => t.id)).toEqual([tNew.body.id]);
		expect(st.body.queue.done.map((t) => t.id)).toEqual([tDone.body.id]);
		expect(st.body.queue.done[0]!.done_by).toBe("t1/f1@p1");
	});

	test("status enforces tower isolation, redacts place for pilot, and inbox include_status=true embeds matching status", async () => {
		const home = mkHome("airport-status-auth-");
		const { url, humanToken } = await startServer(home);
		await createTower(url, humanToken, "t1", "/work/p1");
		await createTower(url, humanToken, "t2", "/work/p2");
		const ctrl1 = await mintToken(url, humanToken, "controller", "t1");
		const ctrl2 = await mintToken(url, humanToken, "controller", "t2");
		const pilot1 = await mintToken(url, humanToken, "pilot", "t1", "f1", "p1");
		const pilot2 = await mintToken(url, humanToken, "pilot", "t2", "f2", "p2");

		expect(
			(
				await req(`${url}/api/v1/places`, humanToken, {
					method: "PUT",
					body: JSON.stringify({ folder: "/work/p1", setup_command: "bin/setup" }),
				})
			).status,
		).toBe(200);

		// Human gets 200 with place included.
		const humanStatus = await req<TowerStatusResponse>(`${url}/api/v1/towers/t1/status`, humanToken);
		expect(humanStatus.status).toBe(200);
		expect(humanStatus.body.place?.folder).toBe("/work/p1");

		// Pilot on t1 gets 200 with place omitted; other tower callers get 403; missing tower gets 404.
		const pilotStatus = await req<TowerStatusResponse>(`${url}/api/v1/towers/t1/status`, pilot1);
		expect(pilotStatus.status).toBe(200);
		expect(pilotStatus.body.place).toBeUndefined();

		expect((await req(`${url}/api/v1/towers/t1/status`, ctrl2)).status).toBe(403);
		expect((await req(`${url}/api/v1/towers/t1/status`, pilot2)).status).toBe(403);
		expect((await req(`${url}/api/v1/towers/missing/status`, humanToken)).status).toBe(404);

		// GET /inbox omits status by default; GET /inbox?include_status=true matches GET /status.
		const inboxDefault = await req<{ status?: TowerStatusResponse }>(`${url}/api/v1/towers/t1/inbox`, ctrl1);
		expect(inboxDefault.status).toBe(200);
		expect(inboxDefault.body.status).toBeUndefined();

		const directStatus = await req<TowerStatusResponse>(`${url}/api/v1/towers/t1/status`, ctrl1);
		const inboxWithStatus = await req<{ status?: TowerStatusResponse }>(
			`${url}/api/v1/towers/t1/inbox?include_status=true`,
			ctrl1,
		);
		expect(inboxWithStatus.status).toBe(200);
		expect(inboxWithStatus.body.status).toEqual(directStatus.body);
	});

	test("controller_presence stays live on GET /towers and GET /status after PATCH /towers saves a Herdr terminal id", async () => {
		const home = mkHome("airport-ctrl-pres-");
		const { url, humanToken } = await startServer(home);
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");

		// Simulate airport open: PATCH /towers/{id} saves the Herdr tab terminal id ("t3") into controller_terminal_key.
		expect(
			(
				await req(`${url}/api/v1/towers/t1`, humanToken, {
					method: "PATCH",
					body: JSON.stringify({
						controller: { terminal: "t3", tab: "tab-1", since: 1000, launched: 1000 },
					}),
				})
			).status,
		).toBe(200);

		// Extension registers and connects SSE under its token's key "controller:t1".
		expect(
			(
				await req(`${url}/api/v1/towers/t1/sessions`, ctrl, {
					method: "POST",
					body: JSON.stringify({ key: "controller:t1", terminal: "controller:t1", run_id: "rc1" }),
				})
			).status,
		).toBe(201);
		await openSse(url, ctrl, `?tower_id=t1&session_key=${encodeURIComponent("controller:t1")}&run_id=rc1`);
		await waitForPresence(url, humanToken, "t1", "controller:t1", "live");

		const towerView = await req<{ controller_presence: string | null }>(`${url}/api/v1/towers/t1`, humanToken);
		expect(towerView.status).toBe(200);
		expect(towerView.body.controller_presence).toBe("live");

		const statusView = await req<TowerStatusResponse>(`${url}/api/v1/towers/t1/status`, ctrl);
		expect(statusView.status).toBe(200);
		expect(statusView.body.controller_presence).toBe("live");
	});

	test("tower id with SQL LIKE metacharacters (t_1 vs tx1) matches only its own held tickets", async () => {
		const home = mkHome("airport-status-like-");
		const { url, humanToken } = await startServer(home);
		await createTower(url, humanToken, "t_1", "/work/p_1");
		await createTower(url, humanToken, "tx1", "/work/px1");
		const ctrlUnder = await mintToken(url, humanToken, "controller", "t_1");
		const ctrlX = await mintToken(url, humanToken, "controller", "tx1");
		const pilotUnder = await mintToken(url, humanToken, "pilot", "t_1", "f1");
		const pilotX = await mintToken(url, humanToken, "pilot", "tx1", "f1");

		await putFlight(url, humanToken, "t_1", "f1", "p1");
		await putFlight(url, humanToken, "tx1", "f1", "p1");

		const tUnder = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p_1", place_label: "P_1", title: "under ticket", body: "b" }),
		});
		await req(`${url}/api/v1/tickets/${tUnder.body.id}/updates`, ctrlUnder, {
			method: "POST",
			body: JSON.stringify({ state: "ready", text: "r" }),
		});
		await req(`${url}/api/v1/tickets/${tUnder.body.id}/updates`, pilotUnder, {
			method: "POST",
			body: JSON.stringify({ state: "claimed", text: "c", holder: "t_1/f1@p1" }),
		});

		const tX = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/px1", place_label: "PX1", title: "x ticket", body: "b" }),
		});
		await req(`${url}/api/v1/tickets/${tX.body.id}/updates`, ctrlX, {
			method: "POST",
			body: JSON.stringify({ state: "ready", text: "r" }),
		});
		await req(`${url}/api/v1/tickets/${tX.body.id}/updates`, pilotX, {
			method: "POST",
			body: JSON.stringify({ state: "claimed", text: "c", holder: "tx1/f1@p1" }),
		});

		const st = await req<TowerStatusResponse>(`${url}/api/v1/towers/t_1/status`, ctrlUnder);
		expect(st.status).toBe(200);
		expect(st.body.flights.length).toBe(1);
		expect(st.body.flights[0]!.holds.map((t) => t.id)).toEqual([tUnder.body.id]);
		expect(st.body.flights[0]!.holds.some((t) => t.id === tX.body.id)).toBe(false);
	});
});
