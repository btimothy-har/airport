import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";

type Tower = components["schemas"]["Tower"];
type ServerEvent = components["schemas"]["ServerEvent"];
type ErrorResponse = components["schemas"]["ErrorResponse"];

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
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-http-"));
	temps.push(dir);
	return dir;
}

async function startServer(home: string, extraEnv: Record<string, string> = {}) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
	const proc = Bun.spawn([BIN, "serve"], {
		env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_BIND: "127.0.0.1:0", ...extraEnv },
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
					const r = await fetch(`${url}/api/v1/health`);
					if (r.ok) {
						const token = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
						return { url, proc, token, auth: { authorization: `Bearer ${token}` } };
					}
				} catch {
					// Server socket not accepting connections yet; retry until deadline.
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20); // Poll subprocess startup until server.url and /health respond.
	}
	const stderr = await new Response(proc.stderr as ReadableStream).text().catch(() => "");
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderr}`);
}

async function createTower(url: string, auth: Record<string, string>, id: string): Promise<Tower> {
	const res = await fetch(`${url}/api/v1/towers`, {
		method: "POST",
		headers: { ...auth, "content-type": "application/json" },
		body: JSON.stringify({ id, place_key: `repo-${id}`, place_path: `/tmp/${id}` }),
	});
	expect(res.status).toBe(201);
	return (await res.json()) as Tower;
}

interface SseFrame {
	id?: string;
	event?: string;
	data?: ServerEvent;
}

async function openSse(url: string, headers: Record<string, string> = {}) {
	const ac = new AbortController();
	const res = await fetch(url, { headers, signal: ac.signal });
	expect(res.status).toBe(200);
	expect(res.headers.get("content-type")).toContain("text/event-stream");
	const reader = res.body!.getReader();
	const dec = new TextDecoder();
	let buf = "";

	async function nextEvent(timeoutMs = 3000): Promise<SseFrame> {
		const timer = setTimeout(() => ac.abort(), timeoutMs);
		try {
			while (true) {
				const sep = buf.indexOf("\n\n");
				if (sep !== -1) {
					const raw = buf.slice(0, sep);
					buf = buf.slice(sep + 2);
					if (!raw.trim() || raw.startsWith(":")) continue;
					const frame: SseFrame = {};
					for (const line of raw.split("\n")) {
						if (line.startsWith("id:")) frame.id = line.slice(3).trim();
						else if (line.startsWith("event:")) frame.event = line.slice(6).trim();
						else if (line.startsWith("data:")) frame.data = JSON.parse(line.slice(5).trim()) as ServerEvent;
					}
					return frame;
				}
				const { value, done } = await reader.read();
				if (done) throw new Error("SSE stream closed unexpectedly");
				buf += dec.decode(value, { stream: true });
			}
		} finally {
			clearTimeout(timer);
		}
	}

	return {
		nextEvent,
		close: () => ac.abort(),
		waitClosed: async () => {
			try {
				while (!(await reader.read()).done) {}
			} catch {
				// Stream aborted or reset by server shutdown.
			}
		},
	};
}

describe("airport HTTP server", () => {
	test("health endpoint, loopback server.url, Host check, and SQLite permissions and pragmas", async () => {
		const home = mkHome();
		fs.chmodSync(home, 0o755);
		const { url } = await startServer(home);
		expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
		expect(fs.statSync(home).mode & 0o777).toBe(0o700);

		const res = await fetch(`${url}/api/v1/health`);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ status: "ok" });

		const rebind = await fetch(`${url}/api/v1/health`, { headers: { host: "evil.example:7420" } });
		expect(rebind.status).toBe(403);
		expect(((await rebind.json()) as ErrorResponse).error).toBe("forbidden");

		expect(fs.statSync(path.join(home, "server.url")).mode & 0o777).toBe(0o600);
		const dbPath = path.join(home, "airport.db");
		expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
		const db = new Database(dbPath, { readonly: true });
		try {
			expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
			expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 2 });
		} finally {
			db.close();
		}
	});

	test("non-loopback bind address is refused on startup", async () => {
		const home = mkHome();
		const proc = Bun.spawn([BIN, "serve"], {
			env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_BIND: "0.0.0.0:0" },
			stdout: "pipe",
			stderr: "pipe",
		});
		procs.push(proc);
		expect(await proc.exited).not.toBe(0);
		const stderr = await new Response(proc.stderr as ReadableStream).text();
		expect(stderr).toContain("refusing non-loopback");
		expect(fs.existsSync(path.join(home, "server.url"))).toBe(false);
	});

	test("existing SQLite database with unexpected user_version is refused without modifying file or folder", async () => {
		const home = mkHome();
		const dbPath = path.join(home, "airport.db");
		const db = new Database(dbPath);
		db.exec("PRAGMA user_version = 3");
		db.close();
		fs.chmodSync(dbPath, 0o644);
		fs.chmodSync(home, 0o755);
		const beforeBytes = fs.readFileSync(dbPath);

		const proc = Bun.spawn([BIN, "serve"], {
			env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_BIND: "127.0.0.1:0" },
			stdout: "pipe",
			stderr: "pipe",
		});
		procs.push(proc);
		expect(await proc.exited).not.toBe(0);
		const stderr = await new Response(proc.stderr as ReadableStream).text();
		expect(stderr).toContain("unsupported database user_version 3");
		expect(fs.statSync(home).mode & 0o777).toBe(0o755);
		expect(fs.statSync(dbPath).mode & 0o777).toBe(0o644);
		expect(fs.readFileSync(dbPath).equals(beforeBytes)).toBe(true);
		expect(fs.readdirSync(home)).toEqual(["airport.db"]);
	});

	test("server ignores AIRPORT_HOME and leaves its folder and database untouched", async () => {
		const legacyHome = mkHome();
		const legacyDb = path.join(legacyHome, "airport.db");
		const db = new Database(legacyDb);
		db.exec("PRAGMA user_version = 3");
		db.close();
		fs.chmodSync(legacyDb, 0o644);
		fs.chmodSync(legacyHome, 0o755);
		const beforeBytes = fs.readFileSync(legacyDb);

		const xdgState = mkHome();
		const serverHome = path.join(xdgState, "airport-server");
		const env: Record<string, string | undefined> = {
			...process.env,
			AIRPORT_HOME: legacyHome,
			XDG_STATE_HOME: xdgState,
			AIRPORT_BIND: "127.0.0.1:0",
		};
		delete env.AIRPORT_SERVER_HOME;
		delete env.AIRPORT_SERVER_DB_PATH;
		const proc = Bun.spawn([BIN, "serve"], { env, stdout: "pipe", stderr: "pipe" });
		procs.push(proc);

		const urlFile = path.join(serverHome, "server.url");
		const deadline = Date.now() + 5000;
		while (Date.now() < deadline && !fs.existsSync(urlFile)) {
			if (proc.exitCode !== null) break;
			await Bun.sleep(20); // Poll subprocess startup until default server.url is written.
		}
		const url = fs.readFileSync(urlFile, "utf8").trim();
		const res = await fetch(`${url}/api/v1/health`);
		expect(res.status).toBe(200);

		expect(fs.statSync(legacyHome).mode & 0o777).toBe(0o755);
		expect(fs.statSync(legacyDb).mode & 0o777).toBe(0o644);
		expect(fs.readFileSync(legacyDb).equals(beforeBytes)).toBe(true);
		expect(fs.readdirSync(legacyHome)).toEqual(["airport.db"]);
	});

	test("tower CRUD persists across restart and validates bad, duplicate, and missing requests", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const created = await createTower(first.url, first.auth, "tower-1");
		expect(created.id).toBe("tower-1");
		expect(created.reports_enabled).toBe(false);

		const got = await fetch(`${first.url}/api/v1/towers/tower-1`, { headers: first.auth });
		expect(got.status).toBe(200);
		expect(await got.json()).toEqual(created);

		const dup = await fetch(`${first.url}/api/v1/towers`, {
			method: "POST",
			headers: { ...first.auth, "content-type": "application/json" },
			body: JSON.stringify({ id: "tower-1", place_key: "repo-a", place_path: "/tmp/a" }),
		});
		expect(dup.status).toBe(409);
		expect(((await dup.json()) as ErrorResponse).error).toBe("conflict");

		for (const [body, contentType] of [
			[JSON.stringify({ id: "   ", place_key: "repo-a", place_path: "/tmp/a" }), "application/json"],
			[JSON.stringify({ id: "tower-missing-fields" }), "application/json"],
			["not json", "text/plain"],
		]) {
			const bad = await fetch(`${first.url}/api/v1/towers`, {
				method: "POST",
				headers: { ...first.auth, "content-type": contentType },
				body,
			});
			expect(bad.status).toBe(400);
			expect(((await bad.json()) as ErrorResponse).error).toBe("bad_request");
		}
		const missing = await fetch(`${first.url}/api/v1/towers/nope`, { headers: first.auth });
		expect(missing.status).toBe(404);
		expect(((await missing.json()) as ErrorResponse).error).toBe("not_found");

		first.proc.kill("SIGKILL");
		await first.proc.exited;

		const second = await startServer(home);
		const list = await fetch(`${second.url}/api/v1/towers`, { headers: second.auth });
		expect(list.status).toBe(200);
		expect((await list.json()) as { towers: Tower[] }).toEqual({ towers: [created] });
	});

	test("live and replayed SSE streams filter by tower_id and scope", async () => {
		const home = mkHome();
		const { url, auth } = await startServer(home);
		const sse = await openSse(`${url}/api/v1/events?tower_id=tower-1&scope=tower_created`, auth);
		try {
			await createTower(url, auth, "tower-2");
			const t1 = await createTower(url, auth, "tower-1");
			const ev = await sse.nextEvent();
			expect(ev.id).toBe("2");
			expect(ev.event).toBe("tower_created");
			expect(ev.data?.tower_id).toBe("tower-1");
			expect(ev.data?.data).toEqual(t1);
		} finally {
			sse.close();
		}

		const replay = await openSse(`${url}/api/v1/events?tower_id=tower-1`, { ...auth, "Last-Event-ID": "0" });
		try {
			const ev = await replay.nextEvent();
			expect(ev.id).toBe("2");
			expect(ev.data?.tower_id).toBe("tower-1");
		} finally {
			replay.close();
		}
	});

	test("SSE replays missed events by Last-Event-ID across SIGKILL and restart then continues live", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const sse1 = await openSse(`${first.url}/api/v1/events`, first.auth);
		await createTower(first.url, first.auth, "tower-1");
		const ev1 = await sse1.nextEvent();
		expect(ev1.id).toBe("1");
		sse1.close();

		first.proc.kill("SIGKILL");
		await first.proc.exited;

		const second = await startServer(home);
		await createTower(second.url, second.auth, "tower-2");
		await createTower(second.url, second.auth, "tower-3");

		const sse2 = await openSse(`${second.url}/api/v1/events`, { ...second.auth, "Last-Event-ID": "1" });
		try {
			const ev2 = await sse2.nextEvent();
			const ev3 = await sse2.nextEvent();
			expect(ev2.id).toBe("2");
			expect(ev2.data?.tower_id).toBe("tower-2");
			expect(ev3.id).toBe("3");
			expect(ev3.data?.tower_id).toBe("tower-3");

			await createTower(second.url, second.auth, "tower-4");
			const ev4 = await sse2.nextEvent();
			expect(ev4.id).toBe("4");
			expect(ev4.data?.tower_id).toBe("tower-4");
		} finally {
			sse2.close();
		}
	});

	test("SSE emits resync when Last-Event-ID is pruned, invalid, or ahead of head, and replays at pruned_through", async () => {
		const home = mkHome();
		const first = await startServer(home);
		await createTower(first.url, first.auth, "tower-1");
		await createTower(first.url, first.auth, "tower-2");
		await createTower(first.url, first.auth, "tower-3");
		first.proc.kill("SIGKILL");
		await first.proc.exited;

		const second = await startServer(home, { AIRPORT_EVENT_MAX_ROWS: "1" });

		// Cursor behind pruned_through (2) gets resync with history_pruned, then live events.
		const pruned = await openSse(`${second.url}/api/v1/events`, { ...second.auth, "Last-Event-ID": "1" });
		try {
			const r = await pruned.nextEvent();
			expect(r.event).toBe("resync");
			expect(r.id).toBe("3");
			expect(r.data?.data).toEqual({ reason: "history_pruned", latest_id: 3 });

			await createTower(second.url, second.auth, "tower-4");
			const live = await pruned.nextEvent();
			expect(live.id).toBe("4");
			expect(live.data?.tower_id).toBe("tower-4");
		} finally {
			pruned.close();
		}
		// Insert-time pruning moved pruned_through to 3 when tower-4 was created, so cursor 2 now gets history_pruned.
		const insertPruned = await openSse(`${second.url}/api/v1/events`, { ...second.auth, "Last-Event-ID": "2" });
		try {
			const r = await insertPruned.nextEvent();
			expect(r.event).toBe("resync");
			expect(r.id).toBe("4");
			expect(r.data?.data).toEqual({ reason: "history_pruned", latest_id: 4 });
		} finally {
			insertPruned.close();
		}

		// Cursor equal to pruned_through (3) replays event 4 with no resync.
		const boundary = await openSse(`${second.url}/api/v1/events`, { ...second.auth, "Last-Event-ID": "3" });
		try {
			const ev4 = await boundary.nextEvent();
			expect(ev4.event).toBe("tower_created");
			expect(ev4.id).toBe("4");
		} finally {
			boundary.close();
		}

		// Time-based retention pruning (AIRPORT_EVENT_RETENTION_SECS=0) prunes events on restart.
		second.proc.kill("SIGKILL");
		await second.proc.exited;
		await Bun.sleep(5); // Advance wall clock past event 4's timestamp before retention=0 startup prune.
		const third = await startServer(home, { AIRPORT_EVENT_RETENTION_SECS: "0" });
		const timePruned = await openSse(`${third.url}/api/v1/events`, { ...third.auth, "Last-Event-ID": "3" });
		try {
			const r = await timePruned.nextEvent();
			expect(r.event).toBe("resync");
			expect(r.id).toBe("4");
			expect(r.data?.data).toEqual({ reason: "history_pruned", latest_id: 4 });
		} finally {
			timePruned.close();
		}

		for (const badCursor of ["abc", "99"]) {
			const invalid = await openSse(`${third.url}/api/v1/events`, { ...third.auth, "Last-Event-ID": badCursor });
			try {
				const r = await invalid.nextEvent();
				expect(r.event).toBe("resync");
				expect(r.id).toBe("4");
				expect(r.data?.data).toEqual({ reason: "invalid_cursor", latest_id: 4 });
			} finally {
				invalid.close();
			}
		}
	});

	test("SIGTERM closes open SSE streams and exits cleanly", async () => {
		const home = mkHome();
		const { url, proc, auth } = await startServer(home);
		const sse = await openSse(`${url}/api/v1/events`, auth);
		proc.kill("SIGTERM");
		await sse.waitClosed();
		expect(await proc.exited).toBe(0);
	});

	test("every unimplemented contract endpoint answers 501", async () => {
		const home = mkHome();
		const { url } = await startServer(home);
		const routes: [string, string][] = [
			// Workspace
			["GET", "/api/v1/towers/t1/workspace/channels"],
			["POST", "/api/v1/towers/t1/workspace/channels"],
			["GET", "/api/v1/towers/t1/workspace/channels/1"],
			["PATCH", "/api/v1/towers/t1/workspace/channels/1"],
			["POST", "/api/v1/towers/t1/workspace/channels/1/messages"],
			["POST", "/api/v1/towers/t1/workspace/channels/1/archive"],
			["POST", "/api/v1/towers/t1/workspace/messages/1/move"],
			["POST", "/api/v1/towers/t1/workspace/seen"],
			["GET", "/api/v1/towers/t1/workspace/unread"],
			// Tickets & Labels
			["GET", "/api/v1/tickets"],
			["POST", "/api/v1/tickets"],
			["POST", "/api/v1/tickets/release-all"],
			["GET", "/api/v1/tickets/places"],
			["GET", "/api/v1/tickets/1"],
			["POST", "/api/v1/tickets/1/updates"],
			["PATCH", "/api/v1/tickets/1/metadata"],
			["PUT", "/api/v1/tickets/1/assignment"],
			["DELETE", "/api/v1/tickets/1/assignment"],
			["GET", "/api/v1/labels"],
			["PATCH", "/api/v1/labels/bug"],
			// Message Board
			["GET", "/api/v1/towers/t1/message-board/topics"],
			["POST", "/api/v1/towers/t1/message-board/topics"],
			["GET", "/api/v1/message-board/topics/1"],
			["POST", "/api/v1/message-board/topics/1/posts"],
			["POST", "/api/v1/message-board/topics/1/subscribe"],
			["DELETE", "/api/v1/message-board/topics/1/subscribe"],
			// Scratchpad
			["GET", "/api/v1/towers/t1/scratchpad"],
			["POST", "/api/v1/towers/t1/scratchpad"],
			["POST", "/api/v1/towers/t1/scratchpad/1/strike"],
			["POST", "/api/v1/towers/t1/scratchpad/take-up"],
			// Flights, Sessions, Tower & Controller State
			["PATCH", "/api/v1/towers/t1"],
			["GET", "/api/v1/towers/t1/flights"],
			["PUT", "/api/v1/towers/t1/flights/falcon-10"],
			["DELETE", "/api/v1/towers/t1/flights/falcon-10"],
			["GET", "/api/v1/towers/t1/sessions"],
			["POST", "/api/v1/towers/t1/sessions"],
			["DELETE", "/api/v1/towers/t1/sessions"],
			["PATCH", "/api/v1/towers/t1/sessions/s1"],
			["GET", "/api/v1/towers/t1/controller"],
			["PATCH", "/api/v1/towers/t1/controller"],
			["GET", "/api/v1/towers/t1/controller/news"],
			["POST", "/api/v1/towers/t1/controller/read"],
			["POST", "/api/v1/towers/t1/controller/take-up"],
			["GET", "/api/v1/towers/t1/scrub-context"],
			// Flight Plans
			["POST", "/api/v1/plans"],
			["GET", "/api/v1/plans/1"],
			["GET", "/api/v1/plans/by-session/omp-1"],
			["POST", "/api/v1/plans/1/act"],
		];
		for (const [method, route] of routes) {
			const res = await fetch(`${url}${route}`, { method });
			expect(res.status, `${method} ${route}`).toBe(501);
			expect(await res.json(), `${method} ${route}`).toEqual({
				error: "not_implemented",
				message: "not implemented in this stage",
			});
		}
	});
});
