import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";

interface InboxUnreadCounts {
	total: number;
	updates: number;
	messages: number;
	conditions: number;
}

interface ConditionEntry {
	flight_terminal: string;
	condition: string;
	hold_number?: number;
}

interface ControllerInboxResponse {
	counts: InboxUnreadCounts;
	updates: Array<{ id: number; ticket_id: number; kind?: string }>;
	messages: Array<{ id: number; topic_id: number; text: string }>;
	conditions: ConditionEntry[];
	cursor: number;
	post_cursor: number;
}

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
	while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

function mkHome(prefix = "airport-inbox-") {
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

function auth(token: string, extra: Record<string, string> = {}) {
	return { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...extra };
}

async function req<T>(url: string, token: string, init: RequestInit = {}): Promise<{ status: number; body: T }> {
	const res = await fetch(url, {
		...init,
		headers: auth(token, (init.headers as Record<string, string>) ?? {}),
	});
	const text = await res.text();
	const body = text ? (JSON.parse(text) as T) : (undefined as T);
	return { status: res.status, body };
}

async function mintToken(
	baseUrl: string,
	humanToken: string,
	role: "controller" | "pilot",
	tower_id: string,
	flight_id?: string,
): Promise<string> {
	const res = await req<{ token_file: string }>(`${baseUrl}/api/v1/tokens`, humanToken, {
		method: "POST",
		body: JSON.stringify({
			role,
			tower_id,
			flight_id: flight_id ?? null,
			terminal_key: role === "controller" ? `controller:${tower_id}` : "p1",
		}),
	});
	expect(res.status).toBe(201);
	return fs.readFileSync(res.body.token_file, "utf8").trim();
}

async function putFlight(baseUrl: string, token: string, towerId: string, id: string, title: string) {
	const res = await req(`${baseUrl}/api/v1/towers/${towerId}/flights/${id}`, token, {
		method: "PUT",
		body: JSON.stringify({
			id,
			title,
			charter: "c",
			repo: { key: "/work/p1/.git", label: "p1", main: "/work/p1", folder: null },
			effort: "med",
			terminal: "p1",
			launched: 1000,
			copy: { kind: "full", path: `/work/wt/${id}`, branch: "feat/x", base: "refs/remotes/origin/main", custom: null },
		}),
	});
	expect(res.status).toBe(200);
}

async function createTower(baseUrl: string, humanToken: string, id: string, place_key: string) {
	const res = await req(`${baseUrl}/api/v1/towers`, humanToken, {
		method: "POST",
		body: JSON.stringify({ id, place_key, place_path: place_key }),
	});
	expect(res.status).toBe(201);
}

describe("controller inbox read and mark", () => {
	test("inbox read performs zero SQLite writes even when controller_state has no row", async () => {
		const home = mkHome();
		const { url, humanToken } = await startServer(home);
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");

		// Remove the seeded controller_state row to exercise the NULL log_cursor pure-read path.
		const dbPath = path.join(home, "airport.db");
		const db = new Database(dbPath);
		db.run("DELETE FROM controller_state WHERE tower_id = 't1'");
		const beforeVersion = db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
		const beforeStateCount = db
			.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM controller_state")
			.get()!.c;
		const beforeCondCount = db
			.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM flight_conditions")
			.get()!.c;

		const res = await req<ControllerInboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
		expect(res.status).toBe(200);
		expect(res.body.counts).toEqual({ total: 0, updates: 0, messages: 0, conditions: 0 });
		expect(res.body.updates).toEqual([]);
		expect(res.body.messages).toEqual([]);
		expect(res.body.conditions).toEqual([]);

		const afterVersion = db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
		const afterStateCount = db
			.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM controller_state")
			.get()!.c;
		const afterCondCount = db
			.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM flight_conditions")
			.get()!.c;
		db.close();
		expect(afterVersion).toBe(beforeVersion);
		expect(afterStateCount).toBe(beforeStateCount);
		expect(afterCondCount).toBe(beforeCondCount);
	});

	test("create_tower seeds log_cursor, inbox returns unread updates/messages/conditions, and mark read clears them", async () => {
		const home = mkHome();
		const { url, humanToken } = await startServer(home);

		// Create an older ticket update before t1 exists; create_tower must seed past it.
		const preTicket = await req<{ id: number }>(`${url}/api/v1/tickets`, humanToken, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "old ticket", body: "before tower" }),
		});
		expect(preTicket.status).toBe(201);

		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");
		const pilot = await mintToken(url, humanToken, "pilot", "t1", "f1");

		// 1. Pilot files a new ticket in t1's place -> unread update.
		const tkt = await req<{ id: number }>(`${url}/api/v1/tickets`, pilot, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "new task", body: "from pilot" }),
		});
		expect(tkt.status).toBe(201);

		// 2. Pilot starts a message board topic -> unread pilot message.
		const topic = await req<{ topic: { id: number }; post: { id: number } }>(
			`${url}/api/v1/towers/t1/message-board/topics`,
			pilot,
			{
				method: "POST",
				body: JSON.stringify({ title: "question", text: "need ruling" }),
			},
		);
		expect(topic.status).toBe(201);

		// 3. Flight f1 registers a session and says goodbye -> unread ended condition.
		await putFlight(url, humanToken, "t1", "f1", "first flight");
		const reg = await req<{ run_id: string }>(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r1" }),
		});
		expect(reg.status).toBe(201);
		const bye = await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/goodbye`, pilot, {
			method: "POST",
			body: JSON.stringify({ run_id: "r1" }),
		});
		expect(bye.status).toBe(200);

		const inbox = await req<ControllerInboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
		expect(inbox.status).toBe(200);
		expect(inbox.body.counts).toEqual({ total: 3, updates: 1, messages: 1, conditions: 1 });
		expect(inbox.body.updates).toHaveLength(1);
		expect(inbox.body.updates[0].ticket_id).toBe(tkt.body.id);
		expect(inbox.body.cursor).toBeGreaterThanOrEqual(inbox.body.updates[0].id);
		expect(inbox.body.messages).toHaveLength(1);
		expect(inbox.body.messages[0].text).toBe("need ruling");
		expect(inbox.body.post_cursor).toBe(inbox.body.messages[0].id);
		expect(inbox.body.conditions).toEqual([{ flight_terminal: "f1@p1", condition: "ended" }]);
		const marked = await req<InboxUnreadCounts>(`${url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({
				cursor: inbox.body.cursor,
				post_cursor: inbox.body.post_cursor,
				conditions: inbox.body.conditions,
			}),
		});
		expect(marked.status).toBe(200);
		expect(marked.body).toEqual({ total: 0, updates: 0, messages: 0, conditions: 0 });

		const after = await req<ControllerInboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
		expect(after.status).toBe(200);
		expect(after.body.counts).toEqual({ total: 0, updates: 0, messages: 0, conditions: 0 });
		expect(after.body.updates).toEqual([]);
		expect(after.body.messages).toEqual([]);
		expect(after.body.conditions).toEqual([]);
	});

	test("inbox endpoints enforce role isolation, 404 for missing tower, and 400 for negative cursors", async () => {
		const home = mkHome();
		const { url, humanToken } = await startServer(home);
		await createTower(url, humanToken, "t1", "/work/p1");
		await createTower(url, humanToken, "t2", "/work/p2");
		const ctrl1 = await mintToken(url, humanToken, "controller", "t1");
		const ctrl2 = await mintToken(url, humanToken, "controller", "t2");
		const pilot1 = await mintToken(url, humanToken, "pilot", "t1", "f1");

		expect((await req(`${url}/api/v1/towers/t1/inbox`, pilot1)).status).toBe(403);
		expect((await req(`${url}/api/v1/towers/t1/inbox`, ctrl2)).status).toBe(403);
		expect((await req(`${url}/api/v1/towers/t1/inbox/read`, pilot1, { method: "POST", body: "{}" })).status).toBe(403);
		expect((await req(`${url}/api/v1/towers/t1/inbox/read`, ctrl2, { method: "POST", body: "{}" })).status).toBe(403);
		expect((await req(`${url}/api/v1/towers/missing/inbox`, humanToken)).status).toBe(404);
		expect(
			(await req(`${url}/api/v1/towers/missing/inbox/read`, humanToken, { method: "POST", body: "{}" })).status,
		).toBe(404);
		expect(
			(await req(`${url}/api/v1/towers/t1/inbox/read`, ctrl1, { method: "POST", body: JSON.stringify({ cursor: -1 }) }))
				.status,
		).toBe(400);
		expect(
			(
				await req(`${url}/api/v1/towers/t1/inbox/read`, ctrl1, {
					method: "POST",
					body: JSON.stringify({ post_cursor: -1 }),
				})
			).status,
		).toBe(400);
	});

	test("old controller/read and new inbox coexist on shared flight_conditions without re-announcing or losing shared marks", async () => {
		const home = mkHome();
		const { url, humanToken } = await startServer(home);
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");
		const pilot = await mintToken(url, humanToken, "pilot", "t1", "f1");

		await putFlight(url, humanToken, "t1", "f1", "ended flight");
		await req(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r1" }),
		});
		await req(`${url}/api/v1/towers/t1/sessions/t1%2Ff1%40p1/goodbye`, pilot, {
			method: "POST",
			body: JSON.stringify({ run_id: "r1" }),
		});

		// Old caller marks both ended and machine-only shared condition.
		const oldRead = await req(`${url}/api/v1/towers/t1/controller/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({
				cursor: 0,
				conditions: [
					{ flight_terminal: "f1@p1", condition: "ended" },
					{ flight_terminal: "f2@p2", condition: "shared" },
				],
			}),
		});
		expect(oldRead.status).toBe(204);

		// New inbox must not re-announce f1@p1's ended condition.
		const inbox = await req<ControllerInboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
		expect(inbox.status).toBe(200);
		expect(inbox.body.conditions).toEqual([]);

		// Marking out_of_contact via /inbox/read must not break existing /controller/news or GET /controller.
		const markOoc = await req<InboxUnreadCounts>(`${url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({
				conditions: [{ flight_terminal: "f3@p3", condition: "out_of_contact" }],
			}),
		});
		expect(markOoc.status).toBe(200);

		// Old controller/news and GET /controller must return 200, keep shared intact, and exclude out_of_contact.
		const oldNews = await req<{ conditions: ConditionEntry[] }>(`${url}/api/v1/towers/t1/controller/news`, ctrl);
		expect(oldNews.status).toBe(200);
		expect(oldNews.body.conditions).toContainEqual({ flight_terminal: "f2@p2", condition: "shared" });
		expect(oldNews.body.conditions.some((c) => c.condition === "out_of_contact")).toBe(false);

		const oldState = await req<{ conditions: ConditionEntry[] }>(`${url}/api/v1/towers/t1/controller`, ctrl);
		expect(oldState.status).toBe(200);
		expect(oldState.body.conditions).toContainEqual({ flight_terminal: "f2@p2", condition: "shared" });
		expect(oldState.body.conditions.some((c) => c.condition === "out_of_contact")).toBe(false);
	});

	test("upgrades a schema v14 database copy to v15 preserving rows and backfilling connected_once", async () => {
		const seedHome = mkHome("airport-v14-seed-");
		const seed = await startServer(seedHome);
		await createTower(seed.url, seed.humanToken, "t1", "/work/p1");
		seed.proc.kill("SIGTERM");
		await seed.proc.exited;

		// Build a genuine v14 copy by stripping step 15's additions and seeding v14 rows.
		const copyHome = mkHome("airport-v14-copy-");
		const copyDb = path.join(copyHome, "airport.db");
		const srcDb = new Database(path.join(seedHome, "airport.db"));
		try {
			srcDb.exec(`VACUUM INTO '${copyDb.replaceAll("'", "''")}'`);
		} finally {
			srcDb.close();
		}
		fs.copyFileSync(path.join(seedHome, "human-token"), path.join(copyHome, "human-token"));
		const db = new Database(copyDb);
		try {
			db.exec(`
				PRAGMA foreign_keys = OFF;
				DROP INDEX IF EXISTS idx_tickets_assigned_to;
				ALTER TABLE towers DROP COLUMN created_log_cursor;
				DROP TABLE sessions;
				CREATE TABLE sessions (
					tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE,
					key TEXT NOT NULL, terminal TEXT NOT NULL, worktree TEXT, omp_session_id TEXT,
					run_id TEXT NOT NULL DEFAULT '',
					presence TEXT NOT NULL DEFAULT 'out_of_contact' CHECK (presence IN ('live', 'out_of_contact', 'ended')),
					presence_changed_at INTEGER, grace_until INTEGER,
					ended_reason TEXT CHECK (ended_reason IS NULL OR ended_reason IN ('goodbye', 'process_gone')),
					PRIMARY KEY (tower_id, key)
				);
				CREATE UNIQUE INDEX idx_sessions_omp_session_id ON sessions (omp_session_id) WHERE omp_session_id IS NOT NULL;
				INSERT INTO sessions (tower_id, key, terminal, run_id, presence)
					VALUES ('t1', 't1/f1@p1', 'p1', 'r-live', 'live'),
					       ('t1', 't1/f2@p2', 'p2', 'r-ooc', 'out_of_contact');
				DROP TABLE flight_conditions;
				CREATE TABLE flight_conditions (
					tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE,
					flight_terminal TEXT NOT NULL,
					condition TEXT NOT NULL CHECK (condition IN ('ended', 'blocked', 'error', 'unplaced', 'shared', 'unregistered', 'held', 'idle')),
					hold_number INTEGER,
					PRIMARY KEY (tower_id, flight_terminal)
				);
				INSERT INTO flight_conditions (tower_id, flight_terminal, condition, hold_number)
					VALUES ('t1', 'f2@p2', 'shared', NULL);
				PRAGMA user_version = 14;
				PRAGMA foreign_keys = ON;
			`);
		} finally {
			db.close();
		}

		const upgraded = await startServer(copyHome);
		const ctrl = await mintToken(upgraded.url, upgraded.humanToken, "controller", "t1");

		const checkDb = new Database(copyDb, { readonly: true });
		try {
			expect(checkDb.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version).toBeGreaterThanOrEqual(
				15,
			);
			const sessions = checkDb
				.query<{ key: string; connected_once: number }, []>(
					"SELECT key, connected_once FROM sessions ORDER BY key ASC",
				)
				.all();
			expect(sessions).toEqual([
				{ key: "t1/f1@p1", connected_once: 1 },
				{ key: "t1/f2@p2", connected_once: 0 },
			]);
			const conds = checkDb
				.query<{ flight_terminal: string; condition: string }, []>(
					"SELECT flight_terminal, condition FROM flight_conditions",
				)
				.all();
			expect(conds).toEqual([{ flight_terminal: "f2@p2", condition: "shared" }]);
		} finally {
			checkDb.close();
		}

		const markOoc = await req<InboxUnreadCounts>(`${upgraded.url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({
				conditions: [{ flight_terminal: "f1@p1", condition: "out_of_contact" }],
			}),
		});
		expect(markOoc.status).toBe(200);
	});

	test("out_of_contact appears in inbox only after SSE connect sets connected_once and clears when a new run registers", async () => {
		const home = mkHome("airport-ooc-");
		// AIRPORT_PRESENCE_GRACE_MS also bounds the startup window for a newly registered run
		// (connected_once = 0), so keep it well above a POST /sessions -> GET /inbox gap under load.
		const { url, humanToken } = await startServer(home, { AIRPORT_PRESENCE_GRACE_MS: "1000" });
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");
		const pilot = await mintToken(url, humanToken, "pilot", "t1", "f1");
		await putFlight(url, humanToken, "t1", "f1", "ooc flight");

		// Freshly registered session (never connected SSE): not out_of_contact in inbox.
		const reg1 = await req(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r1" }),
		});
		expect(reg1.status).toBe(201);
		expect((await req<ControllerInboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toEqual([]);

		// Open pilot SSE so connected_once flips to 1, then drop SSE and wait for grace expiry.
		const ac = new AbortController();
		const sseRes = await fetch(
			`${url}/api/v1/events?tower_id=t1&session_key=${encodeURIComponent("t1/f1@p1")}&run_id=r1`,
			{ headers: { Authorization: `Bearer ${pilot}` }, signal: ac.signal },
		);
		expect(sseRes.status).toBe(200);
		const liveDeadline = Date.now() + 5000;
		let becameLive = false;
		while (Date.now() < liveDeadline) {
			const sessions = await req<{ sessions: Array<{ key: string; presence: string }> }>(
				`${url}/api/v1/towers/t1/sessions`,
				humanToken,
			);
			if (sessions.body.sessions.find((s) => s.key === "t1/f1@p1")?.presence === "live") {
				becameLive = true;
				break;
			}
			await Bun.sleep(20); // Poll subprocess HTTP state until async presence transition completes.
		}
		expect(becameLive).toBe(true);
		ac.abort();

		const deadline = Date.now() + 5000;
		let gotOoc = false;
		while (Date.now() < deadline) {
			const inbox = await req<ControllerInboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
			if (inbox.body.conditions.some((c) => c.flight_terminal === "f1@p1" && c.condition === "out_of_contact")) {
				gotOoc = true;
				break;
			}
			await Bun.sleep(25);
		}
		expect(gotOoc).toBe(true);

		// Registering a new run resets connected_once to 0, so out_of_contact disappears from inbox.
		const reg2 = await req(`${url}/api/v1/towers/t1/sessions`, humanToken, {
			method: "POST",
			body: JSON.stringify({ key: "t1/f1@p1", terminal: "p1", run_id: "r2" }),
		});
		expect(reg2.status).toBe(201);
		expect((await req<ControllerInboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl)).body.conditions).toEqual([]);
	});

	test("marking only post_cursor without cursor leaves unread ticket updates unread", async () => {
		const home = mkHome("airport-inbox-nolog-");
		const { url, humanToken } = await startServer(home);
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");
		const pilot = await mintToken(url, humanToken, "pilot", "t1", "f1");

		const tkt = await req<{ id: number }>(`${url}/api/v1/tickets`, pilot, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "keep unread", body: "b" }),
		});
		expect(tkt.status).toBe(201);
		await req(`${url}/api/v1/towers/t1/message-board/topics`, pilot, {
			method: "POST",
			body: JSON.stringify({ title: "msg", text: "mark me only" }),
		});

		const before = await req<ControllerInboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
		expect(before.body.counts).toEqual({ total: 2, updates: 1, messages: 1, conditions: 0 });

		// Mark only post_cursor (omit cursor) -> ticket update must stay unread.
		const marked = await req<InboxUnreadCounts>(`${url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ post_cursor: before.body.post_cursor }),
		});
		expect(marked.status).toBe(200);
		expect(marked.body).toEqual({ total: 1, updates: 1, messages: 0, conditions: 0 });

		const after = await req<ControllerInboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
		expect(after.body.updates).toHaveLength(1);
		expect(after.body.updates[0].ticket_id).toBe(tkt.body.id);
		expect(after.body.messages).toEqual([]);
	});

	test("cursors beyond the newest existing id are clamped so later updates and messages stay unread", async () => {
		const home = mkHome("airport-inbox-clamp-");
		const { url, humanToken } = await startServer(home);
		await createTower(url, humanToken, "t1", "/work/p1");
		const ctrl = await mintToken(url, humanToken, "controller", "t1");
		const pilot = await mintToken(url, humanToken, "pilot", "t1", "f1");

		// Mark read with huge future cursors.
		const marked = await req<InboxUnreadCounts>(`${url}/api/v1/towers/t1/inbox/read`, ctrl, {
			method: "POST",
			body: JSON.stringify({ cursor: 999999, post_cursor: 999999 }),
		});
		expect(marked.status).toBe(200);
		expect(marked.body).toEqual({ total: 0, updates: 0, messages: 0, conditions: 0 });

		// Subsequent ticket update and pilot message must still appear as unread.
		const tkt = await req<{ id: number }>(`${url}/api/v1/tickets`, pilot, {
			method: "POST",
			body: JSON.stringify({ place_key: "/work/p1", place_label: "P1", title: "after clamp", body: "b" }),
		});
		expect(tkt.status).toBe(201);
		await req(`${url}/api/v1/towers/t1/message-board/topics`, pilot, {
			method: "POST",
			body: JSON.stringify({ title: "after clamp", text: "still unread" }),
		});

		const after = await req<ControllerInboxResponse>(`${url}/api/v1/towers/t1/inbox`, ctrl);
		expect(after.status).toBe(200);
		expect(after.body.counts).toEqual({ total: 2, updates: 1, messages: 1, conditions: 0 });
		expect(after.body.updates[0].ticket_id).toBe(tkt.body.id);
		expect(after.body.messages[0].text).toBe("still unread");
	});
});
