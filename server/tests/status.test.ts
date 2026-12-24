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
	controller_presence: "live" | "ended" | null;
	place?: { folder: string; setup_command?: string | null } | null;
	flights: Array<{
		id: string;
		callsign: string;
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
		assigned: Array<{ id: number; title: string; state: string; assigned_to?: string | null; assigned_flight_id?: string | null }>;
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

const standIns: HerdrStandIn[] = [];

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

async function createTower(baseUrl: string, humanToken: string, place_key: string, label?: string): Promise<string> {
	const res = await req<{ id: string }>(`${baseUrl}/api/v1/towers`, humanToken, {
		method: "POST",
		body: JSON.stringify({ place_key, folder: place_key, ...(label ? { label } : {}) }),
	});
	expect(res.status).toBe(201);
	return res.body.id;
}

async function mintToken(
	baseUrl: string,
	humanToken: string,
	role: "controller" | "pilot",
	tower_id: string,
	flight_id?: string,
	terminal_key?: string,
): Promise<string> {
	let resolvedFlightId: string | null = flight_id ?? null;
	if (role === "pilot" && flight_id) {
		resolvedFlightId = await putFlight(baseUrl, humanToken, tower_id, flight_id, terminal_key ?? "p1");
	}
	const res = await req<{ token_file: string }>(`${baseUrl}/api/v1/tokens`, humanToken, {
		method: "POST",
		body: JSON.stringify({
			role,
			tower_id,
			flight_id: resolvedFlightId,
		}),
	});
	expect(res.status).toBe(201);
	return fs.readFileSync(res.body.token_file, "utf8").trim();
}

async function putFlight(baseUrl: string, token: string, towerId: string, id: string, terminal: string): Promise<string> {
	const list = await req<{ flights: Array<{ id: string; callsign: string }> }>(`${baseUrl}/api/v1/towers/${towerId}/flights`, token);
	const existing = list.status === 200 ? list.body.flights.find((f) => f.callsign === id) : undefined;
	const body = JSON.stringify({
		callsign: id,
		title: `flight ${id}`,
		charter: "c",
		repo: { key: "/work/p1/.git", label: "p1", main: "/work/p1", folder: null },
		effort: "med",
		terminal,
		launched: Date.now(),
		copy: { kind: "full", path: `/work/wt/${id}`, branch: `feat/${id}`, base: "refs/remotes/origin/main" },
	});
	if (existing) {
		const res = await req<{ id: string }>(`${baseUrl}/api/v1/towers/${towerId}/flights/${existing.id}`, token, {
			method: "PUT",
			body,
		});
		expect(res.status).toBe(200);
		return res.body.id;
	}
	const res = await req<{ id: string }>(`${baseUrl}/api/v1/towers/${towerId}/flights`, token, {
		method: "POST",
		body,
	});
	expect(res.status).toBe(201);
	return res.body.id;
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
			AIRPORT_HERDR_SOCKET: standIn.sockPath,
		});
		await standIn.waitConnected(1);
		const t1 = await createTower(url, humanToken, "/work/p1", "Main Tower");
		const ctrl = await mintToken(url, humanToken, "controller", t1);
		const pilot1 = await mintToken(url, humanToken, "pilot", t1, "f1", "p1");
		const pilot2 = await mintToken(url, humanToken, "pilot", t1, "f2", "p2");
		standIn.sendLabels("p1", { "airport.tower": t1, "airport.flight": "f1" });
		standIn.sendLabels("p2", { "airport.tower": t1, "airport.flight": "f2" });

		// Configure place settings so we can verify place inclusion/redaction.
		expect(
			(
				await req(`${url}/api/v1/places`, humanToken, {
					method: "PUT",
					body: JSON.stringify({ folder: "/work/p1", setup_command: "bin/setup" }),
				})
			).status,
		).toBe(200);

		// f1: live, working, active plan, holds a claimed ticket.
		const f1Id = await putFlight(url, humanToken, t1, "f1", "p1");
		await req(`${url}/api/v1/towers/${t1}/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: `${t1}/f1@p1`, terminal: "p1", run_id: "r1" }),
		});
		await req(`${url}/api/v1/towers/${t1}/sessions/${encodeURIComponent(`${t1}/f1@p1`)}`, humanToken, {
			method: "PATCH",
			body: JSON.stringify({ terminal: "p1", omp_session_id: "omp-f1" }),
		});
		const plan = await req<{ id: number }>(`${url}/api/v1/plans/flight`, pilot1, {
			method: "POST",
			body: JSON.stringify({
				flight_id: f1Id,
				base: "main",
				objectives: ["obj"],
				tickets: [],
				steps: [
					{ id: "build", kind: "build", goal: "g", criteria: ["ok"] },
				],
			}),
		});
		expect(plan.status).toBe(201);
		expect(
			(
				await req(`${url}/api/v1/plans/${plan.body.id}/steps/build/start`, pilot1, {
					method: "POST",
					body: JSON.stringify({}),
				})
			).status,
		).toBe(200);

		// Both flights are live; the machine-only marks must not appear in status.
		await putFlight(url, humanToken, t1, "f2", "p2");
		await req(`${url}/api/v1/towers/${t1}/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: `${t1}/f2@p2`, terminal: "p2", run_id: "r2" }),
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
					body: JSON.stringify({ flight_id: f1Id }),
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
		await req(`${url}/api/v1/tickets/${tDone.body.id}/updates`, ctrl, {
			method: "POST",
			body: JSON.stringify({ state: "done", text: "controller review note" }),
		});

		// Verify zero SQLite writes during GET /status.
		const db = new Database(path.join(home, "airport.db"), { readonly: true });
		const beforeVersion = db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;

		const st = await req<TowerStatusResponse>(`${url}/api/v1/towers/${t1}/status`, ctrl);
		expect(st.status).toBe(200);

		const afterVersion = db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
		db.close();
		expect(afterVersion).toBe(beforeVersion);

		expect(st.body.tower_id).toBe(t1);
		expect(st.body.label).toBe("Main Tower");
		expect(st.body.place_key).toBe("/work/p1");
		expect(st.body.server_commit.length).toBeGreaterThan(0);
		expect(st.body.controller_presence).toBeNull();
		expect(st.body.place?.folder).toBe("/work/p1");

		const f1 = st.body.flights.find((f) => f.callsign === "f1")!;
		expect(f1.effort).toBe("med");
		expect(f1.repo.label).toBe("p1");
		expect(f1.copy.branch).toBe("feat/f1");
		expect(f1.presence).toBe("live");
		expect(f1.activity).toBe("working");
		expect(f1.condition).toBeNull();
		expect(f1.omp_session_id).toBe("omp-f1");
		expect(f1.worktree).toBeNull();
		// Sibling pilot on t1 (f2) sees place omitted AND f1.plan redacted (None).
		const pilot2Status = await req<TowerStatusResponse>(`${url}/api/v1/towers/${t1}/status`, pilot2);
		expect(pilot2Status.status).toBe(200);
		expect(pilot2Status.body.place).toBeUndefined();
		expect(pilot2Status.body.flights.find((f) => f.callsign === "f1")!.plan).toBeNull();
		expect(f1.plan).toEqual({ id: plan.body.id, state: "active", holds: 0, active_step: "build" });
		expect(f1.holds.map((t) => t.id)).toEqual([tClaimed.body.id]);
		expect(f1.assigned.map((t) => t.id)).toEqual([tAssigned.body.id]);

		const f2 = st.body.flights.find((f) => f.callsign === "f2")!;
		expect(f2.presence).toBe("live");
		expect(f2.condition).toBeNull();

		expect(st.body.queue.ready.map((t) => t.id)).toEqual([tReady.body.id, tAssigned.body.id]);
		expect(st.body.queue.fresh.map((t) => t.id)).toEqual([tNew.body.id]);
		expect(st.body.queue.done.map((t) => t.id)).toEqual([tDone.body.id]);
		expect(st.body.queue.done[0]!.done_by).toBe(`${t1}/f1@p1`);
	});

	test("status enforces tower isolation, redacts place for pilot, and inbox include_status=true embeds matching status", async () => {
		const home = mkHome("airport-status-auth-");
		const { url, humanToken } = await startServer(home);
		const t1 = await createTower(url, humanToken, "/work/p1");
		const t2 = await createTower(url, humanToken, "/work/p2");
		const ctrl1 = await mintToken(url, humanToken, "controller", t1);
		const ctrl2 = await mintToken(url, humanToken, "controller", t2);
		const pilot1 = await mintToken(url, humanToken, "pilot", t1, "f1", "p1");
		const pilot2 = await mintToken(url, humanToken, "pilot", t2, "f2", "p2");

		expect(
			(
				await req(`${url}/api/v1/places`, humanToken, {
					method: "PUT",
					body: JSON.stringify({ folder: "/work/p1", setup_command: "bin/setup" }),
				})
			).status,
		).toBe(200);

		// Human gets 200 with place included.
		const humanStatus = await req<TowerStatusResponse>(`${url}/api/v1/towers/${t1}/status`, humanToken);
		expect(humanStatus.status).toBe(200);
		expect(humanStatus.body.place?.folder).toBe("/work/p1");

		// Pilot on t1 gets 200 with place omitted; other tower callers get 403; missing tower gets 404.
		const pilotStatus = await req<TowerStatusResponse>(`${url}/api/v1/towers/${t1}/status`, pilot1);
		expect(pilotStatus.status).toBe(200);
		expect(pilotStatus.body.place).toBeUndefined();

		expect((await req(`${url}/api/v1/towers/${t1}/status`, ctrl2)).status).toBe(403);
		expect((await req(`${url}/api/v1/towers/${t1}/status`, pilot2)).status).toBe(403);
		expect((await req(`${url}/api/v1/towers/missing/status`, humanToken)).status).toBe(404);

		// GET /inbox omits status by default; GET /inbox?include_status=true matches GET /status.
		const inboxDefault = await req<{ status?: TowerStatusResponse }>(`${url}/api/v1/towers/${t1}/inbox`, ctrl1);
		expect(inboxDefault.status).toBe(200);
		expect(inboxDefault.body.status).toBeUndefined();

		const directStatus = await req<TowerStatusResponse>(`${url}/api/v1/towers/${t1}/status`, ctrl1);
		const inboxWithStatus = await req<{ status?: TowerStatusResponse }>(
			`${url}/api/v1/towers/${t1}/inbox?include_status=true`,
			ctrl1,
		);
		expect(inboxWithStatus.status).toBe(200);
		expect(inboxWithStatus.body.status).toEqual(directStatus.body);
	});

	test("controller_presence stays live on GET /towers and GET /status after PATCH /towers saves a Herdr terminal id", async () => {
		const home = mkHome("airport-ctrl-pres-");
		const { url, humanToken } = await startServer(home);
		const t1 = await createTower(url, humanToken, "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", t1);

		// Simulate airport open: PATCH /towers/{id} saves the Herdr tab terminal id ("t3") into controller.terminal.
		expect(
			(
				await req(`${url}/api/v1/towers/${t1}`, humanToken, {
					method: "PATCH",
					body: JSON.stringify({
						controller: { terminal: "t3", tab: "tab-1", since: 1000, launched: 1000 },
					}),
				})
			).status,
		).toBe(200);

		// The extension registers under its token's key "controller:<tower_id>".
		expect(
			(
				await req(`${url}/api/v1/towers/${t1}/sessions`, ctrl, {
					method: "POST",
					body: JSON.stringify({ key: `controller:${t1}`, terminal: `controller:${t1}`, run_id: "rc1" }),
				})
			).status,
		).toBe(201);

		const towerView = await req<{ controller_presence: string | null }>(`${url}/api/v1/towers/${t1}`, humanToken);
		expect(towerView.status).toBe(200);
		expect(towerView.body.controller_presence).toBe("live");

		const statusView = await req<TowerStatusResponse>(`${url}/api/v1/towers/${t1}/status`, ctrl);
		expect(statusView.status).toBe(200);
		expect(statusView.body.controller_presence).toBe("live");
	});

	test("held tickets stay isolated to their own tower", async () => {
		const home = mkHome("airport-status-like-");
		const { url, humanToken } = await startServer(home);
		const tUnder = await createTower(url, humanToken, "/work/p_1");
		const tX = await createTower(url, humanToken, "/work/px1");
		const ctrlUnder = await mintToken(url, humanToken, "controller", tUnder);
		const ctrlX = await mintToken(url, humanToken, "controller", tX);
		const pilotUnder = await mintToken(url, humanToken, "pilot", tUnder, "f1");
		const pilotX = await mintToken(url, humanToken, "pilot", tX, "f1");

		await putFlight(url, humanToken, tUnder, "f1", "p1");
		await putFlight(url, humanToken, tX, "f1", "p1");

		const tkUnder = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p_1", place_label: "P_1", title: "under ticket", body: "b" }),
		});
		await req(`${url}/api/v1/tickets/${tkUnder.body.id}/updates`, ctrlUnder, {
			method: "POST",
			body: JSON.stringify({ state: "ready", text: "r" }),
		});
		await req(`${url}/api/v1/tickets/${tkUnder.body.id}/updates`, pilotUnder, {
			method: "POST",
			body: JSON.stringify({ state: "claimed", text: "c", holder: `${tUnder}/f1@p1` }),
		});

		const tkX = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/px1", place_label: "PX1", title: "x ticket", body: "b" }),
		});
		await req(`${url}/api/v1/tickets/${tkX.body.id}/updates`, ctrlX, {
			method: "POST",
			body: JSON.stringify({ state: "ready", text: "r" }),
		});
		await req(`${url}/api/v1/tickets/${tkX.body.id}/updates`, pilotX, {
			method: "POST",
			body: JSON.stringify({ state: "claimed", text: "c", holder: `${tX}/f1@p1` }),
		});

		const st = await req<TowerStatusResponse>(`${url}/api/v1/towers/${tUnder}/status`, ctrlUnder);
		expect(st.status).toBe(200);
		expect(st.body.flights.length).toBe(1);
		expect(st.body.flights[0]!.holds.map((t) => t.id)).toEqual([tkUnder.body.id]);
		expect(st.body.flights[0]!.holds.some((t) => t.id === tkX.body.id)).toBe(false);
	});
});
