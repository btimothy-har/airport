import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
const TICKET_FILE = "airport.db";
const SCRATCHPAD_FILE = "scratchpad.db";

const V3_TICKET_SCHEMA = `
CREATE TABLE tickets (id INTEGER PRIMARY KEY, repo TEXT NOT NULL, repoLabel TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'new', rank INTEGER, filedBy TEXT NOT NULL, holder TEXT, claimedAt INTEGER, branch TEXT, pull TEXT, closedAs TEXT, parent INTEGER, noted INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, updated INTEGER NOT NULL);
CREATE TABLE notes (id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX notes_ticket ON notes (ticket);
CREATE INDEX tickets_parent ON tickets (parent);
CREATE TABLE sessions (key TEXT PRIMARY KEY, terminal TEXT NOT NULL, worktree TEXT, omp TEXT);
CREATE TABLE controllers (space TEXT PRIMARY KEY, watch INTEGER, logCursor INTEGER, messageCursor INTEGER);
CREATE TABLE log (id INTEGER PRIMARY KEY AUTOINCREMENT, ticket INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, author TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
CREATE TABLE conditions (space TEXT NOT NULL, flight TEXT NOT NULL, condition TEXT NOT NULL, PRIMARY KEY (space, flight));
CREATE INDEX log_ticket ON log (ticket);
CREATE TABLE waits (ticket INTEGER NOT NULL, waitsFor INTEGER NOT NULL, PRIMARY KEY (ticket, waitsFor));
CREATE TABLE labels (name TEXT PRIMARY KEY, colour TEXT NOT NULL);
CREATE TABLE tagged (ticket INTEGER NOT NULL, label TEXT NOT NULL, PRIMARY KEY (ticket, label));
CREATE TABLE flight_plans (id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, state TEXT NOT NULL, holds INTEGER NOT NULL, doc TEXT NOT NULL);
CREATE UNIQUE INDEX flight_plans_open ON flight_plans (session) WHERE state IN ('active', 'held');
CREATE INDEX flight_plans_session ON flight_plans (session);
`;

const V1_SCRATCHPAD_SCHEMA = `
CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, space TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, standingRule INTEGER NOT NULL DEFAULT 0, struck INTEGER, reason TEXT, evidence TEXT);
CREATE INDEX entries_space ON entries (space);
`;

interface TowerFields {
	repo?: { key: string; label: string; main: string; folder?: true };
	controller?: { terminal: string; tab: string; since: number; launched: number };
}

function openFrozenDb(file: string, version: number, schema: string): Database {
	try { fs.closeSync(fs.openSync(file, "wx", 0o600)); } catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
	}
	const db = new Database(file, { create: true });
	try {
		db.run("PRAGMA journal_mode = WAL");
		if (db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version === 0) {
			db.run(schema);
			db.run(`PRAGMA user_version = ${version}`);
		}
		return db;
	} catch (error) {
		db.close();
		throw error;
	}
}

const openTicketDb = (file: string): Database => openFrozenDb(file, 3, V3_TICKET_SCHEMA);
const openScratchpadDb = (file: string): Database => openFrozenDb(file, 1, V1_SCRATCHPAD_SCHEMA);

const BIN = process.env.AIRPORT_SERVER_BIN ?? path.resolve(import.meta.dir, "../../target/debug/airport-server");
const roots: string[] = [];
const cleanups: (() => void | Promise<void>)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const places = { west: ["repo-west", "West"], east: ["folder:/sample/east", "East"] } as const;
type Place = keyof typeof places;
const westRepo = { key: "repo-west", label: "West", main: "/sample/main" };

function writeTower(liveDir: string, space: Place | "solo", fields: TowerFields = {}): void {
	const dir = path.join(liveDir, "spaces", space);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const tower = {
		version: 2, space, label: space === "solo" ? "Solo" : places[space][1],
		folder: `/sample/${space}`, spaceFolder: `/sample/${space}-space`, flights: [], ...fields,
	};
	fs.writeFileSync(path.join(dir, "store.json"), `${JSON.stringify(tower, null, "\t")}\n`, { mode: 0o600 });
}

