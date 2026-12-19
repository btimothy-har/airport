import { Database } from "bun:sqlite";
import { afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Result as PlanResult } from "../../core/store/plan-store.ts";
import { openScratchpad, SCRATCHPAD_FILE, type Scratchpad } from "../../core/store/scratchpad.ts";
import { paths, type Tower, update } from "../../core/store/store.ts";
import { openTickets } from "../../core/store/tickets/open.ts";
import { TICKET_FILE } from "../../core/store/tickets/schema.ts";
import type { Tickets } from "../../core/store/tickets/types.ts";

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

function writeTower(liveDir: string, space: Place | "solo", fields: Pick<Tower, "repo" | "controller"> = {}): void {
	update(paths(liveDir, space), () => ({
		version: 2,
		space,
		label: space === "solo" ? "Solo" : places[space][1],
		folder: `/sample/${space}`,
		spaceFolder: `/sample/${space}-space`,
		flights: [],
		...fields,
	}));
}

function fileTicket(
	tickets: Tickets, by: Place, title: string, body: string, at: number,
	fields: Pick<Parameters<Tickets["file"]>[0], "parent" | "labels"> = {},
): void {
	const [repo, repoLabel] = places[by];
	tickets.file({ repo, repoLabel, title, body, by, ...fields }, at);
}

function writePlans(tickets: Tickets): void {
	const simpleSteps = [
		{ id: "research", kind: "research" as const, goal: "Check context", criteria: [] },
		{ id: "review", kind: "review" as const, goal: "Review", criteria: [] },
	];
	const completeSteps = [
		{ id: "research", kind: "research" as const, goal: "Check context", criteria: [] },
		{ id: "build", kind: "build" as const, goal: "Implement change", criteria: ["Passes checks"] },
		{ id: "extra", kind: "research" as const, goal: "Optional pass", criteria: [] },
		{ id: "review", kind: "review" as const, goal: "Review", criteria: [] },
	];
	const mustPlan = (r: PlanResult): void => {
		if ("why" in r) throw new Error(`unexpected plan refusal: ${r.why}`);
	};
	const act = (
		session: string,
		action: Parameters<Tickets["plans"]["act"]>[1],
		by: Parameters<Tickets["plans"]["act"]>[2],
		at: number,
	) => mustPlan(tickets.plans.act(session, action, by, at));
	const filePlan = (session: string, objective: string, ticket: number, base: string, at: number, steps: Parameters<Tickets["plans"]["file"]>[1]["steps"] = simpleSteps) =>
		mustPlan(tickets.plans.file(session, { objectives: [objective], tickets: [ticket], steps, base }, at));

	tickets.register({ key: "west/fern@seat1", terminal: "seat1" });
	tickets.identify("west/fern@seat1", "seat1", "sess-complete");

	filePlan("sess-complete", "Ship feature", 3, "abc123", 400, completeSteps);
	act("sess-complete", { do: "start", id: "research" }, "pilot", 405);
	act("sess-complete", { do: "end", id: "research", result: "Found", commits: [] }, "pilot", 408);
	act("sess-complete", { do: "start", id: "build", spec: "local://spec.md" }, "pilot", 410);
	act("sess-complete", { do: "end", id: "build", result: "First attempt", commits: ["c111111"] }, "pilot", 412);
	act("sess-complete", {
		do: "verdict", id: "build", n: 1, verdict: "fail", explanation: "Missing guard",
		findings: [{ priority: "P1", title: "Guard missing", evidence: "line 42" }],
		corrections: ["Add guard"], checker: "chk-1",
	}, "checker", 414);
	act("sess-complete", { do: "end", id: "build", result: "Added guard", commits: ["c222222"], answers: [{ disposition: "fixed" }] }, "pilot", 416);
	act("sess-complete", {
		do: "verdict", id: "build", n: 2, verdict: "pass", explanation: "Guard verified",
		findings: [], corrections: [], checker: "chk-2",
	}, "checker", 418);
	act("sess-complete", { do: "drop", id: "extra", reason: "covered in research" }, "pilot", 419);
	act("sess-complete", { do: "start", id: "review" }, "pilot", 420);
	act("sess-complete", { do: "end", id: "review", result: "Clean", commits: [] }, "pilot", 425);

	filePlan("sess-ended", "Try approach", 5, "def456", 430);
	act("sess-ended", { do: "stop", reason: "superseded" }, "controller", 440);
	filePlan("sess-active", "In flight", 2, "ghi789", 450);
	filePlan("sess-held", "Needs approval", 1, "jkl012", 460);
	act("sess-held", { do: "objective", objectives: ["Revised"], reason: "scope changed" }, "pilot", 470);
}

