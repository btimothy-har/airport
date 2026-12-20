import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { testServerEnv } from "../../testing/server.ts";
import type { components } from "../../client/schema.d.ts";
import { api, bearer, mkTicket, mkTower } from "./tickets-fixture.ts";

type Ticket = components["schemas"]["Ticket"];
type TicketView = components["schemas"]["TicketView"];

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const FIXED_NOW = "1797638400"; // 2026-12-19T00:00:00Z
const STRIPPED_ENV: Record<string, true> = {
	AIRPORT_SERVER_HOME: true, AIRPORT_SERVER_DB_PATH: true, AIRPORT_BACKUP_KEEP: true, AIRPORT_BACKUP_NOW_SECS: true,
};
const temps: string[] = [];
const procs: Bun.Subprocess[] = [];

afterEach(async () => {
	while (procs.length) {
		const p = procs.pop()!;
		try { p.kill("SIGKILL"); await p.exited; } catch { /* Subprocess may already have exited. */ }
	}
	while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

function mkDir(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	temps.push(dir);
	return dir;
}

function cleanEnv(extra: Record<string, string>): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !STRIPPED_ENV[k]) env[k] = v;
	return { ...env, ...extra };
}

async function runCli(args: string[], extraEnv: Record<string, string> = {}, cwd?: string) {
	const proc = Bun.spawn([BIN, ...args], { env: cleanEnv(extraEnv), cwd, stdout: "pipe", stderr: "pipe" });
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
		env: testServerEnv(home, { AIRPORT_BACKUP_KEEP: undefined, AIRPORT_BACKUP_NOW_SECS: undefined, ...extraEnv }),
		stdout: "pipe", stderr: "pipe",
	});
	procs.push(proc);
	let stderrBuf = "";
	const stderrDone = (async () => {
		const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
		const dec = new TextDecoder();
		try {
			for (let r = await reader.read(); !r.done; r = await reader.read()) stderrBuf += dec.decode(r.value, { stream: true });
		} catch { /* Stream closed on exit. */ }
	})();
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		const url = fs.existsSync(urlFile) ? fs.readFileSync(urlFile, "utf8").trim() : "";
		if (url) {
			let ok = false;
			try { ok = (await fetch(`${url}/api/v1/health`)).ok; } catch { /* Socket not ready yet. */ }
			if (ok) {
				const tokPath = path.join(home, "human-token");
				const token = fs.existsSync(tokPath) ? fs.readFileSync(tokPath, "utf8").trim() : "";
				return {
					url, proc, token, stderr: () => stderrBuf,
					stop: async () => { proc.kill("SIGTERM"); const code = await proc.exited; await stderrDone; return code; },
				};
			}
		}
		if (proc.exitCode !== null) break;
		await Bun.sleep(20);
	}
	await stderrDone;
	throw new Error(`server failed to start (exit=${proc.exitCode}): ${stderrBuf}`);
}

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
	const deadline = Date.now() + 4000;
	while (Date.now() < deadline) { if (predicate()) return; await Bun.sleep(20); }
	throw new Error(`timed out waiting for ${label}`);
}

const fileMode = (p: string): number => fs.statSync(p).mode & 0o777;

function checkIntegrity(dbPath: string): string {
	const db = new Database(dbPath, { readonly: true });
	try {
		const row = db.query("PRAGMA integrity_check").get() as { integrity_check: string };
		return row.integrity_check;
	} finally { db.close(); }
}

async function restoreAndFetchTicket(backupPath: string, ticketId: number, token: string): Promise<Ticket> {
	const homeB = mkDir("airport-backup-restore-");
	const target = path.join(homeB, "airport.db");
	fs.copyFileSync(backupPath, target);
	fs.chmodSync(target, 0o600);
	const srvB = await startServer(homeB, { AIRPORT_BACKUP_KEEP: "0" });
	const fetched = await api<TicketView>(srvB.url, `/api/v1/tickets/${ticketId}`, "GET", bearer(token));
	expect(fetched.status).toBe(200);
	return fetched.body.ticket;
}

