import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { WORKSPACE_GONE } from "../../core/store/tickets/names.ts";
import { api, bearer, mkTower, mintToken } from "./tickets-fixture.ts";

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

async function startAt(home: string) {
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
						const humanToken = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, humanToken, home };
					}
				} catch {
					// Wait for socket.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20);
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

/** Reads `SCHEMA_STEPS` names from `server/src/store.rs` and returns `{ preKindVersion, kindVersion }`. */
function schemaVersionsFromSteps(): { preKindVersion: number; kindVersion: number } {
	const src = fs.readFileSync(path.resolve(import.meta.dir, "../src/store.rs"), "utf8");
	const block = src.match(/const SCHEMA_STEPS: &\[SchemaStep\] = &\[([\s\S]*?)\];/);
	expect(block).not.toBeNull();
	const names = [...block![1]!.matchAll(/name:\s*"([^"]+)"/g)].map(m => m[1]!);
	const idx = names.indexOf("ticket_update_kind");
	expect(idx).toBeGreaterThan(0);
	return { preKindVersion: idx, kindVersion: names.length };
}

/** Seeds a pre-upgrade database (no `kind` column on `ticket_updates`) by starting and stopping the server once, then downgrading `ticket_updates` to the pre-kind schema and inserting fixture rows. */
async function seedPreKindDatabase(preKindVersion: number, seedExtra?: (db: Database) => void): Promise<string> {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "airport-backfill-"));
	temps.push(home);
	const initial = await startAt(home);
	await mkTower(initial.url, initial.humanToken, "t1", "/work/repo-t1");
	await mintToken(initial.url, initial.humanToken, { role: "controller", tower_id: "t1", terminal_key: "ctrl1" });
	initial.proc.kill("SIGTERM");
	await initial.proc.exited;
	procs.pop();

	const db = new Database(path.join(home, "airport.db"));
	try {
		db.exec("PRAGMA foreign_keys = OFF;");
		db.exec("ALTER TABLE towers DROP COLUMN created_log_cursor;");
		db.exec("DROP TABLE sessions;");
		db.exec("CREATE TABLE sessions (tower_id TEXT NOT NULL REFERENCES towers(id) ON DELETE CASCADE, key TEXT NOT NULL, terminal TEXT NOT NULL, worktree TEXT, omp_session_id TEXT, PRIMARY KEY (tower_id, key));");
		db.exec("CREATE UNIQUE INDEX idx_sessions_omp_session_id ON sessions (omp_session_id) WHERE omp_session_id IS NOT NULL;");
		db.exec("DROP TABLE ticket_updates;");
		db.exec(`
			CREATE TABLE ticket_updates (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				ticket_id INTEGER NOT NULL REFERENCES tickets(id),
				state TEXT NOT NULL CHECK (state IN ('new', 'ready', 'claimed', 'blocked', 'done', 'closed')),
				author TEXT NOT NULL,
				text TEXT NOT NULL,
				branch TEXT,
				pull TEXT,
				closed_as TEXT CHECK (closed_as IN ('merged', 'dropped', 'completed')),
				at INTEGER NOT NULL
			);
			CREATE INDEX idx_ticket_updates_ticket ON ticket_updates (ticket_id, id);

			INSERT INTO tickets (id, place_key, place_label, title, body, state, filed_by, closed_as, created_at, updated_at) VALUES
				(1, '/work/repo-t1', 'Repo T1', 'All kinds', 'Body', 'closed', 't1/f1@term1', 'completed', 1000, 1000),
				(2, '/work/repo-t1', 'Repo T1', 'Same-ms takeover', 'Body', 'claimed', 'human', NULL, 1000, 1000),
				(3, '/work/repo-t1', 'Repo T1', 'Release variants', 'Body', 'ready', 'human', NULL, 1000, 1000),
				(4, '/work/repo-t1', 'Repo T1', 'Done with note', 'Body', 'done', 'human', NULL, 1000, 1000),
				(5, '/work/repo-t1', 'Repo T1', 'Imported same-ms note before filed', 'Body', 'new', 'controller:t1', NULL, 1000, 1000),
				(6, '/work/repo-t1', 'Repo T1', 'No updates at all', 'Body', 'new', 'human', NULL, 1000, 1000),
				(7, '/work/repo-t1', 'Repo T1', 'First update not new', 'Body', 'claimed', 'human', NULL, 1000, 1000);
		`);
		db.query(`
			INSERT INTO ticket_updates (id, ticket_id, state, author, text, closed_as, at) VALUES
				(1,  1, 'new',     't1/f1@term1',   'filed', NULL, 1000),
				(2,  1, 'new',     'controller:t1', 'clarify', NULL, 1001),
				(3,  1, 'ready',   'controller:t1', '', NULL, 1002),
				(4,  1, 'ready',   'controller:t1', '', NULL, 1003),
				(5,  1, 'ready',   'controller:t1', 'ready note', NULL, 1004),
				(6,  1, 'claimed', 't1/f1@term1',   '', NULL, 1005),
				(7,  1, 'blocked', 't1/f1@term1',   'wait', NULL, 1006),
				(8,  1, 'blocked', 't1/f1@term1',   'still waiting', NULL, 1006),
				(9,  1, 'claimed', 't1/f1@term1',   'resumed', NULL, 1007),
				(10, 1, 'blocked', 't1/f1@term1',   'wait2', NULL, 1008),
				(11, 1, 'claimed', 't1/f2@term2',   'takeover blocked', NULL, 1009),
				(12, 1, 'done',    't1/f2@term2',   'shipped', NULL, 1010),
				(13, 1, 'claimed', 't1/f2@term2',   'rework', NULL, 1010),
				(14, 1, 'done',    't1/f2@term2',   'shipped2', NULL, 1010),
				(15, 1, 'ready',   'controller:t1', 'reopen', NULL, 1011),
				(16, 1, 'closed',  'controller:t1', 'done', 'completed', 1012),

				(20, 2, 'new',     'human',         'filed', NULL, 1000),
				(21, 2, 'ready',   'controller:t1', '', NULL, 1000),
				(22, 2, 'claimed', 't1/f1@term1',   '', NULL, 1000),
				(23, 2, 'claimed', 't1/f2@term2',   'takeover', NULL, 1000),
				(24, 2, 'claimed', 't1/f2@term2',   'same-ms note', NULL, 1000),
				(25, 2, 'claimed', 'controller:t1', 'admin note', NULL, 1000),

				(30, 3, 'new',     'human',         'filed', NULL, 1000),
				(31, 3, 'ready',   'controller:t1', '', NULL, 1001),
				(32, 3, 'claimed', 't1/f1@term1',   '', NULL, 1002),
				(33, 3, 'ready',   't1/f1@term1',   'let go', NULL, 1003),
				(34, 3, 'claimed', 'controller:t1', '', NULL, 1004),
				(35, 3, 'ready',   'controller:t1', 'self release', NULL, 1005),
				(36, 3, 'claimed', 't1/f1@term1',   '', NULL, 1006),
				(37, 3, 'ready',   'controller:t1', 'session ended', NULL, 1007),
				(38, 3, 'claimed', 't1/f1@term1',   '', NULL, 1008),
				(39, 3, 'ready',   'controller:t1', ?1, NULL, 1009),
				(40, 3, 'claimed', 't1/f1@term1',   '', NULL, 1010),
				(41, 3, 'ready',   'controller:t1', ?2, NULL, 1011),
				(42, 3, 'claimed', 't1/f1@term1',   '', NULL, 1012),
				(43, 3, 'ready',   'human',         ?1, NULL, 1013),

				(50, 4, 'new',     'human',         'filed', NULL, 1000),
				(51, 4, 'ready',   'controller:t1', '', NULL, 1001),
				(52, 4, 'claimed', 't1/f1@term1',   '', NULL, 1002),
				(53, 4, 'done',    't1/f1@term1',   'finished', NULL, 1003),
				(54, 4, 'done',    't1/f1@term1',   '', NULL, 1003),
				(55, 4, 'done',    'controller:t1', 'review note', NULL, 1004),

				(60, 5, 'new',     't1/f1@term1',   'same-ms note', NULL, 1000),
				(61, 5, 'new',     'controller:t1', '', NULL, 1000),

				(70, 7, 'ready',   'controller:t1', 'promoted first', NULL, 1000),
				(71, 7, 'claimed', 't1/f1@term1',   '', NULL, 1001)
		`).run(`${WORKSPACE_GONE}: flight f1 was closed`, `released: ${WORKSPACE_GONE}: flight f1 was closed`);
		db.exec("UPDATE tickets SET holder = 't1/f2@term2', holder_flight = 't1/f2', claimed_at = 1000 WHERE id = 2;");
		db.exec("INSERT INTO controller_state (tower_id, log_cursor) VALUES ('t1', 35);");
		seedExtra?.(db);
		db.exec(`PRAGMA user_version = ${preKindVersion};`);
		db.exec("PRAGMA foreign_keys = ON;");
	} finally {
		db.close();
	}
	return home;
}