function setLabels(db: Database, id: number, names: string[]): void {
	db.query("DELETE FROM tagged WHERE ticket = ?").run(id);
	for (const name of names) {
		db.query("INSERT OR IGNORE INTO labels (name, colour) VALUES (?, 'red')").run(name);
		db.query("INSERT INTO tagged (ticket, label) VALUES (?, ?)").run(id, name);
	}
}

function fileTicket(
	db: Database, by: Place, title: string, body: string, at: number,
	fields: { parent?: number; labels?: string[] } = {},
): void {
	const [repo, repoLabel] = places[by];
	const { lastInsertRowid } = db
		.query("INSERT INTO tickets (repo, repoLabel, title, body, filedBy, parent, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
		.run(repo, repoLabel, title, body, by, fields.parent ?? null, at, at);
	const id = Number(lastInsertRowid);
	if (fields.labels?.length) setLabels(db, id, fields.labels);
	db.query("INSERT INTO log (ticket, kind, author, text, at) VALUES (?, 'filed', ?, '', ?)").run(id, by, at);
}

function readyTicket(db: Database, repo: string, id: number, author: string, at: number): void {
	const others = db
		.query<{ id: number }, [string, number]>("SELECT id FROM tickets WHERE repo = ? AND state = 'ready' AND id <> ? ORDER BY rank, id")
		.all(repo, id)
		.map(row => row.id);
	[id, ...others].forEach((ticketId, index) => {
		db.query("UPDATE tickets SET state = 'ready', rank = ?1, updated = ?2 WHERE id = ?3 AND (state <> 'ready' OR rank IS NOT ?1)").run(index + 1, at, ticketId);
	});
	db.query("INSERT INTO log (ticket, kind, author, text, at) VALUES (?, 'promoted', ?, '', ?)").run(id, author, at);
}

function claimTicket(db: Database, id: number, session: string, at: number): void {
	db.query("UPDATE tickets SET state = 'claimed', holder = ?, claimedAt = ?, noted = 0, updated = ? WHERE id = ?").run(session, at, at, id);
	db.query("INSERT INTO log (ticket, kind, author, text, at) VALUES (?, 'claimed', ?, '', ?)").run(id, session, at);
}

function putBackTicket(db: Database, id: number, kind: "let go" | "released", author: string, reason: string, at: number): void {
	const row = db.query<{ repo: string; branch: string | null }, [number]>("SELECT repo, branch FROM tickets WHERE id = ?").get(id)!;
	db.query(
		`UPDATE tickets SET state = 'ready', holder = NULL, claimedAt = NULL, updated = ?,
			rank = COALESCE(rank, (SELECT COALESCE(MAX(rank), 0) + 1 FROM tickets WHERE repo = ? AND state = 'ready'))
		WHERE id = ?`,
	).run(at, row.repo, id);
	db.query("INSERT INTO log (ticket, kind, author, text, at) VALUES (?, ?, ?, ?, ?)").run(id, kind, author, reason + (row.branch ? `; branch ${row.branch}` : ""), at);
}

function writeScratchpad(db: Database, space: string, text: string, standingRule: boolean, at: number, evidence?: string): void {
	db.query("INSERT INTO entries (space, text, at, standingRule, evidence) VALUES (?, ?, ?, ?, ?)")
		.run(space, text, at, standingRule ? 1 : 0, evidence ?? null);
}

function writePlans(db: Database): void {
	const simpleSteps = [
		{ id: "research", kind: "research", state: "planned", goal: "Check context", criteria: [], fails: 0, holdsAt: 2, checks: [] },
		{ id: "review", kind: "review", state: "planned", goal: "Review", criteria: [], fails: 0, holdsAt: 2, checks: [] },
	];
	const logOf = (entries: readonly (readonly [number, string, string, string | undefined, string])[]) =>
		entries.map(([at, who, what, step, text], i) => (step === undefined ? { seq: i + 1, at, who, what, text } : { seq: i + 1, at, who, what, step, text }));
	db.query("INSERT OR REPLACE INTO sessions (key, terminal, worktree, omp) VALUES (?, ?, NULL, ?)").run("west/fern@seat1", "seat1", "sess-complete");
	const plans = [
		{
			session: "sess-complete", state: "complete", base: "abc123", filed: 400, holds: 0,
			objectives: ["Ship feature"], tickets: [3],
			steps: [
				{ id: "research", kind: "research", state: "completed", goal: "Check context", criteria: [], fails: 0, holdsAt: 2, checks: [], started: 405, result: "Found", finished: 408 },
				{
					id: "build", kind: "build", state: "completed", goal: "Implement change", criteria: ["Passes checks"], fails: 1, holdsAt: 2,
					checks: [
						{ n: 1, started: 412, commits: ["c111111"], findings: [{ priority: "P1", title: "Guard missing", evidence: "line 42", answer: { disposition: "fixed" } }], corrections: ["Add guard"], verdict: "fail", at: 414, explanation: "Missing guard", checker: "chk-1" },
						{ n: 2, started: 416, commits: ["c222222"], findings: [], corrections: [], verdict: "pass", at: 418, explanation: "Guard verified", checker: "chk-2" },
					],
					started: 410, spec: "local://spec.md", result: "Added guard", finished: 418,
				},
				{ id: "extra", kind: "research", state: "dropped", goal: "Optional pass", criteria: [], fails: 0, holdsAt: 2, checks: [], dropped: "covered in research", finished: 419 },
				{ id: "review", kind: "review", state: "completed", goal: "Review", criteria: [], fails: 0, holdsAt: 2, checks: [], started: 420, result: "Clean", finished: 425 },
			],
			log: logOf([
				[400, "pilot", "filed", undefined, "Ship feature"], [405, "pilot", "started", "research", ""], [408, "pilot", "completed", "research", "Found"],
				[410, "pilot", "started", "build", "local://spec.md"], [412, "pilot", "checking", "build", "First attempt"], [414, "checker", "failed", "build", "Missing guard"],
				[416, "pilot", "checking", "build", "Added guard"], [418, "checker", "passed", "build", "Guard verified"], [419, "pilot", "dropped", "extra", "covered in research"],
				[420, "pilot", "started", "review", ""], [425, "pilot", "completed", "review", "Clean"], [425, "pilot", "completed", undefined, ""],
			]),
			closed: 425,
		},
		{
			session: "sess-ended", state: "ended", base: "def456", filed: 430, holds: 0,
			objectives: ["Try approach"], tickets: [5], steps: simpleSteps,
			log: logOf([[430, "pilot", "filed", undefined, "Try approach"], [440, "controller", "stopped", undefined, "superseded"]]),
			ended: { by: "controller", reason: "superseded" }, closed: 440,
		},
		{
			session: "sess-active", state: "active", base: "ghi789", filed: 450, holds: 0,
			objectives: ["In flight"], tickets: [2], steps: simpleSteps,
			log: logOf([[450, "pilot", "filed", undefined, "In flight"]]),
		},
		{
			session: "sess-held", state: "held", base: "jkl012", filed: 460, holds: 1,
			objectives: ["Needs approval"], tickets: [1], steps: simpleSteps,
			log: logOf([[460, "pilot", "filed", undefined, "Needs approval"], [470, "pilot", "asked", undefined, "scope changed"]]),
			hold: { reason: "objective", text: "scope changed", value: ["Revised"], since: 470 },
		},
	];
	for (const plan of plans) {
		const { id } = db.query<{ id: number }, [string, string, number]>("INSERT INTO flight_plans (session, state, holds, doc) VALUES (?, ?, ?, '{}') RETURNING id")
			.get(plan.session, plan.state, plan.holds)!;
		db.query("UPDATE flight_plans SET doc = ? WHERE id = ?").run(JSON.stringify({ id, ...plan }), id);
	}
}

function writeNormal(liveDir: string, tickets: Database, scratchpad: Database): void {
	writeTower(liveDir, "west", { repo: westRepo, controller: { terminal: "seat1", tab: "tab1", since: 70, launched: 80 } });
	writeTower(liveDir, "east");
	fs.writeFileSync(path.join(liveDir, "reports"), "");
	fs.writeFileSync(path.join(liveDir, "spaces", "east", "no-reports"), "");
	for (const [space, watch] of [["east", 100000], ["west", 45], ["ghost", 60]] as const) {
		tickets.query("INSERT INTO controllers (space, watch) VALUES (?, ?) ON CONFLICT (space) DO UPDATE SET watch = excluded.watch").run(space, watch);
	}

	fileTicket(tickets, "west", "Parent work", "Top body", 100);
	setLabels(tickets, 1, ["spare"]);
	tickets.query("UPDATE labels SET colour = 'cyan' WHERE name = 'spare'").run();
	setLabels(tickets, 1, []);
	tickets.query("UPDATE tickets SET updated = 106 WHERE id = 1").run();
	fileTicket(tickets, "west", "Queued child", "Child body", 110, { parent: 1, labels: ["bug"] });
	tickets.query("UPDATE labels SET colour = 'red' WHERE name = 'bug'").run();
	readyTicket(tickets, "repo-west", 2, "west", 120);
	tickets.query("INSERT INTO log (ticket, kind, author, text, at) VALUES (2, 'given', 'west/fern@seat1', 'Try this', 122)").run();
	claimTicket(tickets, 2, "west/fern@seat1", 124);
	tickets.query("UPDATE tickets SET branch = COALESCE(branch, 'work/letgo') WHERE id = 2").run();
	putBackTicket(tickets, 2, "let go", "west/fern@seat1", "switching", 126);
	claimTicket(tickets, 2, "west/tern@seat2", 127);
	putBackTicket(tickets, 2, "released", "controller:west", "flight exited", 128);

	for (const [id, by, title, body, holder, note, filed, ready, claimed, done, branch, pull] of [
		[3, "west", "First done", "Done one", "west/fern@seat1", "Shipped one", 130, 140, 150, 160, "work/fern", "https://example.test/pull/3"],
		[4, "east", "Second done", "Done two", "east/rail@seat2", "Shipped two", 170, 180, 190, 200, null, null],
	] as const) {
		fileTicket(tickets, by, title, body, filed);
		readyTicket(tickets, places[by][0], id, by, ready);
		claimTicket(tickets, id, holder, claimed);
		tickets.query("UPDATE tickets SET state = 'done', noted = 1, pull = COALESCE(?, pull), branch = COALESCE(?, branch), updated = ? WHERE id = ?").run(pull, branch, done, id);
		tickets.query("INSERT INTO notes (ticket, author, body, at) VALUES (?, ?, ?, ?)").run(id, holder, note, done);
		tickets.query("INSERT INTO log (ticket, kind, author, text, at) VALUES (?, 'done', ?, '', ?)").run(id, holder, done);
	}
	tickets.query("UPDATE tickets SET updated = 162 WHERE id = 3").run();
	tickets.query("INSERT INTO notes (ticket, author, body, at) VALUES (3, 'controller:west', 'Check edge case', 162)").run();
	tickets.query("INSERT INTO log (ticket, kind, author, text, at) VALUES (3, 'sent back', 'west/fern@seat1', 'Needs another pass', 164)").run();
	tickets.query("UPDATE tickets SET state = 'closed', closedAs = 'merged', updated = 205 WHERE id = 4").run();
	tickets.query("INSERT INTO log (ticket, kind, author, text, at) VALUES (4, 'closed', 'controller:east', 'merged', 205)").run();
	fileTicket(tickets, "east", "Closed item", "Closed body", 210);
	tickets.query("UPDATE tickets SET state = 'closed', closedAs = 'dropped', updated = 220 WHERE id = 5").run();
	tickets.query("INSERT INTO log (ticket, kind, author, text, at) VALUES (5, 'closed', 'east', 'dropped', 220)").run();
	tickets.query("INSERT INTO waits (ticket, waitsFor) VALUES (2, 5)").run();
	tickets.query("UPDATE tickets SET updated = 225 WHERE id = 2").run();

	writeScratchpad(scratchpad, "west", "Keep rollback backups", true, 300, "from docs");
	writeScratchpad(scratchpad, "east", "Old note", false, 310);
	scratchpad.query("UPDATE entries SET struck = 320, reason = 'obsolete' WHERE space = 'east' AND id = 2").run();
	writePlans(tickets);
}

function writeClaims(tickets: Database): void {
	for (let id = 1; id <= 8; id++) fileTicket(tickets, id === 3 ? "east" : "west", `Ticket ${id}`, `Body ${id}`, 100 + id);
	for (const [id, by, holder, ready, claimed] of [
		[8, "west", "west/fern@seat1", 200, 210],
		[3, "east", "east/rail@seat2", 220, 230],
	] as const) {
		readyTicket(tickets, places[by][0], id, by, ready);
		claimTicket(tickets, id, holder, claimed);
	}
}

export function runMigrate(args: string[], env: Record<string, string>) {
	const { exitCode, stdout, stderr } = Bun.spawnSync([BIN, "migrate", ...args], { env, stdout: "pipe", stderr: "pipe" });
	return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

export interface MigrationCopyFixture {
	root: string;
	liveDir: string;
	copyDir: string;
	destDir: string;
	targetDb: string;
	env: Record<string, string>;
	home: string;
}

export function migrationCopyFixture(seed?: "databases" | "west"): MigrationCopyFixture {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "airport-migration-copy-")));
	roots.push(root);
	const liveDir = path.join(root, "-legacy's state\n");
	const copyDir = path.join(root, "-prepared's copy\x1b[2J\n");
	const destDir = path.join(root, "dest");
	const home = path.join(root, "home");
	for (const dir of [liveDir, destDir, home]) fs.mkdirSync(dir);
	if (seed) {
		openTicketDb(path.join(liveDir, TICKET_FILE)).close();
		openScratchpadDb(path.join(liveDir, SCRATCHPAD_FILE)).close();
		for (const name of [TICKET_FILE, SCRATCHPAD_FILE]) {
			const file = path.join(liveDir, name);
			{
				using db = new Database(file);
				db.run("PRAGMA journal_mode=DELETE");
			}
			fs.rmSync(`${file}-shm`, { force: true });
		}
	}
	if (seed === "west") writeTower(liveDir, "west", { repo: westRepo });
	return { root, liveDir, copyDir, destDir, targetDb: path.join(destDir, "airport.db"), env: isolatedEnv(home), home };
}