describe("airport-server backup command", () => {
	test.each([
		["running WAL server", "running"],
		["stopped server", "stopped"],
		["crash-left WAL after SIGKILL", "killed"],
		["custom AIRPORT_SERVER_DB_PATH", "db_path"],
	] as const)("backs up a %s with mode 0600 and restores into a fresh home", async (_label, mode) => {
		const homeA = mkDir("airport-backup-src-");
		const outDir = mkDir("airport-backup-out-");
		const dest = path.join(outDir, `${mode}.db`);
		const customDb = mode === "db_path" ? path.join(mkDir("airport-backup-db-"), "custom.db") : undefined;
		const env: Record<string, string> = { AIRPORT_BACKUP_KEEP: "0" };
		if (customDb) env.AIRPORT_SERVER_DB_PATH = customDb;

		const srvA = await startServer(homeA, env);
		await mkTower(srvA.url, srvA.token, "t1");
		const created = await mkTicket(srvA.url, srvA.token, { title: `Ticket ${mode}` });

		if (mode === "stopped" || mode === "db_path") {
			expect(await srvA.stop()).toBe(0);
		} else if (mode === "killed") {
			srvA.proc.kill("SIGKILL");
			await srvA.proc.exited;
			expect(fs.existsSync(path.join(homeA, "airport.db-wal"))).toBe(true);
		}

		const cliEnv: Record<string, string> = { AIRPORT_SERVER_HOME: homeA };
		if (customDb) cliEnv.AIRPORT_SERVER_DB_PATH = customDb;
		const res = await runCli(["backup", dest], cliEnv);
		expect(res).toEqual({ exitCode: 0, stdout: "", stderr: "" });
		expect(fileMode(dest)).toBe(0o600);
		expect(fs.existsSync(`${dest}-wal`)).toBe(false);
		expect(fs.existsSync(`${dest}-shm`)).toBe(false);
		expect(checkIntegrity(dest)).toBe("ok");

		const restored = await restoreAndFetchTicket(dest, created.id, srvA.token);
		expect(restored.title).toBe(`Ticket ${mode}`);
	});

	test("backs up to a bare filename in cwd and leaves no staging directory", async () => {
		const home = mkDir("airport-backup-rel-home-");
		const workDir = mkDir("airport-backup-rel-cwd-");
		const srv = await startServer(home, { AIRPORT_BACKUP_KEEP: "0" });
		expect(await srv.stop()).toBe(0);

		const res = await runCli(["backup", "copy.db"], { AIRPORT_SERVER_HOME: home }, workDir);
		expect(res.exitCode).toBe(0);
		expect(fileMode(path.join(workDir, "copy.db"))).toBe(0o600);
		expect(checkIntegrity(path.join(workDir, "copy.db"))).toBe("ok");
		expect(fs.readdirSync(workDir)).toEqual(["copy.db"]);
	});

	test.each([
		["existing file", "file", "already exists"],
		["existing directory", "dir", "already exists"],
		["dangling symlink", "symlink", "already exists"],
		["stale -wal sidecar", "sidecar", "sidecar"],
		["missing source database", "missing_src", "airport-server backup:"],
		["missing destination parent", "missing_parent", "airport-server backup:"],
	] as const)("refuses %s without overwriting or creating side effects", async (_label, kind, expectedErr) => {
		const home = mkDir("airport-backup-refuse-home-");
		const outDir = mkDir("airport-backup-refuse-out-");
		if (kind !== "missing_src") {
			const srv = await startServer(home, { AIRPORT_BACKUP_KEEP: "0" });
			expect(await srv.stop()).toBe(0);
		}

		let dest = path.join(outDir, `target-${kind}.db`);
		if (kind === "file") fs.writeFileSync(dest, "keep-me");
		else if (kind === "dir") fs.mkdirSync(dest);
		else if (kind === "symlink") fs.symlinkSync(path.join(outDir, "nope"), dest);
		else if (kind === "sidecar") fs.writeFileSync(`${dest}-wal`, "stale");
		else if (kind === "missing_parent") dest = path.join(outDir, "no-such-dir", "out.db");

		const res = await runCli(["backup", dest], { AIRPORT_SERVER_HOME: home });
		expect(res.exitCode).toBe(1);
		expect(res.stderr).toContain("airport-server backup:");
		expect(res.stderr).toContain(expectedErr);
		if (kind === "file") expect(fs.readFileSync(dest, "utf8")).toBe("keep-me");
		if (kind === "missing_src") expect(fs.existsSync(path.join(home, "airport.db"))).toBe(false);
		if (kind === "missing_parent") expect(fs.existsSync(path.join(outDir, "no-such-dir"))).toBe(false);
		if (kind === "sidecar" || kind === "missing_src") expect(fs.existsSync(dest)).toBe(false);
	});

	test.each([
		["missing destination", ["backup"]],
		["extra arguments", ["backup", "a.db", "b.db"]],
		["empty destination", ["backup", ""]],
	] as const)("prints usage on %s", async (_label, args) => {
		const res = await runCli([...args], { AIRPORT_SERVER_HOME: mkDir("airport-backup-args-") });
		expect(res.exitCode).toBe(1);
		expect(res.stderr.trim()).toBe("usage: airport-server backup <destination>");
	});
});

