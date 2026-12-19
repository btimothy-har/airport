import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { api, bearer, mkTicket, mkTower } from "./tickets-fixture.ts";
type Ticket = components["schemas"]["Ticket"];
type TicketView = components["schemas"]["TicketView"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../target/debug/airport-server");
const FIXED_NOW_2026_12_19 = "1797638400"; // 2026-12-19T00:00:00Z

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

function mkTempDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

function cleanEnv(extra: Record<string, string>): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) {
		if (v === undefined) continue;
		if (
			k === "AIRPORT_SERVER_HOME" ||
			k === "AIRPORT_SERVER_DB_PATH" ||
			k === "AIRPORT_BACKUP_INTERVAL_SECS" ||
			k === "AIRPORT_BACKUP_KEEP" ||
			k === "AIRPORT_BACKUP_NOW_SECS"
		) {
			continue;
		}
		env[k] = v;
	}
	return { ...env, ...extra };
}

async function runCli(args: string[], extraEnv: Record<string, string> = {}, cwd?: string) {
	const proc = Bun.spawn([BIN, ...args], {
		env: cleanEnv(extraEnv),
		cwd,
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

async function startServer(home: string, extraEnv: Record<string, string> = {}) {
	const urlFile = path.join(home, "server.url");
	fs.rmSync(urlFile, { force: true });
	const proc = Bun.spawn([BIN, "serve"], {
		env: cleanEnv({
			AIRPORT_SERVER_HOME: home,
			AIRPORT_BIND: "127.0.0.1:0",
			...extraEnv,
		}),
		stdout: "pipe",
		stderr: "pipe",
	});
	procs.push(proc);

	let stderrBuf = "";
	const stderrDone = (async () => {
		const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
		const dec = new TextDecoder();
		try {
			while (true) {
				const { value, done } = await reader.read();
				if (done) break;
				stderrBuf += dec.decode(value, { stream: true });
			}
		} catch {
			// Stream closed on process exit.
		}
	})();

	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		if (fs.existsSync(urlFile)) {
			const url = fs.readFileSync(urlFile, "utf8").trim();
			if (url) {
				let healthy = false;
				try {
					const r = await fetch(`${url}/api/v1/health`);
					healthy = r.ok;
				} catch {
					// Server socket not ready yet; retry until deadline.
				}
				if (healthy) {
					const tokenPath = path.join(home, "human-token");
					const token = fs.existsSync(tokenPath) ? fs.readFileSync(tokenPath, "utf8").trim() : "";
					return {
						url,
						proc,
						token,
						stderr: () => stderrBuf,
						stop: async () => {
							proc.kill("SIGTERM");
							const exitCode = await proc.exited;
							await stderrDone;
							return exitCode;
						},
					};
				}
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20);
	}
	await stderrDone;
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderrBuf}`);
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000, label = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(20);
	}
	throw new Error(`timed out waiting for ${label}`);
}

function fileMode(p: string): number {
	return fs.statSync(p).mode & 0o777;
}

function checkIntegrity(dbPath: string): string {
	const db = new Database(dbPath, { readonly: true });
	try {
		const row = db.query("PRAGMA integrity_check").get() as { integrity_check: string };
		return row.integrity_check;
	} finally {
		db.close();
	}
}

async function restoreAndFetchTicket(backupPath: string, ticketId: number, token: string): Promise<Ticket> {
	const homeB = mkTempDir("airport-backup-restore-");
	const target = path.join(homeB, "airport.db");
	fs.copyFileSync(backupPath, target);
	fs.chmodSync(target, 0o600);
	const srvB = await startServer(homeB, { AIRPORT_BACKUP_INTERVAL_SECS: "0" });
	const fetched = await api<TicketView>(srvB.url, `/api/v1/tickets/${ticketId}`, "GET", bearer(token));
	expect(fetched.status).toBe(200);
	return fetched.body.ticket;
}

describe("airport-server backup command", () => {
	test("backs up a running WAL-mode server database with mode 0600 and restores into a fresh home", async () => {
		const homeA = mkTempDir("airport-backup-src-");
		const outDir = mkTempDir("airport-backup-out-");
		const dest = path.join(outDir, "copy.db");

		const srvA = await startServer(homeA, { AIRPORT_BACKUP_INTERVAL_SECS: "0" });
		await mkTower(srvA.url, srvA.token, "t1");
		const created = await mkTicket(srvA.url, srvA.token, { title: "Saved ticket", body: "Live WAL data" });

		const res = await runCli(["backup", dest], { AIRPORT_SERVER_HOME: homeA });
		expect(res.exitCode).toBe(0);
		expect(res.stdout).toBe("");
		expect(res.stderr).toBe("");
		expect(fs.existsSync(dest)).toBe(true);
		expect(fileMode(dest)).toBe(0o600);
		expect(fs.existsSync(`${dest}-wal`)).toBe(false);
		expect(fs.existsSync(`${dest}-shm`)).toBe(false);
		expect(checkIntegrity(dest)).toBe("ok");

		const restored = await restoreAndFetchTicket(dest, created.id, srvA.token);
		expect(restored.title).toBe("Saved ticket");
	});

	test("backs up a stopped server database with mode 0600 and restores into a fresh home", async () => {
		const homeA = mkTempDir("airport-backup-stop-src-");
		const outDir = mkTempDir("airport-backup-stop-out-");
		const dest = path.join(outDir, "offline.db");

		const srvA = await startServer(homeA, { AIRPORT_BACKUP_INTERVAL_SECS: "0" });
		await mkTower(srvA.url, srvA.token, "t1");
		const created = await mkTicket(srvA.url, srvA.token, { title: "Offline ticket" });
		expect(await srvA.stop()).toBe(0);

		const res = await runCli(["backup", dest], { AIRPORT_SERVER_HOME: homeA });
		expect(res.exitCode).toBe(0);
		expect(fileMode(dest)).toBe(0o600);
		expect(checkIntegrity(dest)).toBe("ok");

		const restored = await restoreAndFetchTicket(dest, created.id, srvA.token);
		expect(restored.title).toBe("Offline ticket");
	});

	test("respects AIRPORT_SERVER_DB_PATH when backing up a database outside server home", async () => {
		const homeA = mkTempDir("airport-backup-dbpath-home-");
		const dbDir = mkTempDir("airport-backup-dbpath-db-");
		const outDir = mkTempDir("airport-backup-dbpath-out-");
		const customDb = path.join(dbDir, "custom.db");
		const dest = path.join(outDir, "from-custom.db");

		const srv = await startServer(homeA, {
			AIRPORT_SERVER_DB_PATH: customDb,
			AIRPORT_BACKUP_INTERVAL_SECS: "0",
		});
		await mkTower(srv.url, srv.token, "t1");
		const created = await mkTicket(srv.url, srv.token, { title: "Custom path ticket" });
		expect(await srv.stop()).toBe(0);

		const res = await runCli(["backup", dest], {
			AIRPORT_SERVER_HOME: homeA,
			AIRPORT_SERVER_DB_PATH: customDb,
		});
		expect(res.exitCode).toBe(0);
		expect(fileMode(dest)).toBe(0o600);

		const restored = await restoreAndFetchTicket(dest, created.id, srv.token);
		expect(restored.title).toBe("Custom path ticket");
	});

	test.each([
		["regular file", "file"],
		["directory", "dir"],
		["dangling symlink", "symlink"],
	] as const)("refuses an existing %s destination and leaves it untouched", async (_label, kind) => {
		const home = mkTempDir("airport-backup-exist-home-");
		const outDir = mkTempDir("airport-backup-exist-out-");
		const srv = await startServer(home, { AIRPORT_BACKUP_INTERVAL_SECS: "0" });
		expect(await srv.stop()).toBe(0);

		const dest = path.join(outDir, `existing-${kind}`);
		if (kind === "file") {
			fs.writeFileSync(dest, "keep-me");
		} else if (kind === "dir") {
			fs.mkdirSync(dest);
		} else {
			fs.symlinkSync(path.join(outDir, "nonexistent-target"), dest);
		}

		const res = await runCli(["backup", dest], { AIRPORT_SERVER_HOME: home });
		expect(res.exitCode).toBe(1);
		expect(res.stderr).toContain("airport-server backup:");
		expect(res.stderr).toContain("already exists");

		if (kind === "file") {
			expect(fs.readFileSync(dest, "utf8")).toBe("keep-me");
		} else if (kind === "dir") {
			expect(fs.statSync(dest).isDirectory()).toBe(true);
		} else {
			expect(fs.lstatSync(dest).isSymbolicLink()).toBe(true);
		}
	});

	test("refuses a missing source database without creating one", async () => {
		const emptyHome = mkTempDir("airport-backup-empty-");
		const outDir = mkTempDir("airport-backup-empty-out-");
		const dest = path.join(outDir, "out.db");

		const res = await runCli(["backup", dest], { AIRPORT_SERVER_HOME: emptyHome });
		expect(res.exitCode).toBe(1);
		expect(res.stderr).toStartWith("airport-server backup:");
		expect(fs.existsSync(path.join(emptyHome, "airport.db"))).toBe(false);
		expect(fs.existsSync(dest)).toBe(false);
	});

	test("refuses a missing destination parent directory without creating it", async () => {
		const home = mkTempDir("airport-backup-parent-home-");
		const outDir = mkTempDir("airport-backup-parent-out-");
		const srv = await startServer(home, { AIRPORT_BACKUP_INTERVAL_SECS: "0" });
		expect(await srv.stop()).toBe(0);

		const missingParent = path.join(outDir, "no-such-dir");
		const res = await runCli(["backup", path.join(missingParent, "out.db")], { AIRPORT_SERVER_HOME: home });
		expect(res.exitCode).toBe(1);
		expect(res.stderr).toStartWith("airport-server backup:");
		expect(fs.existsSync(missingParent)).toBe(false);
	});

	test.each([
		["missing destination", ["backup"]],
		["extra arguments", ["backup", "a.db", "b.db"]],
		["empty destination", ["backup", ""]],
	] as const)("prints usage on %s", async (_label, args) => {
		const home = mkTempDir("airport-backup-args-");
		const res = await runCli([...args], { AIRPORT_SERVER_HOME: home });
		expect(res.exitCode).toBe(1);
		expect(res.stderr.trim()).toBe("usage: airport-server backup <destination>");
	});

	test("backs up to a bare filename in the current working directory and leaves no staging dir", async () => {
		const home = mkTempDir("airport-backup-rel-home-");
		const workDir = mkTempDir("airport-backup-rel-cwd-");
		const srv = await startServer(home, { AIRPORT_BACKUP_INTERVAL_SECS: "0" });
		expect(await srv.stop()).toBe(0);

		const res = await runCli(["backup", "copy.db"], { AIRPORT_SERVER_HOME: home }, workDir);
		expect(res.exitCode).toBe(0);
		const dest = path.join(workDir, "copy.db");
		expect(fileMode(dest)).toBe(0o600);
		expect(checkIntegrity(dest)).toBe("ok");
		expect(fs.readdirSync(workDir)).toEqual(["copy.db"]);
	});

	test("recovers and backs up an uncheckpointed WAL database left after SIGKILL", async () => {
		const homeA = mkTempDir("airport-backup-kill-src-");
		const outDir = mkTempDir("airport-backup-kill-out-");
		const dest = path.join(outDir, "after-kill.db");

		const srvA = await startServer(homeA, { AIRPORT_BACKUP_INTERVAL_SECS: "0" });
		await mkTower(srvA.url, srvA.token, "t1");
		const created = await mkTicket(srvA.url, srvA.token, { title: "WAL ticket" });
		srvA.proc.kill("SIGKILL");
		await srvA.proc.exited;
		expect(fs.existsSync(path.join(homeA, "airport.db-wal"))).toBe(true);

		const res = await runCli(["backup", dest], { AIRPORT_SERVER_HOME: homeA });
		expect(res.exitCode).toBe(0);
		expect(fileMode(dest)).toBe(0o600);
		const restored = await restoreAndFetchTicket(dest, created.id, srvA.token);
		expect(restored.title).toBe("WAL ticket");
	});

	test("refuses a destination that has a stale SQLite sidecar beside it", async () => {
		const home = mkTempDir("airport-backup-sidecar-home-");
		const outDir = mkTempDir("airport-backup-sidecar-out-");
		const srv = await startServer(home, { AIRPORT_BACKUP_INTERVAL_SECS: "0" });
		expect(await srv.stop()).toBe(0);

		const dest = path.join(outDir, "copy.db");
		fs.writeFileSync(`${dest}-wal`, "stale-wal");

		const res = await runCli(["backup", dest], { AIRPORT_SERVER_HOME: home });
		expect(res.exitCode).toBe(1);
		expect(res.stderr).toContain("airport-server backup:");
		expect(res.stderr).toContain("sidecar");
		expect(fs.existsSync(dest)).toBe(false);
	});
});

describe("airport-server serve daily backups", () => {
	test("writes today's UTC-dated backup soon after start with mode 0600 inside 0700 backups/", async () => {
		const home = mkTempDir("airport-daily-start-");
		const backupsDir = path.join(home, "backups");
		const todayFile = path.join(backupsDir, "2026-12-19.db");

		const srv = await startServer(home, { AIRPORT_BACKUP_NOW_SECS: FIXED_NOW_2026_12_19 });
		await waitFor(() => fs.existsSync(todayFile), 4000, "initial daily backup");

		expect(fileMode(backupsDir)).toBe(0o700);
		expect(fileMode(todayFile)).toBe(0o600);
		expect(checkIntegrity(todayFile)).toBe("ok");
		expect(srv.stderr()).toBe("");

		const stopStart = Date.now();
		expect(await srv.stop()).toBe(0);
		expect(Date.now() - stopStart).toBeLessThan(2000);
	});

	test("does not overwrite today's existing daily backup on startup", async () => {
		const home = mkTempDir("airport-daily-noop-");
		const backupsDir = path.join(home, "backups");
		fs.mkdirSync(backupsDir, { mode: 0o700 });
		const todayFile = path.join(backupsDir, "2026-12-19.db");
		fs.writeFileSync(todayFile, "existing-today");

		const srv = await startServer(home, { AIRPORT_BACKUP_NOW_SECS: FIXED_NOW_2026_12_19 });
		const health = await fetch(`${srv.url}/api/v1/health`);
		expect(health.status).toBe(200);
		expect(await srv.stop()).toBe(0);
		expect(fs.readFileSync(todayFile, "utf8")).toBe("existing-today");
		expect(srv.stderr()).toBe("");
	});

	test("keeps the newest 7 dated backups by default, prunes older ones, and preserves other files", async () => {
		const home = mkTempDir("airport-daily-prune7-");
		const backupsDir = path.join(home, "backups");
		fs.mkdirSync(backupsDir, { mode: 0o755 });
		fs.chmodSync(backupsDir, 0o755);
		for (let day = 11; day <= 18; day++) {
			fs.writeFileSync(path.join(backupsDir, `2026-12-${day}.db`), `old-${day}`);
		}
		fs.writeFileSync(path.join(backupsDir, "notes.txt"), "keep-unrelated");

		await startServer(home, { AIRPORT_BACKUP_NOW_SECS: FIXED_NOW_2026_12_19 });
		await waitFor(
			() => fs.existsSync(path.join(backupsDir, "2026-12-19.db")) && !fs.existsSync(path.join(backupsDir, "2026-12-12.db")),
			4000,
			"7-day pruning",
		);

		const entries = fs.readdirSync(backupsDir).sort();
		expect(entries).toEqual([
			"2026-12-13.db",
			"2026-12-14.db",
			"2026-12-15.db",
			"2026-12-16.db",
			"2026-12-17.db",
			"2026-12-18.db",
			"2026-12-19.db",
			"notes.txt",
		]);
		expect(fileMode(backupsDir)).toBe(0o700);
		expect(fs.readFileSync(path.join(backupsDir, "notes.txt"), "utf8")).toBe("keep-unrelated");
	});

	test("honours custom AIRPORT_BACKUP_KEEP retention count", async () => {
		const home = mkTempDir("airport-daily-keep2-");
		const backupsDir = path.join(home, "backups");
		fs.mkdirSync(backupsDir, { mode: 0o700 });
		for (const day of [16, 17, 18]) {
			fs.writeFileSync(path.join(backupsDir, `2026-12-${day}.db`), `old-${day}`);
		}

		await startServer(home, {
			AIRPORT_BACKUP_NOW_SECS: FIXED_NOW_2026_12_19,
			AIRPORT_BACKUP_KEEP: "2",
		});
		await waitFor(
			() => fs.existsSync(path.join(backupsDir, "2026-12-19.db")) && !fs.existsSync(path.join(backupsDir, "2026-12-17.db")),
			4000,
			"keep=2 pruning",
		);

		expect(fs.readdirSync(backupsDir).sort()).toEqual(["2026-12-18.db", "2026-12-19.db"]);
	});

	test.each([
		["AIRPORT_BACKUP_INTERVAL_SECS=0", { AIRPORT_BACKUP_INTERVAL_SECS: "0" }],
		["AIRPORT_BACKUP_KEEP=0", { AIRPORT_BACKUP_KEEP: "0" }],
	] as const)("disables automatic backups when %s", async (_label, env) => {
		const home = mkTempDir("airport-daily-off-");
		const srv = await startServer(home, {
			AIRPORT_BACKUP_NOW_SECS: FIXED_NOW_2026_12_19,
			...env,
		});
		const health = await fetch(`${srv.url}/api/v1/health`);
		expect(health.status).toBe(200);
		expect(await srv.stop()).toBe(0);
		expect(fs.existsSync(path.join(home, "backups"))).toBe(false);
		expect(srv.stderr()).toBe("");
	});

	test("writes today's UTC backup using the real clock when AIRPORT_BACKUP_NOW_SECS is unset", async () => {
		const home = mkTempDir("airport-daily-realclock-");
		const backupsDir = path.join(home, "backups");
		const beforeDate = new Date().toISOString().slice(0, 10);

		await startServer(home);
		await waitFor(
			() =>
				fs.existsSync(backupsDir) &&
				fs.readdirSync(backupsDir).some((name) => /^\d{4}-\d{2}-\d{2}\.db$/.test(name)),
			4000,
			"real-clock daily backup",
		);

		const afterDate = new Date().toISOString().slice(0, 10);
		const files = fs.readdirSync(backupsDir).filter((name) => name.endsWith(".db"));
		expect(files.length).toBe(1);
		expect([`${beforeDate}.db`, `${afterDate}.db`]).toContain(files[0]);
	});

	test("logs a single-line error, keeps serving, and recovers on the next interval", async () => {
		const home = mkTempDir("airport-daily-fail-");
		// Place a regular file where <home>/backups/ must be a directory.
		const backupsPath = path.join(home, "backups");
		fs.writeFileSync(backupsPath, "blocking-file");

		const srv = await startServer(home, {
			AIRPORT_BACKUP_NOW_SECS: FIXED_NOW_2026_12_19,
			AIRPORT_BACKUP_INTERVAL_SECS: "1",
		});
		await waitFor(() => srv.stderr().includes("airport-server backup:"), 4000, "backup error log");

		const firstLines = srv.stderr().trim().split("\n");
		expect(firstLines[0]).toStartWith("airport-server backup: ");

		// Server continues serving normally.
		const health = await fetch(`${srv.url}/api/v1/health`);
		expect(health.status).toBe(200);
		await mkTower(srv.url, srv.token, "t1");
		const ticket = await mkTicket(srv.url, srv.token, { title: "Still serving" });
		expect(ticket.title).toBe("Still serving");

		// Unblock backups/ and confirm the loop retries on the next 1s interval and succeeds.
		fs.unlinkSync(backupsPath);
		const recovered = path.join(backupsPath, "2026-12-19.db");
		await waitFor(() => fs.existsSync(recovered), 4000, "recovered daily backup");
		expect(fileMode(recovered)).toBe(0o600);
		expect(checkIntegrity(recovered)).toBe("ok");
	});
});