export function runMigrationCopy(args: string[], cwd: string, env: Record<string, string> = {}) {
	const script = path.resolve(import.meta.dir, "../../bin/airport-migration-copy");
	const { exitCode, stdout, stderr } = Bun.spawnSync([script, ...args], {
		cwd, env: { ...isolatedEnv(path.join(cwd, "home")), HOME: path.join(cwd, "home"), ...env }, stdout: "pipe", stderr: "pipe",
	});
	return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

export interface ServedImport {
	url: string;
	humanToken: string;
	startLine: string;
}

export interface ImportFixture {
	root: string;
	copyDir: string;
	destDir: string;
	targetDb: string;
	unusedHome: string;
	env: Record<string, string>;
	migrate(target?: string): { exitCode: number; stdout: string; stderr: string };
	serve(): Promise<ServedImport>;
}

export async function startServed(env: Record<string, string>, home: string, targetDb?: string): Promise<ServedImport> {
	const deadline = AbortSignal.timeout(4000);
	const stopWatching = new AbortController();
	const serveEnv: Record<string, string> = { ...env, AIRPORT_SERVER_HOME: home, AIRPORT_ADMIN_TOKEN_FILE: path.join(home, "human-token"), AIRPORT_BIND: "127.0.0.1:0" };
	if (targetDb !== undefined) serveEnv.AIRPORT_SERVER_DB_PATH = targetDb;
	const proc = Bun.spawn([BIN, "serve"], {
		env: serveEnv,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	const stop = async () => {
		stopWatching.abort();
		if (proc.exitCode === null) proc.kill("SIGKILL");
		await proc.exited;
	};
	cleanups.push(stop);
	const urlFile = path.join(home, "server.url");
	const { promise: published, resolve, reject } = Promise.withResolvers<string>();
	const readUrl = () => {
		if (fs.existsSync(urlFile)) {
			const value = fs.readFileSync(urlFile, "utf8").trim();
			if (value) resolve(value);
		}
	};
	let url = "";
	try {
		fs.watch(home, { signal: stopWatching.signal }, readUrl).on("error", reject);
		readUrl();
		deadline.addEventListener("abort", () => resolve(""), { once: true });
		url = await Promise.race([published, proc.exited.then(() => "")]);
	} finally {
		stopWatching.abort();
	}
	if (!url) {
		const exitCode = proc.exitCode;
		await stop();
		throw new Error(`server failed to start (exit=${exitCode}): ${await new Response(proc.stderr).text()}`);
	}
	const health = await fetch(`${url}/api/v1/health`, { signal: deadline });
	if (!health.ok) {
		await stop();
		throw new Error(`server health check failed (${health.status})`);
	}
	const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
	const dec = new TextDecoder();
	let startLine = "";
	try {
		while (!startLine.includes("\n")) {
			const { value, done } = await reader.read();
			if (done) break;
			startLine += dec.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
	const nl = startLine.indexOf("\n");
	if (nl !== -1) startLine = startLine.slice(0, nl + 1);
	const humanToken = fs.readFileSync(path.join(home, "human-token"), "utf8").trim();
	return { url, humanToken, startLine };
}

export function importFixture(seed: "empty" | "normal" | "solo" | "sample" | "claims" = "empty"): ImportFixture {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "airport-import-"));
	roots.push(root);
	const liveDir = path.join(root, "live");
	const copyDir = path.join(root, "copy");
	const destDir = path.join(root, "dest");
	const unusedHome = path.join(root, "unused-home");
	const targetDb = path.join(destDir, "airport.db");
	const liveSpaces = path.join(liveDir, "spaces");
	const copySpaces = path.join(copyDir, "spaces");
	for (const dir of [liveDir, copySpaces, destDir, unusedHome]) fs.mkdirSync(dir, { recursive: true });

	const tickets = openTicketDb(path.join(liveDir, TICKET_FILE));
	let scratchpad: Database | undefined;
	try {
		scratchpad = openScratchpadDb(path.join(liveDir, SCRATCHPAD_FILE));
		if (seed === "normal") writeNormal(liveDir, tickets, scratchpad);
		if (seed === "claims") writeClaims(tickets);
		if (seed === "solo") writeTower(liveDir, "solo");
		if (seed === "sample") {
			writeTower(liveDir, "west", { repo: westRepo });
			fileTicket(tickets, "west", "Sample", "Body", 100);
			writeScratchpad(scratchpad, "west", "Keep source untouched", false, 110);
		}
	} finally {
		tickets.close();
		scratchpad?.close();
	}

	for (const file of [TICKET_FILE, SCRATCHPAD_FILE]) {
		using db = new Database(path.join(liveDir, file));
		db.query("VACUUM INTO ?").run(path.join(copyDir, file));
	}
	copyMarkers(liveDir, copyDir);
	if (fs.existsSync(liveSpaces)) {
		for (const id of fs.readdirSync(liveSpaces).sort()) {
			const source = path.join(liveSpaces, id, "store.json");
			if (!fs.existsSync(source)) continue;
			const dest = path.join(copySpaces, id);
			fs.mkdirSync(dest);
			fs.copyFileSync(source, path.join(dest, "store.json"));
			copyMarkers(path.join(liveSpaces, id), dest);
		}
	}
	fs.writeFileSync(path.join(copyDir, ".airport-import-copy"), "airport-import-copy-v1\n");

	const env = isolatedEnv(unusedHome);
	return {
		root, copyDir, destDir, targetDb, unusedHome, env,
		migrate: (target = targetDb) => runMigrate(["--from", copyDir, "--to", target], env),
		serve: () => startServed(env, unusedHome, targetDb),
	};
}

function copyMarkers(fromDir: string, toDir: string): void {
	for (const name of ["reports", "no-reports"]) {
		const source = path.join(fromDir, name);
		if (fs.existsSync(source)) fs.copyFileSync(source, path.join(toDir, name));
	}
}

function isolatedEnv(unusedHome: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined && key !== "AIRPORT_SERVER_DB_PATH") env[key] = value;
	}
	env.AIRPORT_HOME = path.join(unusedHome, "legacy");
	env.AIRPORT_SERVER_HOME = path.join(unusedHome, "server");
	env.XDG_STATE_HOME = path.join(unusedHome, "state");
	return env;
}

export interface WalLiveFixture extends MigrationCopyFixture {
	releaseConnections(): void;
}

export function walLiveFixture(): WalLiveFixture {
	const fixture = migrationCopyFixture();
	const { liveDir } = fixture;

	const ticketPath = path.join(liveDir, TICKET_FILE);
	const scratchPath = path.join(liveDir, SCRATCHPAD_FILE);
	const tickets = openTicketDb(ticketPath);
	let scratchpad: Database | undefined;
	let ticketReader: Database | undefined;
	let scratchReader: Database | undefined;
	let ticketWriter: Database | undefined;
	let closed = false;
	const releaseConnections = () => {
		if (closed) return;
		closed = true;
		if (ticketWriter?.inTransaction) ticketWriter.run("ROLLBACK");
		ticketWriter?.close();
		for (const reader of [ticketReader, scratchReader]) reader?.close();
	};
	cleanups.push(releaseConnections);
	try {
		scratchpad = openScratchpadDb(scratchPath);
		writeTower(liveDir, "west", { repo: westRepo });
		fs.writeFileSync(path.join(liveDir, "reports"), "");
		fileTicket(tickets, "west", "Main ticket", "Checkpointed body", 100);
		writeScratchpad(scratchpad, "west", "Checkpointed note", false, 105);
		for (const file of [ticketPath, scratchPath]) {
			using db = new Database(file);
			db.run("PRAGMA wal_checkpoint(TRUNCATE)");
		}

		// Hold read snapshots so later commits stay uncheckpointed in the WAL files after writers close.
		ticketReader = new Database(ticketPath, { readonly: true });
		ticketReader.run("BEGIN");
		ticketReader.query("SELECT count(*) FROM tickets").get();
		scratchReader = new Database(scratchPath, { readonly: true });
		scratchReader.run("BEGIN");
		scratchReader.query("SELECT count(*) FROM entries").get();

		fileTicket(tickets, "west", "WAL ticket", "Only in WAL until backed up", 110);
		writeScratchpad(scratchpad, "west", "WAL note", true, 115, "from wal");
	} finally {
		tickets.close();
		scratchpad?.close();
	}

	ticketWriter = new Database(ticketPath);
	ticketWriter.run("BEGIN IMMEDIATE");
	ticketWriter.run(`INSERT INTO tickets (id, repo, repoLabel, title, body, filedBy, created, updated)
		VALUES (3, 'repo-west', 'West', 'Pending ticket', 'Uncommitted body', 'west', 120, 120)`);

	return { ...fixture, releaseConnections };
}