describe("airport-server serve daily backups", () => {
	test("writes today's UTC backup on start using real clock, cleans stale staging dirs, and stops cleanly", async () => {
		const home = mkDir("airport-daily-start-");
		const backupsDir = path.join(home, "backups");
		const staleStage = path.join(backupsDir, ".airport-backup-stale123");
		fs.mkdirSync(staleStage, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(staleStage, "backup.db"), "partial");
		const beforeDate = new Date().toISOString().slice(0, 10);

		const srv = await startServer(home);
		await waitFor(
			() => {
				const entries = fs.readdirSync(backupsDir);
				return entries.length === 1 && /^\d{4}-\d{2}-\d{2}\.db$/.test(entries[0]!);
			},
			"initial daily backup and staging cleanup",
		);
		const afterDate = new Date().toISOString().slice(0, 10);
		const entries = fs.readdirSync(backupsDir).sort();
		expect(entries.length).toBe(1);
		expect([`${beforeDate}.db`, `${afterDate}.db`]).toContain(entries[0]);
		expect(fs.existsSync(staleStage)).toBe(false);
		expect(fileMode(backupsDir)).toBe(0o700);
		expect(fileMode(path.join(backupsDir, entries[0]!))).toBe(0o600);
		expect(checkIntegrity(path.join(backupsDir, entries[0]!))).toBe("ok");
		expect(srv.stderr()).toBe("");

		const t0 = Date.now();
		expect(await srv.stop()).toBe(0);
		expect(Date.now() - t0).toBeLessThan(2000);
	});

	test("does not overwrite today's existing daily backup on startup", async () => {
		const home = mkDir("airport-daily-noop-");
		const backupsDir = path.join(home, "backups");
		fs.mkdirSync(backupsDir, { mode: 0o700 });
		const todayFile = path.join(backupsDir, "2026-12-19.db");
		fs.writeFileSync(todayFile, "existing-today");

		const srv = await startServer(home, { AIRPORT_BACKUP_NOW_SECS: FIXED_NOW });
		expect((await fetch(`${srv.url}/api/v1/health`)).status).toBe(200);
		expect(await srv.stop()).toBe(0);
		expect(fs.readFileSync(todayFile, "utf8")).toBe("existing-today");
		expect(srv.stderr()).toBe("");
	});

	test.each([
		{
			label: "default keep 7, tightens 0755->0700, ignores non-file dated dir and notes.txt",
			keep: undefined,
			seedFiles: ["2026-12-11.db", "2026-12-12.db", "2026-12-13.db", "2026-12-14.db", "2026-12-15.db", "2026-12-16.db", "2026-12-17.db", "2026-12-18.db", "notes.txt"],
			seedDirs: ["2026-12-10.db"],
			removed: "2026-12-12.db",
			expected: ["2026-12-10.db", "2026-12-13.db", "2026-12-14.db", "2026-12-15.db", "2026-12-16.db", "2026-12-17.db", "2026-12-18.db", "2026-12-19.db", "notes.txt"],
		},
		{
			label: "custom AIRPORT_BACKUP_KEEP=2 and future-dated file does not prune today",
			keep: "2",
			seedFiles: ["2026-12-16.db", "2026-12-17.db", "2026-12-18.db", "2030-01-01.db"],
			seedDirs: [],
			removed: "2026-12-17.db",
			expected: ["2026-12-18.db", "2026-12-19.db", "2030-01-01.db"],
		},
	])("prunes dated backups: $label", async ({ keep, seedFiles, seedDirs, removed, expected }) => {
		const home = mkDir("airport-daily-prune-");
		const backupsDir = path.join(home, "backups");
		fs.mkdirSync(backupsDir, { mode: 0o755 });
		fs.chmodSync(backupsDir, 0o755);
		for (const f of seedFiles) fs.writeFileSync(path.join(backupsDir, f), "old");
		for (const d of seedDirs) fs.mkdirSync(path.join(backupsDir, d));

		const env: Record<string, string> = { AIRPORT_BACKUP_NOW_SECS: FIXED_NOW };
		if (keep) env.AIRPORT_BACKUP_KEEP = keep;
		await startServer(home, env);
		await waitFor(
			() => fs.existsSync(path.join(backupsDir, "2026-12-19.db")) && !fs.existsSync(path.join(backupsDir, removed)),
			"pruning",
		);

		expect(fs.readdirSync(backupsDir).sort()).toEqual([...expected]);
		expect(fileMode(backupsDir)).toBe(0o700);
	});

	test("disables automatic backups when AIRPORT_BACKUP_KEEP=0", async () => {
		const home = mkDir("airport-daily-off-");
		const srv = await startServer(home, { AIRPORT_BACKUP_NOW_SECS: FIXED_NOW, AIRPORT_BACKUP_KEEP: "0" });
		expect((await fetch(`${srv.url}/api/v1/health`)).status).toBe(200);
		expect(await srv.stop()).toBe(0);
		expect(fs.existsSync(path.join(home, "backups"))).toBe(false);
		expect(srv.stderr()).toBe("");
	});

	test("logs a single-line error and keeps serving when backups path is blocked", async () => {
		const home = mkDir("airport-daily-fail-");
		fs.writeFileSync(path.join(home, "backups"), "blocking-file");

		const srv = await startServer(home, { AIRPORT_BACKUP_NOW_SECS: FIXED_NOW });
		await waitFor(() => srv.stderr().includes("airport-server backup:"), "backup error log");

		const lines = srv.stderr().trim().split("\n");
		expect(lines.length).toBe(1);
		expect(lines[0]).toStartWith("airport-server backup: ");
		expect((await fetch(`${srv.url}/api/v1/health`)).status).toBe(200);
		await mkTower(srv.url, srv.token, "t1");
		const ticket = await mkTicket(srv.url, srv.token, { title: "Still serving" });
		expect(ticket.title).toBe("Still serving");
	});
});
