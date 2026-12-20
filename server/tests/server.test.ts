import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { importFixture, runMigrate } from "./import-fixture.ts";

type Tower = components["schemas"]["Tower"];
type ServerEvent = components["schemas"]["ServerEvent"];
type ErrorResponse = components["schemas"]["ErrorResponse"];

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
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "airport-http-"));
	temps.push(dir);
	return dir;
}

async function runCli(args: string[], extraEnv: Record<string, string> = {}) {
	const proc = Bun.spawn([BIN, ...args], {
		env: { ...process.env, ...extraEnv },
		stdout: "pipe",
		stderr: "pipe",
	});
	procs.push(proc);
	return {
		exitCode: await proc.exited,
		stdout: await new Response(proc.stdout as ReadableStream).text(),
		stderr: await new Response(proc.stderr as ReadableStream).text(),
	};
}

async function startServer(home: string, extraEnv: Record<string, string | undefined> = {}) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
	const proc = Bun.spawn([BIN, "serve"], {
		env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_ADMIN_TOKEN_FILE: path.join(home, "human-token"), AIRPORT_BIND: "127.0.0.1:0", ...extraEnv },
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
		body: JSON.stringify({ id, place_key: `/work/repo-${id}`, place_path: `/tmp/${id}` }),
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
		expect(await res.json()).toEqual({ status: "ok", commit: "unknown", api_version: 1 });

		const rebind = await fetch(`${url}/api/v1/health`, { headers: { host: "evil.example:7420" } });
		expect(rebind.status).toBe(403);
		expect(((await rebind.json()) as ErrorResponse).error).toBe("forbidden");

		expect(fs.statSync(path.join(home, "server.url")).mode & 0o777).toBe(0o600);
		expect(fs.statSync(path.join(home, "server.lock")).mode & 0o777).toBe(0o600);
		const dbPath = path.join(home, "airport.db");
		expect(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
		const db = new Database(dbPath, { readonly: true });
		try {
			expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
			const uv = db.query("PRAGMA user_version").get() as { user_version: number };
			expect(uv.user_version).toBeGreaterThanOrEqual(1);
		} finally {
			db.close();
		}
	});

	test("non-loopback bind address is refused on startup", async () => {
		const home = mkHome();
		const proc = Bun.spawn([BIN, "serve"], {
			env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_ADMIN_TOKEN_FILE: path.join(home, "human-token"), AIRPORT_BIND: "0.0.0.0:0" },
			stdout: "pipe",
			stderr: "pipe",
		});
		procs.push(proc);
		expect(await proc.exited).not.toBe(0);
		const stderr = await new Response(proc.stderr as ReadableStream).text();
		expect(stderr).toContain("refusing non-loopback");
		const stdout = await new Response(proc.stdout as ReadableStream).text();
		expect(stdout).toBe("");
		expect(fs.existsSync(path.join(home, "server.url"))).toBe(false);
	});

	test("existing SQLite database with unexpected user_version is refused without modifying file or folder", async () => {
		const home = mkHome();
		const dbPath = path.join(home, "airport.db");
		const db = new Database(dbPath);
		db.exec("PRAGMA user_version = 99");
		db.close();
		fs.chmodSync(dbPath, 0o644);
		fs.chmodSync(home, 0o755);
		const beforeBytes = fs.readFileSync(dbPath);

		const proc = Bun.spawn([BIN, "serve"], {
			env: { ...process.env, AIRPORT_SERVER_HOME: home, AIRPORT_ADMIN_TOKEN_FILE: path.join(home, "human-token"), AIRPORT_BIND: "127.0.0.1:0" },
			stdout: "pipe",
			stderr: "pipe",
		});
		procs.push(proc);
		expect(await proc.exited).toBe(1);
		const stdout = await new Response(proc.stdout as ReadableStream).text();
		const stderr = await new Response(proc.stderr as ReadableStream).text();
		expect(stdout).toBe("");
		expect(stderr).toContain("unsupported database user_version 99");
		expect(fs.statSync(home).mode & 0o777).toBe(0o755);
		expect(fs.statSync(dbPath).mode & 0o777).toBe(0o644);
		expect(fs.readFileSync(dbPath).equals(beforeBytes)).toBe(true);
		expect(fs.readdirSync(home)).toEqual(["airport.db"]);
	});

	async function openLineReader(stream: ReadableStream<Uint8Array>) {
		const reader = stream.getReader();
		const dec = new TextDecoder();
		let buf = "";
		let firstLine = "";
		while (true) {
			const nl = buf.indexOf("\n");
			if (nl !== -1) {
				firstLine = buf.slice(0, nl + 1);
				buf = buf.slice(nl + 1);
				break;
			}
			const { value, done } = await reader.read();
			if (done) {
				firstLine = buf;
				buf = "";
				break;
			}
			buf += dec.decode(value, { stream: true });
		}
		return {
			firstLine,
			drain: async () => {
				try {
					while (true) {
						const { value, done } = await reader.read();
						if (done) break;
						buf += dec.decode(value, { stream: true });
					}
					return buf + dec.decode();
				} finally {
					reader.releaseLock();
				}
			},
		};
	}

	test.each([
		[
			"default database in server home",
			(home: string) => ({
				extraEnv: {} as Record<string, string>,
				createdLine: `airport-server serve: created new empty database in ${home}\n`,
				openedLine: `airport-server serve: opened existing database in ${home}\n`,
			}),
		],
		[
			"AIRPORT_SERVER_DB_PATH outside server home",
			(home: string) => {
				const dbPath = path.join(mkHome(), "custom.db");
				return {
					extraEnv: { AIRPORT_SERVER_DB_PATH: dbPath },
					createdLine: `airport-server serve: created new empty database at ${dbPath} (server home: ${home})\n`,
					openedLine: `airport-server serve: opened existing database at ${dbPath} (server home: ${home})\n`,
				};
			},
		],
	])("serve prints one start line for a new empty database and for an existing one (%s)", async (_label, setup) => {
		const home = mkHome();
		const { extraEnv, createdLine, openedLine } = setup(home);

		for (const expectedLine of [createdLine, openedLine]) {
			const started = await startServer(home, extraEnv);
			const stdout = await openLineReader(started.proc.stdout as ReadableStream<Uint8Array>);
			expect(stdout.firstLine).toBe(expectedLine);
			started.proc.kill("SIGTERM");
			expect(await started.proc.exited).toBe(0);
			expect(await stdout.drain()).toBe("");
			expect(await new Response(started.proc.stderr as ReadableStream).text()).toBe("");
		}
	});

	test("server ignores AIRPORT_HOME and leaves its folder and database untouched", async () => {
		const legacyHome = mkHome();
		const legacyDb = path.join(legacyHome, "airport.db");
		const db = new Database(legacyDb);
		db.exec("PRAGMA user_version = 99");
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
			AIRPORT_ADMIN_TOKEN_FILE: path.join(serverHome, "human-token"),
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
			body: JSON.stringify({ id: "tower-1", place_key: "/work/repo-a", place_path: "/tmp/a" }),
		});
		expect(dup.status).toBe(409);
		expect(((await dup.json()) as ErrorResponse).error).toBe("conflict");

		for (const [body, contentType] of [
			[JSON.stringify({ id: "   ", place_key: "/work/repo-a", place_path: "/tmp/a" }), "application/json"],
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

	test("SIGTERM and SIGINT close open SSE streams, exit cleanly, and remove matching server.url", async () => {
		for (const signal of ["SIGTERM", "SIGINT"] as const) {
			const home = mkHome();
			const { url, proc, auth } = await startServer(home);
			const urlFile = path.join(home, "server.url");
			expect(fs.existsSync(urlFile)).toBe(true);
			const sse = await openSse(`${url}/api/v1/events`, auth);
			proc.kill(signal);
			await sse.waitClosed();
			expect(await proc.exited).toBe(0);
			expect(fs.existsSync(urlFile)).toBe(false);
		}
	});

	test("SIGTERM preserves server.url if another writer replaced its address", async () => {
		const home = mkHome();
		const { proc } = await startServer(home);
		const urlFile = path.join(home, "server.url");
		const replacement = "http://127.0.0.1:9999\n";
		fs.writeFileSync(urlFile, replacement);
		proc.kill("SIGTERM");
		expect(await proc.exited).toBe(0);
		expect(fs.readFileSync(urlFile, "utf8")).toBe(replacement);
	});

	test.each([
		["no subcommand", [], "usage: airport-server <serve|status|openapi|migrate|backup>\n"],
		["unknown subcommand", ["nope"], "usage: airport-server <serve|status|openapi|migrate|backup>\n"],
		["status with extra arg", ["status", "--extra"], "usage: airport-server status\n"],
	])("prints exact usage line for %s", async (_label, args, expectedStderr) => {
		expect(await runCli(args)).toEqual({
			exitCode: 1,
			stdout: "",
			stderr: expectedStderr,
		});
	});

	test("second serve on the same home is refused before any database write and leaves the running server healthy", async () => {
		const home = mkHome();
		const first = await startServer(home);
		const dbPath = path.join(home, "airport.db");
		const urlFile = path.join(home, "server.url");
		const beforeDb = fs.readFileSync(dbPath);
		const beforeUrl = fs.readFileSync(urlFile, "utf8");
		expect(await runCli(["serve"], { AIRPORT_SERVER_HOME: home, AIRPORT_ADMIN_TOKEN_FILE: path.join(home, "human-token"), AIRPORT_BIND: "127.0.0.1:0" })).toEqual({
			exitCode: 1,
			stdout: "",
			stderr: "airport-server serve: server already running for this home\n",
		});
		const untouchedDb = path.join(home, "should-not-be-created.db");
		expect(
			await runCli(["serve"], {
				AIRPORT_SERVER_HOME: home,
				AIRPORT_ADMIN_TOKEN_FILE: path.join(home, "human-token"),
				AIRPORT_SERVER_DB_PATH: untouchedDb,
				AIRPORT_BIND: "127.0.0.1:0",
			}),
		).toEqual({
			exitCode: 1,
			stdout: "",
			stderr: "airport-server serve: server already running for this home\n",
		});
		expect(fs.existsSync(untouchedDb)).toBe(false);
		expect(fs.readFileSync(dbPath).equals(beforeDb)).toBe(true);
		expect(fs.readFileSync(urlFile, "utf8")).toBe(beforeUrl);
		const health = await fetch(`${first.url}/api/v1/health`);
		expect(health.status).toBe(200);
	});

	test("after SIGKILL a new serve acquires the released lock and starts cleanly", async () => {
		const home = mkHome();
		const first = await startServer(home);
		first.proc.kill("SIGKILL");
		await first.proc.exited;

		const second = await startServer(home);
		const health = await fetch(`${second.url}/api/v1/health`);
		expect(health.status).toBe(200);
		expect(await health.json()).toEqual({ status: "ok", commit: "unknown", api_version: 1 });
	});

	test("bind failure removes a newly created server.lock", async () => {
		const homeA = mkHome();
		const { url } = await startServer(homeA);
		const authority = url.replace("http://", "");
		const homeB = mkHome();
		const res = await runCli(["serve"], { AIRPORT_SERVER_HOME: homeB, AIRPORT_ADMIN_TOKEN_FILE: path.join(homeB, "human-token"), AIRPORT_BIND: authority });
		expect(res.exitCode).toBe(1);
		expect(res.stderr).toContain(`bind ${authority}`);
		expect(fs.existsSync(path.join(homeB, "server.lock"))).toBe(false);
	});

	test("openapi and migrate succeed while serve holds the home lock", async () => {
		const home = mkHome();
		await startServer(home);

		const openapi = await runCli(["openapi"], { AIRPORT_SERVER_HOME: home });
		expect(openapi.exitCode).toBe(0);
		expect(JSON.parse(openapi.stdout).openapi).toBeDefined();

		const fixture = importFixture();
		const migrate = runMigrate(
			["--from", fixture.copyDir, "--to", fixture.targetDb],
			{ ...fixture.env, AIRPORT_SERVER_HOME: home },
		);
		expect(migrate.exitCode).toBe(0);
		expect(fs.existsSync(fixture.targetDb)).toBe(true);
	});

	test("status prints the address and exits 0 when running on IPv4 or IPv6", async () => {
		for (const bind of ["127.0.0.1:0", "[::1]:0"]) {
			const home = mkHome();
			const { url } = await startServer(home, { AIRPORT_BIND: bind });
			expect(await runCli(["status"], { AIRPORT_SERVER_HOME: home })).toEqual({
				exitCode: 0,
				stdout: `${url}\n`,
				stderr: "",
			});
		}
	});
	test("status exits 1 with one fixed line when stopped, absent, or stale after SIGKILL", async () => {
		const missingHome = path.join(mkHome(), "does-not-exist");
		const emptyHome = mkHome();
		const stoppedHome = mkHome();
		const stopped = await startServer(stoppedHome);
		stopped.proc.kill("SIGTERM");
		await stopped.proc.exited;

		const killedHome = mkHome();
		const killed = await startServer(killedHome);
		killed.proc.kill("SIGKILL");
		await killed.proc.exited;
		expect(fs.existsSync(path.join(killedHome, "server.url"))).toBe(true);

		// Unlocked home whose server.url points at a live healthy server must still report not running.
		const live = await startServer(mkHome());
		const unlockedHome = mkHome();
		fs.writeFileSync(path.join(unlockedHome, "server.lock"), "");
		fs.writeFileSync(path.join(unlockedHome, "server.url"), `${live.url}\n`);

		for (const home of [missingHome, emptyHome, stoppedHome, killedHome, unlockedHome]) {
			expect(await runCli(["status"], { AIRPORT_SERVER_HOME: home })).toEqual({
				exitCode: 1,
				stdout: "",
				stderr: "airport-server status: not running\n",
			});
		}
		expect(fs.existsSync(missingHome)).toBe(false);
		expect(fs.readdirSync(emptyHome)).toEqual([]);
	});

	test("status exits 1 when lock is held but server.url is missing, non-loopback, closed, unhealthy, or silent", async () => {
		const home = mkHome();
		await startServer(home);
		const urlPath = path.join(home, "server.url");

		const nonLoopbackHealthy = Bun.serve({
			hostname: "0.0.0.0",
			port: 0,
			fetch: () => new Response(JSON.stringify({ status: "ok" }), { status: 200 }),
		});
		const badStatus = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response(JSON.stringify({ status: "ok" }), { status: 503 }),
		});
		const badBody = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch: () => new Response(JSON.stringify({ status: "degraded" }), { status: 200 }),
		});
		const silent = Bun.listen({
			hostname: "127.0.0.1",
			port: 0,
			socket: { data() {} },
		});
		try {
			const cases: [string, string | null][] = [
				["missing server.url", null],
				["non-loopback url", `http://0.0.0.0:${nonLoopbackHealthy.port}\n`],
				["closed loopback port", "http://127.0.0.1:1\n"],
				["non-200 health response", `http://127.0.0.1:${badStatus.port}\n`],
				["non-ok health payload", `http://127.0.0.1:${badBody.port}\n`],
				["silent listener timing out", `http://127.0.0.1:${silent.port}\n`],
			];
			for (const [label, content] of cases) {
				if (content === null) fs.rmSync(urlPath, { force: true });
				else fs.writeFileSync(urlPath, content);
				expect(await runCli(["status"], { AIRPORT_SERVER_HOME: home }), label).toEqual({
					exitCode: 1,
					stdout: "",
					stderr: "airport-server status: not running\n",
				});
			}
		} finally {
			nonLoopbackHealthy.stop(true);
			badStatus.stop(true);
			badBody.stop(true);
			silent.stop(true);
		}
	});
	test("every unimplemented contract endpoint requires auth and answers 501 when authorized", async () => {
		const home = mkHome();
		const { url, auth } = await startServer(home);
		const routes: [string, string][] = [
			["PATCH", "/api/v1/towers/t1/workspace/channels/1"],
			["POST", "/api/v1/towers/t1/workspace/channels/1/archive"],
			["POST", "/api/v1/towers/t1/workspace/messages/1/move"],
		];
		for (const [method, route] of routes) {
			expect((await fetch(`${url}${route}`, { method })).status, `unauth ${method} ${route}`).toBe(401);
			const res = await fetch(`${url}${route}`, { method, headers: auth });
			expect(res.status, `${method} ${route}`).toBe(501);
			expect(await res.json(), `${method} ${route}`).toEqual({
				error: "not_implemented",
				message: "not implemented in this stage",
			});
		}
	});

	test("scheduled restart exits cleanly while idle even with an open SSE stream", async () => {
		const home = mkHome();
		const { url, proc, auth } = await startServer(home, {
			AIRPORT_SERVER_MANAGED: "1",
			AIRPORT_RESTART_INTERVAL_SECS: "1",
		});
		const sse = await openSse(`${url}/api/v1/events`, auth);
		try {
			const exitCode = await Promise.race([
				proc.exited,
				Bun.sleep(3500).then(() => null),
			]);
			expect(exitCode).toBe(0);
			await sse.waitClosed();
			const stderr = await new Response(proc.stderr as ReadableStream).text();
			expect(stderr).toContain("airport-server serve: restarting on schedule");
			expect(fs.existsSync(path.join(home, "server.url"))).toBe(false);

			// Fresh server on the same home must acquire server.lock and start cleanly.
			const restarted = await startServer(home, {
				AIRPORT_SERVER_MANAGED: undefined,
				AIRPORT_RESTART_INTERVAL_SECS: undefined,
			});
			expect((await fetch(`${restarted.url}/api/v1/health`)).status).toBe(200);
		} finally {
			sse.close();
		}
	});

	test("scheduled restart waits for an in-flight delivery request and never cuts it", async () => {
		const home = mkHome();
		const { url, proc, auth } = await startServer(home, {
			AIRPORT_SERVER_MANAGED: "1",
			AIRPORT_RESTART_INTERVAL_SECS: "1",
		});
		await createTower(url, auth, "t1");
		const mintRes = await fetch(`${url}/api/v1/tokens`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({
				role: "controller",
				tower_id: "t1",
				flight_id: null,
				terminal_key: "controller:t1",
			}),
		});
		expect(mintRes.status).toBe(201);
		const minted = (await mintRes.json()) as components["schemas"]["MintTokenResponse"];
		const ctrlAuth = { authorization: `Bearer ${fs.readFileSync(minted.token_file, "utf8").trim()}` };

		const waitReq = fetch(`${url}/api/v1/deliveries?wait=true`, {
			method: "POST",
			headers: { ...auth, "content-type": "application/json" },
			body: JSON.stringify({
				tower_id: "t1",
				terminal_key: "controller:t1",
				kind: "workspace_send_now",
				sender: "human",
				payload: { channel_id: 1, message_ids: [10] },
				ttl_ms: 2000,
			}),
		});

		// Past the 1s scheduled restart interval, the server must still be running.
		await Bun.sleep(1300);
		expect(proc.exitCode).toBeNull();

		const listRes = await fetch(`${url}/api/v1/deliveries?tower_id=t1&terminal_key=controller:t1`, {
			headers: ctrlAuth,
		});
		expect(listRes.status).toBe(200);
		const listed = (await listRes.json()) as components["schemas"]["DeliveryListResponse"];
		expect(listed.deliveries.length).toBe(1);
		const deliveryId = listed.deliveries[0]!.id;

		expect(
			(await fetch(`${url}/api/v1/deliveries/${deliveryId}/claim`, { method: "POST", headers: ctrlAuth })).status,
		).toBe(200);
		expect(
			(
				await fetch(`${url}/api/v1/deliveries/${deliveryId}/ack`, {
					method: "POST",
					headers: { ...ctrlAuth, "content-type": "application/json" },
					body: JSON.stringify({ mode: "idle_started" }),
				})
			).status,
		).toBe(200);

		const waitRes = await waitReq;
		expect(waitRes.status).toBe(200);
		const waitData = (await waitRes.json()) as components["schemas"]["CreateDeliveryResponse"];
		expect(waitData.outcome).toBe("idle_started");

		const exitCode = await Promise.race([
			proc.exited,
			Bun.sleep(2500).then(() => null),
		]);
		expect(exitCode).toBe(0);
		const stderr = await new Response(proc.stderr as ReadableStream).text();
		expect(stderr).toContain("airport-server serve: restarting on schedule");
	});

	test.each<[string, Record<string, string | undefined>]>([
		["unmanaged", { AIRPORT_SERVER_MANAGED: undefined, AIRPORT_RESTART_INTERVAL_SECS: "1" }],
		["managed interval 0", { AIRPORT_SERVER_MANAGED: "1", AIRPORT_RESTART_INTERVAL_SECS: "0" }],
	])("scheduled restart stays disabled when %s", async (label, env) => {
		const home = mkHome();
		const { url, proc } = await startServer(home, env);
		await Bun.sleep(1400);
		expect(proc.exitCode, label).toBeNull();
		expect((await fetch(`${url}/api/v1/health`)).status, label).toBe(200);
		proc.kill("SIGTERM");
		expect(await proc.exited, label).toBe(0);
		const stderr = await new Response(proc.stderr as ReadableStream).text();
		expect(stderr, label).not.toContain("restarting on schedule");
	});

	test("SIGTERM while managed exits cleanly without logging a scheduled restart", async () => {
		const home = mkHome();
		const { proc } = await startServer(home, {
			AIRPORT_SERVER_MANAGED: "1",
			AIRPORT_RESTART_INTERVAL_SECS: "60",
		});
		proc.kill("SIGTERM");
		expect(await proc.exited).toBe(0);
		expect(fs.existsSync(path.join(home, "server.url"))).toBe(false);
		const stderr = await new Response(proc.stderr as ReadableStream).text();
		expect(stderr).not.toContain("restarting on schedule");
	});
});