function writeNormal(liveDir: string, tickets: Tickets, scratchpad: Scratchpad): void {
	writeTower(liveDir, "west", { repo: westRepo, controller: { terminal: "seat1", tab: "tab1", since: 70, launched: 80 } });
	writeTower(liveDir, "east");
	fs.writeFileSync(path.join(liveDir, "reports"), "");
	fs.writeFileSync(path.join(liveDir, "spaces", "east", "no-reports"), "");
	tickets.setWatch("east", 100000);
	tickets.setWatch("west", 45);
	tickets.setWatch("ghost", 60);

	fileTicket(tickets, "west", "Parent work", "Top body", 100);
	tickets.label(1, ["spare"], 105);
	tickets.colour("spare", "cyan");
	tickets.label(1, [], 106);
	fileTicket(tickets, "west", "Queued child", "Child body", 110, { parent: 1, labels: ["bug"] });
	tickets.colour("bug", "red");
	tickets.ready("repo-west", [2], "west", 120);
	if (!tickets.give(2, "west/fern@seat1", false, "Try this", 122, null).recorded) {
		throw new Error("expected initial handover on ticket #2 to record");
	}
	tickets.claim(2, "west/fern@seat1", 124);
	tickets.letGo(2, "west/fern@seat1", "switching", "work/letgo", 126);
	tickets.claim(2, "west/tern@seat2", 127);
	if (tickets.release(2, "west/tern@seat2", "controller:west", "flight exited", 128).length !== 1) {
		throw new Error("expected release on ticket #2 to return one ticket");
	}

	for (const [id, by, title, body, holder, note, filed, ready, claimed, done, links] of [
		[3, "west", "First done", "Done one", "west/fern@seat1", "Shipped one", 130, 140, 150, 160,
			{ branch: "work/fern", pull: "https://example.test/pull/3" }],
		[4, "east", "Second done", "Done two", "east/rail@seat2", "Shipped two", 170, 180, 190, 200, {}],
	] as const) {
		fileTicket(tickets, by, title, body, filed);
		tickets.ready(places[by][0], [id], by, ready);
		tickets.claim(id, holder, claimed);
		tickets.done([id], holder, note, links, done);
	}
	tickets.note(3, "controller:west", "Check edge case", 162);
	if (!tickets.give(3, "west/fern@seat1", true, "Needs another pass", 164, "west/fern@seat1").recorded) {
		throw new Error("expected send-back handover on ticket #3 to record");
	}
	tickets.closeTicket(4, "controller:east", "merged", 205);
	fileTicket(tickets, "east", "Closed item", "Closed body", 210);
	tickets.closeTicket(5, "east", "dropped", 220);
	tickets.after(2, [5], 225);

	scratchpad.write("west", "Keep rollback backups", true, 300, "from docs");
	scratchpad.write("east", "Old note", false, 310);
	scratchpad.strike("east", 2, "obsolete", 320);
	writePlans(tickets);
}

function writeClaims(tickets: Tickets): void {
	for (let id = 1; id <= 8; id++) fileTicket(tickets, id === 3 ? "east" : "west", `Ticket ${id}`, `Body ${id}`, 100 + id);
	for (const [id, by, holder, ready, claimed] of [
		[8, "west", "west/fern@seat1", 200, 210],
		[3, "east", "east/rail@seat2", 220, 230],
	] as const) {
		tickets.ready(places[by][0], [id], by, ready);
		tickets.claim(id, holder, claimed);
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
		openTickets(path.join(liveDir, TICKET_FILE), () => 0).dispose();
		openScratchpad(path.join(liveDir, SCRATCHPAD_FILE)).dispose();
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
	const serveEnv: Record<string, string> = { ...env, AIRPORT_SERVER_HOME: home, AIRPORT_BIND: "127.0.0.1:0" };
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

	const tickets = openTickets(path.join(liveDir, TICKET_FILE), () => 0);
	let scratchpad: Scratchpad | undefined;
	try {
		scratchpad = openScratchpad(path.join(liveDir, SCRATCHPAD_FILE));
		if (seed === "normal") writeNormal(liveDir, tickets, scratchpad);
		if (seed === "claims") writeClaims(tickets);
		if (seed === "solo") writeTower(liveDir, "solo");
		if (seed === "sample") {
			writeTower(liveDir, "west", { repo: westRepo });
			fileTicket(tickets, "west", "Sample", "Body", 100);
			scratchpad.write("west", "Keep source untouched", false, 110);
		}
	} finally {
		tickets.dispose();
		scratchpad?.dispose();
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
	const tickets = openTickets(ticketPath, () => 0);
	let scratchpad: Scratchpad | undefined;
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
		scratchpad = openScratchpad(scratchPath);
		writeTower(liveDir, "west", { repo: westRepo });
		fs.writeFileSync(path.join(liveDir, "reports"), "");
		fileTicket(tickets, "west", "Main ticket", "Checkpointed body", 100);
		scratchpad.write("west", "Checkpointed note", false, 105);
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
		scratchpad.write("west", "WAL note", true, 115, "from wal");
	} finally {
		tickets.dispose();
		scratchpad?.dispose();
	}

	ticketWriter = new Database(ticketPath);
	ticketWriter.run("BEGIN IMMEDIATE");
	ticketWriter.run(`INSERT INTO tickets (id, repo, repoLabel, title, body, filedBy, created, updated)
		VALUES (3, 'repo-west', 'West', 'Pending ticket', 'Uncommitted body', 'west', 120, 120)`);

	return { ...fixture, releaseConnections };
}