describe("ticket_updates.kind backfill migration", () => {
	test("upgrading a pre-kind database backfills all 13 kinds, edge-case tickets, and preserves done_by and controller news", async () => {
		const { preKindVersion, kindVersion } = schemaVersionsFromSteps();
		const home = await seedPreKindDatabase(preKindVersion);
		const s = await startAt(home);
		const ctrl1 = await mintToken(s.url, s.humanToken, { role: "controller", tower_id: "t1", terminal_key: "ctrl1b" });

		const db = new Database(path.join(home, "airport.db"), { readonly: true });
		try {
			const row = db.query("PRAGMA user_version").get() as { user_version: number };
			expect(row.user_version).toBe(kindVersion);
		} finally {
			db.close();
		}

		const kindsOf = async (id: number) => {
			const res = await api<{ updates: Array<{ id: number; kind: string }> }>(
				s.url,
				`/api/v1/tickets/${id}`,
				"GET",
				bearer(ctrl1),
			);
			expect(res.status).toBe(200);
			return res.body.updates.map(u => [u.id, u.kind]);
		};

		expect(await kindsOf(1)).toEqual([
			[1, "filed"],
			[2, "note"],
			[3, "promote"],
			[4, "rerank"],
			[5, "note"],
			[6, "claim"],
			[7, "block"],
			[8, "note"],
			[9, "claim"],
			[10, "block"],
			[11, "takeover"],
			[12, "done"],
			[13, "claim"],
			[14, "done"],
			[15, "return"],
			[16, "close"],
		]);
		expect(await kindsOf(2)).toEqual([
			[20, "filed"],
			[21, "promote"],
			[22, "claim"],
			[23, "takeover"],
			[24, "note"],
			[25, "note"],
		]);
		expect(await kindsOf(3)).toEqual([
			[30, "filed"],
			[31, "promote"],
			[32, "claim"],
			[33, "release"],
			[34, "claim"],
			[35, "release_session_end"],
			[36, "claim"],
			[37, "release_session_end"],
			[38, "claim"],
			[39, "release_workspace_gone"],
			[40, "claim"],
			[41, "release_workspace_gone"],
			[42, "claim"],
			[43, "release_session_end"],
		]);
		expect(await kindsOf(4)).toEqual([
			[50, "filed"],
			[51, "promote"],
			[52, "claim"],
			[53, "done"],
			[54, "done"],
			[55, "note"],
		]);
		expect(await kindsOf(5)).toEqual([
			[60, "note"],
			[61, "filed"],
		]);
		expect(await kindsOf(6)).toEqual([]);
		expect(await kindsOf(7)).toEqual([
			[70, "promote"],
			[71, "claim"],
		]);

		const listed = await api<{
			tickets: Array<{ ticket: { id: number }; latest_update: { kind: string } | null; done_by: string | null }>;
		}>(s.url, "/api/v1/tickets", "GET", bearer(ctrl1));
		expect(listed.status).toBe(200);
		expect(listed.body.tickets.find(t => t.ticket.id === 2)?.latest_update?.kind).toBe("note");
		expect(listed.body.tickets.find(t => t.ticket.id === 4)?.done_by).toBe("t1/f1@term1");
		expect(listed.body.tickets.find(t => t.ticket.id === 6)?.latest_update).toBeNull();

		const news = await api<{ updates: Array<{ id: number; kind: string }> }>(
			s.url,
			"/api/v1/towers/t1/controller/news",
			"GET",
			bearer(ctrl1),
		);
		expect(news.status).toBe(200);
		expect(news.body.updates.map(u => [u.id, u.kind])).toEqual([
			[37, "release_session_end"],
			[39, "release_workspace_gone"],
			[41, "release_workspace_gone"],
			[43, "release_session_end"],
			[53, "done"],
			[54, "done"],
		]);
	});

	test("a failed backfill rolls back and leaves user_version and ticket_updates schema unchanged", async () => {
		const { preKindVersion } = schemaVersionsFromSteps();
		const home = await seedPreKindDatabase(preKindVersion, db => {
			db.exec("PRAGMA ignore_check_constraints = ON;");
			db.exec("INSERT INTO ticket_updates (id, ticket_id, state, author, text, at) VALUES (99, 6, 'bogus', 'human', 'corrupt', 1000);");
			db.exec("PRAGMA ignore_check_constraints = OFF;");
		});

		const proc = Bun.spawn([BIN, "serve"], {
			env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_ADMIN_TOKEN_FILE: path.join(home, "human-token"), AIRPORT_BIND: "127.0.0.1:0" },
			stdout: "pipe",
			stderr: "pipe",
		});
		procs.push(proc);
		const exitCode = await proc.exited;
		expect(exitCode).not.toBe(0);

		const db = new Database(path.join(home, "airport.db"));
		try {
			const ver = db.query("PRAGMA user_version").get() as { user_version: number };
			expect(ver.user_version).toBe(preKindVersion);
			const cols = (db.query("PRAGMA table_info(ticket_updates)").all() as Array<{ name: string }>).map(c => c.name);
			expect(cols).not.toContain("kind");
		} finally {
			db.close();
		}
	});
});
