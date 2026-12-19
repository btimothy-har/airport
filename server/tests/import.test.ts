import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { SCRATCHPAD_FILE } from "../../core/store/scratchpad.ts";
import { TICKET_FILE } from "../../core/store/tickets/schema.ts";
import { type ImportFixture, importFixture, type MigrationCopyFixture, migrationCopyFixture, runMigrate, runMigrationCopy, startServed, walLiveFixture } from "./import-fixture.ts";
import { api, bearer, mintToken } from "./tickets-fixture.ts";

type ControllerNewsResponse = components["schemas"]["ControllerNewsResponse"];
type TicketView = components["schemas"]["TicketView"];
type TowerListResponse = components["schemas"]["TowerListResponse"];

function snapshotTree(root: string, excluded: string[] = []): string[][] {
	const entries: string[][] = [];
	const visit = (prefix: string): void => {
		for (const name of fs.readdirSync(path.join(root, prefix)).sort()) {
			const entry = path.join(prefix, name);
			if (excluded.includes(entry)) continue;
			const file = path.join(root, entry);
			const stat = fs.lstatSync(file);
			if (stat.isDirectory()) {
				entries.push([`${entry}/`, stat.mode.toString(8)]);
				visit(entry);
			} else if (stat.isSymbolicLink()) {
				entries.push([entry, fs.readlinkSync(file)]);
			} else {
				entries.push([entry, stat.mode.toString(8), new Bun.CryptoHasher("sha256").update(fs.readFileSync(file)).digest("hex")]);
			}
		}
	};
	visit("");
	return entries;
}

function expectRefusal(fixture: ImportFixture, stderr: string, target?: string): void {
	const { copyDir, destDir } = fixture;
	const beforeSource = snapshotTree(copyDir);
	const beforeDest = snapshotTree(destDir);

	expect(fixture.migrate(target)).toEqual({ exitCode: 1, stdout: "", stderr });
	expect(snapshotTree(copyDir)).toEqual(beforeSource);
	expect(snapshotTree(destDir)).toEqual(beforeDest);
}

function aliasCopy(copyDir: string, stateDir: string): void {
	fs.mkdirSync(stateDir, { recursive: true });
	fs.symlinkSync(copyDir, path.join(stateDir, "airport"));
}

function archiveSummary(kind: "empty" | "normal") {
	if (kind === "empty") {
		return {
			imported: { towers: 0, watches: 0, scratchpad_entries: 0, plans: 0 },
			skipped_plans: [],
			towers_with_flights: [],
			dropped_cursors: [],
			dropped_unknown_keys: [],
			adjusted_watches: [],
			skipped_watches: [],
			unowned_plans: [],
			malformed_watches: [],
			skipped_tower_directories: [],
			pending_handover_tickets: [],
		};
	}
	return {
		imported: { towers: 2, watches: 2, scratchpad_entries: 2, plans: 2 },
		skipped_plans: [
			{ id: 3, omp_session_id: "sess-active", state: "active" },
			{ id: 4, omp_session_id: "sess-held", state: "held" },
		],
		towers_with_flights: [],
		dropped_cursors: [],
		dropped_unknown_keys: [],
		adjusted_watches: [{ tower_id: "east", from_seconds: 100000, to_seconds: 86400 }],
		skipped_watches: [{ tower_id: "ghost", watch_seconds: 60 }],
		unowned_plans: [{ id: 2, omp_session_id: "sess-ended" }],
		malformed_watches: [],
		skipped_tower_directories: [],
		pending_handover_tickets: [3],
	};
}

function parseArchiveSummary(stdout: string): unknown {
	const line = stdout.trimEnd().split("\n").at(-1) ?? "";
	expect(line.startsWith("archive summary: ")).toBe(true);
	const raw = line.slice("archive summary: ".length);
	const parsed = JSON.parse(raw);
	expect(raw).toBe(JSON.stringify(parsed));
	return parsed;
}

function proofReport(kind: "empty" | "normal"): string {
	const normal = kind === "normal";
	const counts = {
		towers: 2,
		"watch settings": 2,
		tickets: 5,
		"tickets new": 1,
		"tickets ready": 1,
		"tickets claimed": 0,
		"tickets blocked": 0,
		"tickets done": 1,
		"tickets closed": 2,
		"ticket updates": 23,
		labels: 2,
		"ticket labels": 1,
		"ticket waits": 1,
		"ticket parents": 1,
		scratchpad: 2,
		"scratchpad unstruck": 1,
		"scratchpad struck": 1,
		"flight plans": 2,
		"flight plans complete": 1,
		"flight plans ended": 1,
	};
	const row = (name: string, value: number | "none") => `${name}\t${value}\t${value}`;
	return [
		"kind\told\tnew",
		...Object.entries(counts).map(([name, count]) => row(name, normal ? count : 0)),
		row("highest ticket id", normal ? 5 : "none"),
		row("highest scratchpad id", normal ? 2 : "none"),
		`tickets per place: ok (${normal ? 2 : 0} places)`,
		"integrity_check: ok",
		"foreign_key_check: ok",
		"Left behind: inbox threads; deliveries; wake files; locks; live flights and sessions; pilot messages (all); " +
			"legacy conditions and cursors; assignment and withdrawal state; inbox pane; " +
			(normal ? "1 active and 1 held flight plans." : "0 active and 0 held flight plans."),
		`archive summary: ${JSON.stringify(archiveSummary(kind))}`,
		"",
	].join("\n");
}

function expectIncompleteCopy({ copyDir, targetDb, destDir, env }: MigrationCopyFixture): void {
	const before = snapshotTree(copyDir);
	expect(fs.readdirSync(copyDir)).not.toContain(".airport-import-copy");
	const migrated = runMigrate(["--from", copyDir, "--to", targetDb], env);
	expect(migrated).toMatchObject({ exitCode: 1, stdout: "" });
	expect(migrated.stderr).toContain("unprepared copy: .airport-import-copy:");
	expect(snapshotTree(copyDir)).toEqual(before);
	expect(snapshotTree(destDir)).toEqual([]);
}

describe("airport-migration-copy CLI", () => {
	test.each([
		["no paths", []],
		["empty source", ["", "copy"]],
		["empty destination", ["source", ""]],
		["extra argument", ["source", "copy", "extra"]],
	])("rejects invalid arguments (%s) with usage and creates nothing", (_label, args) => {
		const { root } = migrationCopyFixture();
		const before = snapshotTree(root);

		const result = runMigrationCopy(args, root);

		expect(result.exitCode).not.toBe(0);
		expect(result.stderr).toContain("usage: airport-migration-copy OLD_STATE COPY");
		expect(result.stdout).toBe("");
		expect(snapshotTree(root)).toEqual(before);
	});

	test.each([
		["missing source", "source validation", ({ copyDir }) => ["missing\x1b[2J\nsource", copyDir]],
		["missing destination parent", "destination validation", ({ liveDir }) => [liveDir, "missing\x1b[2J\nparent/copy"]],
		["trailing slash", "destination validation", ({ liveDir, copyDir }) => [liveDir, `${copyDir}/`]],
		["dot name", "destination validation", ({ liveDir }) => [liveDir, "."]],
		["dot component", "destination validation", ({ liveDir, root }) => [liveDir, `${root}/.`]],
		["parent component", "destination validation", ({ liveDir, root }) => [liveDir, `${root}/..`]],
		["existing directory", "destination validation", ({ liveDir, copyDir }) => {
			fs.mkdirSync(copyDir);
			fs.writeFileSync(path.join(copyDir, "keep"), "unchanged bytes");
			return [liveDir, copyDir];
		}],
		["dangling destination link", "destination validation", ({ liveDir, copyDir }) => {
			fs.symlinkSync("missing", copyDir);
			return [liveDir, copyDir];
		}],
		["destination is the source", "destination validation", ({ liveDir }) => [liveDir, liveDir]],
		["destination below an alias of the source parent", "destination validation", ({ root, liveDir }) => {
			fs.symlinkSync(root, path.join(root, "alias"));
			fs.mkdirSync(path.join(liveDir, "nested"));
			return [liveDir, `alias/${path.basename(liveDir)}/nested/copy`];
		}],
	] satisfies [string, string, (fixture: MigrationCopyFixture) => string[]][])(
		"rejects unsafe paths (%s) without changing either tree", (_label, step, args) => {
			const fixture = migrationCopyFixture();
			const paths = args(fixture);
			const before = snapshotTree(fixture.root);

			const result = runMigrationCopy(paths, fixture.root);

			expect(result.exitCode).not.toBe(0);
			expect(result.stderr).toContain(step);
			expect(result.stderr).not.toMatch(/[\x1b\r]|missing\n/);
			expect(result.stdout).toBe("");
			expect(snapshotTree(fixture.root)).toEqual(before);
		},
	);

	test("copies only eligible stores and report markers, with private modes and local report suppression", () => {
		const { root, liveDir, copyDir, targetDb, env } = migrationCopyFixture("west");
		const store = fs.readFileSync(path.join(liveDir, "spaces/west/store.json"));
		const eligible = `-${"a".repeat(79)}`;
		fs.chmodSync(root, 0o2700); // A child must not keep an inherited setgid bit.
		const boundaryStore = JSON.stringify({ ...JSON.parse(store.toString()), space: eligible, repo: undefined });
		for (const id of [eligible, `-${"a".repeat(80)}`, "bad tower", "empty"]) {
			const dir = path.join(liveDir, "spaces", id);
			fs.mkdirSync(dir);
			if (id !== "empty") fs.writeFileSync(path.join(dir, "store.json"), boundaryStore, { mode: 0o400 });
		}
		fs.symlinkSync("missing", path.join(liveDir, "spaces/also invalid"));
		fs.writeFileSync(path.join(liveDir, "spaces/empty/no-reports"), "ignore: no snapshot");
		fs.writeFileSync(path.join(liveDir, "spaces/west/lock"), "ignore: live lock");
		fs.writeFileSync(path.join(liveDir, "unrelated"), "ignore: not on allowlist");
		fs.writeFileSync(path.join(liveDir, "reports"), "root marker\n", { mode: 0o444 });
		fs.writeFileSync(path.join(liveDir, "spaces/west/no-reports"), "tower marker\n", { mode: 0o400 });
		fs.chmodSync(path.join(liveDir, "spaces/west/store.json"), 0o444);

		const prepared = runMigrationCopy([liveDir, copyDir], root);
		expect(prepared).toMatchObject({ exitCode: 0 });
		const entries = ["", ...fs.readdirSync(copyDir, { recursive: true, encoding: "utf8" }).sort()];
		expect(entries.map(entry => [entry, fs.lstatSync(path.join(copyDir, entry)).mode & 0o7777])).toEqual([
			["", 0o700],
			[".airport-import-copy", 0o600],
			["airport.db", 0o600],
			["reports", 0o600],
			["scratchpad.db", 0o600],
			["spaces", 0o700],
			[`spaces/${eligible}`, 0o700],
			[`spaces/${eligible}/store.json`, 0o600],
			["spaces/west", 0o700],
			["spaces/west/no-reports", 0o600],
			["spaces/west/store.json", 0o600],
		]);
		expect(fs.readFileSync(path.join(copyDir, "spaces/west/store.json"))).toEqual(store);
		expect(fs.readFileSync(path.join(copyDir, "spaces", eligible, "store.json"), "utf8")).toBe(boundaryStore);
		expect(fs.readFileSync(path.join(copyDir, "reports"), "utf8")).toBe("root marker\n");
		expect(fs.readFileSync(path.join(copyDir, "spaces/west/no-reports"), "utf8")).toBe("tower marker\n");

		const migrated = runMigrate(["--from", copyDir, "--to", targetDb], env);
		expect(migrated).toMatchObject({ exitCode: 0 });
		using db = new Database(targetDb, { readonly: true });
		expect(db.query("SELECT reports_enabled FROM towers WHERE id = 'west'").values()).toEqual([[0]]);
	});

	function leaveUncheckpointedWal(sourceDb: string, root: string): void {
		const writer = Bun.spawnSync([process.execPath, "-e", `
			import { Database } from 'bun:sqlite';
			const db = new Database(process.env.TEST_DB);
			db.exec('PRAGMA journal_mode=WAL; CREATE TABLE wal_only (id); INSERT INTO wal_only VALUES (1)');
			process.kill(process.pid, 'SIGKILL');
		`], { cwd: root, env: { TEST_DB: sourceDb } });
		expect(writer.signalCode).toBe("SIGKILL");
		expect(fs.statSync(`${sourceDb}-wal`).size).toBeGreaterThan(0);
	}

	test.each([
		["missing", null],
		["corrupt", "Not a database\n"],
	])("leaves an unadmitted copy when scratchpad.db is %s", (_label, contents) => {
		const fixture = migrationCopyFixture("databases");
		// With no reader holding the WAL open, a writeable backup connection can checkpoint on close.
		leaveUncheckpointedWal(path.join(fixture.liveDir, TICKET_FILE), fixture.root);
		const allowedShm = [`${TICKET_FILE}-shm`];
		const sourceDb = path.join(fixture.liveDir, SCRATCHPAD_FILE);
		fs.unlinkSync(sourceDb);
		if (contents !== null) fs.writeFileSync(sourceDb, contents);
		const before = snapshotTree(fixture.liveDir, allowedShm);
		const result = runMigrationCopy([fixture.liveDir, fixture.copyDir], fixture.root);
		expect(result.exitCode).not.toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("SQLite backup: scratchpad.db");
		expect(fs.readdirSync(fixture.copyDir)).toContain(TICKET_FILE);
		expect(snapshotTree(fixture.liveDir, allowedShm)).toEqual(before);
		expectIncompleteCopy(fixture);
	});

	test.skipIf(process.getuid?.() === 0)("refuses a WAL source when SQLite cannot create its missing SHM", () => {
		const fixture = migrationCopyFixture("databases");
		const sourceDb = path.join(fixture.liveDir, SCRATCHPAD_FILE);
		leaveUncheckpointedWal(sourceDb, fixture.root);
		fs.unlinkSync(`${sourceDb}-shm`);
		fs.chmodSync(fixture.liveDir, 0o500);
		try {
			const before = snapshotTree(fixture.liveDir);
			const result = runMigrationCopy([fixture.liveDir, fixture.copyDir], fixture.root);
			expect(result.exitCode).not.toBe(0);
			expect(result.stdout).toBe("");
			expect(result.stderr).toContain("SQLite backup: scratchpad.db");
			expect(snapshotTree(fixture.liveDir)).toEqual(before);
			expect(fs.statSync(fixture.liveDir).mode & 0o777).toBe(0o500);
			expectIncompleteCopy(fixture);
		} finally {
			fs.chmodSync(fixture.liveDir, 0o700);
		}
	});

	function runWithFault({ root, liveDir, copyDir }: MigrationCopyFixture, command: string, body: string) {
		const shim = path.join(root, "commands");
		fs.mkdirSync(shim);
		fs.writeFileSync(path.join(shim, command), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
		return runMigrationCopy([liveDir, copyDir], root, { PATH: `${shim}:${process.env.PATH}` });
	}

	test.each([
		["mkdir", "destination creation"],
		["cp", "snapshot copying"],
		["mv", "admission-marker publication"],
	])("reports the failed step when %s fails, without exposing terminal input", (command, step) => {
		const fixture = migrationCopyFixture("west");

		const result = runWithFault(fixture, command, `printf 'raw diagnostic\\033[2J\\n%s\\n' "$@" >&2; exit 1`);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr).toContain(step);
		expect(result.stderr).not.toMatch(/raw diagnostic|\x1b/);
		expect(result.stdout).toBe("");
		if (command === "mkdir") expect(fs.existsSync(fixture.copyDir)).toBe(false);
		else expectIncompleteCopy(fixture);
	});

	test("an interruption during snapshot copying leaves no admission marker", () => {
		const fixture = migrationCopyFixture("west");
		const result = runWithFault(fixture, "cp", 'kill -TERM "$PPID"\nexit 1');
		expect(result.exitCode).not.toBe(0);
		expect(result.stdout).toBe("");
		expect(fs.readdirSync(fixture.copyDir).sort()).toEqual(["airport.db", "scratchpad.db", "spaces"]);
		expectIncompleteCopy(fixture);
	});

	test.each([
		["spaces", "link", "snapshot copying: spaces"],
		["spaces/west", "link", "snapshot copying: tower"],
		["spaces/east", "dangling", "snapshot copying: tower"],
		["spaces/west/store.json", "link", "snapshot copying: store.json"],
		["spaces/west/store.json", "hardlink", "snapshot copying: store.json"],
		["spaces/west/store.json", "fifo", "snapshot copying: store.json"],
		["reports", "dangling", "marker copying: reports"],
		["no-reports", "hardlink", "marker copying: no-reports"],
		["spaces/west/reports", "directory", "marker copying: reports"],
		["spaces/west/no-reports", "dangling", "marker copying: no-reports"],
		["airport.db", "link", "SQLite backup: airport.db"],
		["scratchpad.db", "hardlink", "SQLite backup: scratchpad.db"],
		["airport.db", "directory", "SQLite backup: airport.db"],
		["airport.db-wal", "dangling", "SQLite backup: airport.db"],
		["scratchpad.db-wal", "directory", "SQLite backup: scratchpad.db"],
		["airport.db-shm", "hardlink", "SQLite backup: airport.db"],
		["scratchpad.db-shm", "directory", "SQLite backup: scratchpad.db"],
		["airport.db-journal", "file", "SQLite backup: airport.db"],
		["scratchpad.db-journal", "dangling", "SQLite backup: scratchpad.db"],
	])("refuses unsafe source %s (%s) without publishing a marker", (relative, kind, step) => {
		const { root, liveDir, copyDir } = migrationCopyFixture("west");
		const target = path.join(liveDir, relative);
		const original = path.join(root, "original");
		if (fs.existsSync(target)) fs.renameSync(target, original);
		switch (kind) {
			case "link": fs.symlinkSync(original, target); break;
			case "dangling": fs.symlinkSync("missing", target); break;
			case "hardlink":
				if (!fs.existsSync(original)) fs.writeFileSync(original, "linked bytes");
				fs.linkSync(original, target);
				break;
			case "directory": fs.mkdirSync(target); break;
			case "file": fs.writeFileSync(target, ""); break;
			case "fifo": expect(Bun.spawnSync(["mkfifo", target]).exitCode).toBe(0); break;
		}

		const result = runMigrationCopy([liveDir, copyDir], root);
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr).toContain(step);
		expect(result.stdout).toBe("");
		expect(fs.readdirSync(copyDir)).not.toContain(".airport-import-copy");
	});

	test("creates an empty spaces directory when the source has no spaces or report markers", () => {
		const { root, liveDir, copyDir } = migrationCopyFixture("databases");

		expect(runMigrationCopy([liveDir, copyDir], root)).toMatchObject({ exitCode: 0 });
		expect(fs.readdirSync(copyDir).sort()).toEqual([".airport-import-copy", "airport.db", "scratchpad.db", "spaces"]);
		expect(fs.readdirSync(path.join(copyDir, "spaces"))).toEqual([]);
	});
});

describe("airport-server migrate CLI", () => {
	test.each([
		["no arguments", []],
		["missing --from", ["--to", "new.db"]],
		["duplicate --to", ["--from", "copy", "--to", "one", "--to", "two"]],
		["unsupported --allow-claimed flag", ["--from", "copy", "--to", "new.db", "--allow-claimed"]],
	])("refuses invalid arguments (%s) with exact usage", (_label, args) => {
		expect(runMigrate(args, {})).toEqual({
			exitCode: 1, stdout: "", stderr: "airport-server migrate: usage: airport-server migrate --from <copy-dir> [--to <new-db-path>]\n",
		});
	});

	test.each([
		["HOME default live root", ({ root, copyDir, env }) => {
			env.HOME = path.join(root, "home");
			aliasCopy(copyDir, path.join(env.HOME, ".local", "state"));
			return `unsafe copy: overlaps a live directory: ${JSON.stringify(path.join(env.HOME, ".local", "state", "airport"))}`;
		}],
		["XDG_STATE_HOME live root", ({ root, copyDir, env }) => {
			env.XDG_STATE_HOME = path.join(root, "xdg");
			aliasCopy(copyDir, env.XDG_STATE_HOME);
			return `unsafe copy: overlaps a live directory: ${JSON.stringify(path.join(env.XDG_STATE_HOME, "airport"))}`;
		}],
		["AIRPORT_HOME live root", ({ copyDir, env }) => {
			env.AIRPORT_HOME = copyDir;
			return `unsafe copy: overlaps a live directory: ${JSON.stringify(copyDir)}`;
		}],
		["AIRPORT_SERVER_HOME equals copy", ({ copyDir, env }) => {
			env.AIRPORT_SERVER_HOME = copyDir;
			return `unsafe copy: overlaps a live directory: ${JSON.stringify(copyDir)}`;
		}],
		["AIRPORT_SERVER_HOME inside copy", ({ copyDir, env }) => {
			const nested = path.join(copyDir, "server");
			env.AIRPORT_SERVER_HOME = nested;
			return `unsafe copy: overlaps a live directory: ${JSON.stringify(nested)}`;
		}],
		["copy inside AIRPORT_SERVER_HOME", ({ root, env }) => {
			env.AIRPORT_SERVER_HOME = root;
			return `unsafe copy: overlaps a live directory: ${JSON.stringify(root)}`;
		}],
		["AIRPORT_SERVER_DB_PATH inside copy", ({ copyDir, env }) => {
			const dbPath = path.join(copyDir, TICKET_FILE);
			env.AIRPORT_SERVER_DB_PATH = dbPath;
			return `unsafe copy: contains the configured server database: ${JSON.stringify(dbPath)}`;
		}],
	] satisfies [string, (fixture: ImportFixture) => string][])(
		"refuses env-derived live path (%s) without changing copy or destination", (_label, configure) => {
			const fixture = importFixture();
			expectRefusal(fixture, `airport-server migrate: ${configure(fixture)}\n`);
		},
	);

	test.each([
		["trailing slash", "new.db/"],
		["dot segment", "."],
		["parent segment", ".."],
	])("refuses malformed destination target (%s) without changing copy or destination", (_label, suffix) => {
		const fixture = importFixture();
		expectRefusal(fixture, "airport-server migrate: unsafe destination: expected a database filename\n", `${fixture.destDir}/${suffix}`);
	});

	test("empty admitted copy succeeds with exact zero/none proof, exclusions, and no bootstrap files or events", () => {
		const { destDir, targetDb, unusedHome, migrate } = importFixture();

		const result = migrate();
		expect(result).toEqual({ exitCode: 0, stderr: "", stdout: proofReport("empty") });
		expect(fs.readdirSync(destDir).sort()).toEqual(["airport.db"]);
		expect(snapshotTree(unusedHome)).toEqual([]);

		using db = new Database(targetDb, { readonly: true });
		expect(db.query(`SELECT (SELECT count(*) FROM events), (SELECT count(*) FROM tokens),
			(SELECT count(*) FROM towers)`).values()).toEqual([[0, 0, 0]]);
	});

	test("normal invented copy migrates counts, durable fields, history, and seeds tower cursors to MAX update id", () => {
		const { copyDir, targetDb, env } = importFixture("normal");

		const result = runMigrate(["--to", targetDb, "--from", copyDir], env);

		expect(result).toEqual({ exitCode: 0, stderr: "", stdout: proofReport("normal") });
		using db = new Database(targetDb, { readonly: true });
		expect(db.query(`SELECT id, place_key, place_path, repo_label, label, folder, space_folder, reports_enabled, created_at
			FROM towers ORDER BY id`).values()).toEqual([
			["east", "/sample/east", "/sample/east", "East", "East", "/sample/east", "/sample/east-space", 0, 0],
			["west", "/sample/main", "/sample/main", "West", "West", "/sample/west", "/sample/west-space", 1, 70],
		]);
		expect(db.query(`SELECT id, repo_json, controller_json, controller_terminal_key FROM towers ORDER BY id`).values()
			.map(([id, repo, controller, key]) => [id, JSON.parse(String(repo)), JSON.parse(String(controller)), key])).toEqual([
			["east", null, null, null],
			["west", { key: "repo-west", label: "West", main: "/sample/main", folder: null },
				{ terminal: "seat1", tab: "tab1", since: 70, launched: 80 }, "seat1"],
		]);
		expect(db.query("SELECT tower_id, watch_seconds, log_cursor, post_cursor FROM controller_state ORDER BY tower_id").values()).toEqual([
			["east", 86400, 23, null], ["west", 45, 23, null],
		]);
		expect(db.query("SELECT hold_number FROM flight_conditions").values()).toEqual([]);

		expect(db.query(`SELECT id, place_key, place_label, title, body, state, rank, filed_by, parent, created_at, updated_at
			FROM tickets ORDER BY id`).values()).toEqual([
			[1, "/sample/main", "West", "Parent work", "Top body", "new", null, "west", null, 100, 106],
			[2, "/sample/main", "West", "Queued child", "Child body", "ready", 2, "west", 1, 110, 225],
			[3, "/sample/main", "West", "First done", "Done one", "done", 1, "west", null, 130, 162],
			[4, "/sample/east", "East", "Second done", "Done two", "closed", 1, "east", null, 170, 205],
			[5, "/sample/east", "East", "Closed item", "Closed body", "closed", null, "east", null, 210, 220],
		]);
		expect(db.query(`SELECT id, holder, holder_flight, assigned_to, claimed_at, branch, pull, closed_as
			FROM tickets ORDER BY id`).values()).toEqual([
			[1, null, null, null, null, null, null, null],
			[2, null, null, null, null, "work/letgo", null, null],
			[3, null, null, null, null, "work/fern", "https://example.test/pull/3", null],
			[4, null, null, null, null, null, null, "merged"],
			[5, null, null, null, null, null, null, "dropped"],
		]);
		expect(db.query(`SELECT ticket_id, state, author, text, closed_as, at
			FROM ticket_updates ORDER BY ticket_id, id`).values()).toEqual([
			[1, "new", "west", "", null, 100],
			[2, "new", "west", "", null, 110],
			[2, "ready", "west", "", null, 120],
			[2, "ready", "controller:west", "given to west/fern@seat1: Try this", null, 122],
			[2, "claimed", "west/fern@seat1", "", null, 124],
			[2, "ready", "west/fern@seat1", "let go: switching; branch work/letgo", null, 126],
			[2, "claimed", "west/tern@seat2", "", null, 127],
			[2, "ready", "controller:west", "released: flight exited; branch work/letgo", null, 128],
			[3, "new", "west", "", null, 130],
			[3, "ready", "west", "", null, 140],
			[3, "claimed", "west/fern@seat1", "", null, 150],
			[3, "claimed", "west/fern@seat1", "Shipped one", null, 160],
			[3, "done", "west/fern@seat1", "", null, 160],
			[3, "done", "controller:west", "Check edge case", null, 162],
			[3, "done", "controller:west", "sent back to west/fern@seat1: Needs another pass", null, 164],
			[4, "new", "east", "", null, 170],
			[4, "ready", "east", "", null, 180],
			[4, "claimed", "east/rail@seat2", "", null, 190],
			[4, "claimed", "east/rail@seat2", "Shipped two", null, 200],
			[4, "done", "east/rail@seat2", "", null, 200],
			[4, "closed", "controller:east", "", "merged", 205],
			[5, "new", "east", "", null, 210],
			[5, "closed", "east", "", "dropped", 220],
		]);
		expect(db.query("SELECT name, colour FROM labels ORDER BY name").values()).toEqual([["bug", "red"], ["spare", "cyan"]]);
		expect(db.query("SELECT ticket_id, label FROM ticket_labels").values()).toEqual([[2, "bug"]]);
		expect(db.query("SELECT ticket_id, waits_for FROM ticket_waits").values()).toEqual([[2, 5]]);
		expect(db.query(`SELECT id, tower_id, text, at, standing_rule, struck_at, reason, evidence
			FROM scratchpad_entries ORDER BY id`).values()).toEqual([
			[1, "west", "Keep rollback backups", 300, 1, null, null, "from docs"],
			[2, "east", "Old note", 310, 0, 320, "obsolete", null],
		]);
		expect(db.query("SELECT id, omp_session_id, state, tower_id FROM flight_plans ORDER BY id").values()).toEqual([
			[1, "sess-complete", "complete", "west"], [2, "sess-ended", "ended", null],
		]);
		const plan = db.query<{ doc: string }, []>("SELECT doc FROM flight_plans WHERE id = 1").get()!;
		const { omp_session_id, session, objectives, steps } = JSON.parse(plan.doc);
		expect([omp_session_id, session, objectives]).toStrictEqual(["sess-complete", undefined, ["Ship feature"]]);
		expect(steps.map((s: Record<string, unknown>) => ({
			id: s.id, state: s.state, spec: s.spec, result: s.result, dropped: s.dropped,
			fails: s.fails, holds_at: s.holds_at, holdsAt: s.holdsAt,
		}))).toStrictEqual([
			{ id: "research", state: "completed", spec: undefined, result: "Found", dropped: undefined, fails: 0, holds_at: 2, holdsAt: undefined },
			{ id: "build", state: "completed", spec: "local://spec.md", result: "Added guard", dropped: undefined, fails: 1, holds_at: 2, holdsAt: undefined },
			{ id: "extra", state: "dropped", spec: undefined, result: undefined, dropped: "covered in research", fails: 0, holds_at: 2, holdsAt: undefined },
			{ id: "review", state: "completed", spec: undefined, result: "Clean", dropped: undefined, fails: 0, holds_at: 2, holdsAt: undefined },
		]);
		expect(steps[1].checks).toEqual([
			{
				n: 1, started: 412, commits: ["c111111"], verdict: "fail", at: 414,
				explanation: "Missing guard",
				findings: [{ priority: "P1", title: "Guard missing", evidence: "line 42", answer: { disposition: "fixed" } }],
				corrections: ["Add guard"], commands: [], checker: "chk-1",
			},
			{
				n: 2, started: 416, commits: ["c222222"], verdict: "pass", at: 418,
				explanation: "Guard verified", findings: [], corrections: [], commands: [], checker: "chk-2",
			},
		]);
		expect(db.query("SELECT seq FROM sqlite_sequence WHERE name = 'flight_plans'").values()).toEqual([[4]]);
	});

	test("tower cursor starts at 0 when imported history is empty", () => {
		const { targetDb, migrate } = importFixture("solo");
		expect(migrate().exitCode).toBe(0);

		using db = new Database(targetDb, { readonly: true });
		expect(db.query("SELECT tower_id, watch_seconds, log_cursor FROM controller_state").values()).toEqual([["solo", null, 0]]);
	});

	test("successful migration leaves source tree entries and file bytes identical", () => {
		const { copyDir, migrate } = importFixture("sample");
		const before = snapshotTree(copyDir);

		const result = migrate();

		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		expect(snapshotTree(copyDir)).toEqual(before);
	});

	test("claimed tickets refuse migration in numeric order, warn about stale staging, and leave both trees unchanged", () => {
		const fixture = importFixture("claims");
		const stale = path.join(fs.realpathSync(fixture.destDir), ".airport-import-interrupted");
		fs.mkdirSync(stale);
		fs.writeFileSync(path.join(stale, "database"), "interrupted");
		expectRefusal(fixture, [
			`airport-server migrate: warning: leftover staging directory beside destination: ${JSON.stringify(stale)}; safe to remove only after confirming no importer is running, and never open its database in SQLite`,
			"airport-server migrate: claimed tickets must be drained before migration:",
			'#3 place="folder:/sample/east" holder="east/rail@seat2"',
			'#8 place="repo-west" holder="west/fern@seat1"',
			"",
		].join("\n"));
	});

	test("stamped v3 airport.db missing tickets refuses migration without changing source or destination", () => {
		const fixture = importFixture();
		const ticketDbPath = path.join(fixture.copyDir, TICKET_FILE);
		fs.rmSync(ticketDbPath);
		{
			using emptyV3 = new Database(ticketDbPath);
			emptyV3.exec("PRAGMA journal_mode = DELETE; PRAGMA user_version = 3;");
		}

		expectRefusal(fixture, "airport-server migrate: invalid legacy schema: missing table tickets\n");
	});

	test("prepares and imports exactly the committed WAL snapshots without changing source record bytes", () => {
		const fixture = walLiveFixture();
		const rootShm = ["airport.db-shm", "scratchpad.db-shm"];
		fs.writeFileSync(path.join(fixture.home, ".sqliterc"), ".quit\n");
		try {
			for (const file of [TICKET_FILE, SCRATCHPAD_FILE]) {
				const walPath = path.join(fixture.liveDir, `${file}-wal`);
				expect(fs.existsSync(walPath)).toBe(true);
				expect(fs.statSync(walPath).size).toBeGreaterThan(0);
			}

			const before = snapshotTree(fixture.liveDir, rootShm);
			const prepare = runMigrationCopy([path.basename(fixture.liveDir), path.basename(fixture.copyDir)], fixture.root);
			expect(snapshotTree(fixture.liveDir, rootShm)).toEqual(before);
			expect(prepare).toMatchObject({ exitCode: 0 });
			expect(prepare.stderr).toContain("Finish or let go of flights and stop writers before copying");
			expect(prepare.stderr).toContain("Do not use bare airport");
			expect(prepare.stdout).not.toContain("\x1b");
			const lines = prepare.stdout.split("\n");
			expect(lines).toHaveLength(3);
			const [copyPath, command, end] = lines;
			expect(command).toStartWith('"$SERVER_BIN" migrate ');
			expect(end).toBe("");
			const server = path.join(fixture.root, "built server");
			fs.writeFileSync(server, "#!/bin/bash\nprintf '%s\\0' \"$@\"\n", { mode: 0o700 });
			const printed = Bun.spawnSync(["/bin/bash", "-c", `printf '%s\\0' ${copyPath}\n${command}`], {
				env: { SERVER_BIN: server }, stdout: "pipe", stderr: "pipe",
			});
			expect(printed.exitCode).toBe(0);
			expect(printed.stdout.toString().split("\0")).toEqual([
				fixture.copyDir, "migrate", "--from", fixture.copyDir, "",
			]);
		} finally {
			fixture.releaseConnections();
		}
		expect(snapshotTree(fixture.destDir)).toEqual([]);
		expect(fs.readFileSync(path.join(fixture.copyDir, ".airport-import-copy"), "utf8")).toBe("airport-import-copy-v1\n");

		for (const file of [TICKET_FILE, SCRATCHPAD_FILE]) {
			using copyDb = new Database(path.join(fixture.copyDir, file), { readonly: true });
			expect(copyDb.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
			expect(copyDb.query("PRAGMA journal_mode").values()).toEqual([["delete"]]);
			const table = file === TICKET_FILE ? "tickets" : "entries";
			expect(copyDb.query(`SELECT id FROM ${table} ORDER BY id`).values()).toEqual([[1], [2]]);
			for (const suffix of ["-wal", "-journal", "-shm"]) {
				expect(fs.existsSync(path.join(fixture.copyDir, `${file}${suffix}`))).toBe(false);
			}
		}

		const result = runMigrate(["--from", fixture.copyDir, "--to", fixture.targetDb], fixture.env);
		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		expect(parseArchiveSummary(result.stdout)).toEqual({
			imported: { towers: 1, watches: 0, scratchpad_entries: 2, plans: 0 },
			skipped_plans: [],
			towers_with_flights: [],
			dropped_cursors: [],
			dropped_unknown_keys: [],
			adjusted_watches: [],
			skipped_watches: [],
			unowned_plans: [],
			malformed_watches: [],
			skipped_tower_directories: [],
			pending_handover_tickets: [],
		});

		using db = new Database(fixture.targetDb, { readonly: true });
		expect(db.query("SELECT id, title, body FROM tickets ORDER BY id").values()).toEqual([
			[1, "Main ticket", "Checkpointed body"],
			[2, "WAL ticket", "Only in WAL until backed up"],
		]);
		expect(db.query("SELECT id, text, standing_rule, evidence FROM scratchpad_entries ORDER BY id").values()).toEqual([
			[1, "Checkpointed note", 0, null],
			[2, "WAL note", 1, "from wal"],
		]);
		expect(db.query("SELECT id, reports_enabled FROM towers").values()).toEqual([["west", 1]]);
	});

	test("explicit serve starts against an empty migrated database in a disposable home and bootstraps auth", async () => {
		const { unusedHome, migrate, serve } = importFixture();
		expect(migrate().exitCode).toBe(0);

		const { url, humanToken } = await serve();
		expect(fs.existsSync(path.join(unusedHome, "human-token"))).toBe(true);
		expect(humanToken.length).toBeGreaterThan(0);
		expect((await api(url, "/api/v1/towers")).status).toBe(401);
		expect(await api(url, "/api/v1/towers", "GET", bearer(humanToken))).toEqual({ status: 200, body: { towers: [] } });
	});

	test("serving a migrated database returns empty controller news at the seeded cursor", async () => {
		const { migrate, serve } = importFixture("normal");
		expect(migrate().exitCode).toBe(0);

		const { url, humanToken } = await serve();
		for (const tower of ["west", "east"] as const) {
			const controller = await mintToken(url, humanToken, {
				role: "controller",
				tower_id: tower,
				terminal_key: `ctrl-${tower}`,
			});
			const news = await api<ControllerNewsResponse>(
				url,
				`/api/v1/towers/${tower}/controller/news`,
				"GET",
				bearer(controller),
			);
			expect(news).toEqual({ status: 200, body: { updates: [], cursor: 23, posts: [], post_cursor: 0, conditions: [] } });
		}
	});

	test("rewrites legacy place keys from top-folder snapshots, non-.git repo snapshots, and snapshot-less .git and folder: ticket places", () => {
		const { copyDir, targetDb, env } = importFixture();
		for (const [id, doc] of [
			["west", { version: 2, space: "west", label: "West", folder: "/sample/west", spaceFolder: "/sample/west", repo: { key: "/sample/west/.git", label: "West", main: "/sample/west" }, flights: [] }],
			["sub", { version: 2, space: "sub", label: "Sub", folder: "/sample/sub", spaceFolder: "/sample/sub", repo: { key: "/sample/parent/.git/modules/sub", label: "Sub", main: "/sample/sub" }, flights: [] }],
			["notes", { version: 2, space: "notes", label: "Notes", folder: "/sample/notes", spaceFolder: "/sample/notes", flights: [] }],
			["site", { version: 2, space: "site", label: "site.git", folder: "/sample/site.git", spaceFolder: "/sample/site.git", flights: [] }],
		] as const) {
			const dir = path.join(copyDir, "spaces", id);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, "store.json"), JSON.stringify(doc));
		}
		{
			using legacy = new Database(path.join(copyDir, "airport.db"));
			const add = (id: number, repo: string, label: string) => {
				legacy.run(
					`INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated)
					 VALUES (?, ?, ?, ?, 'Body', 'new', 'controller:west', 100, 100)`,
					[id, repo, label, `Ticket ${id}`],
				);
				legacy.run("INSERT INTO log (ticket, kind, author, text, at) VALUES (?, 'filed', 'controller:west', '', 100)", [id]);
			};
			add(1, "/sample/west/.git", "West");
			add(2, "/sample/west/.git", "West");
			add(3, "/sample/parent/.git/modules/sub", "Sub");
			add(4, "/sample/orphan-repo/.git", "OrphanRepo");
			add(5, "folder:/sample/orphan-dir", "OrphanDir");
			add(6, "folder:/sample/site.git", "site.git");
		}

		const result = runMigrate(["--from", copyDir, "--to", targetDb], env);
		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stdout).toContain("tickets per place: ok (5 places)\nintegrity_check: ok\n");

		using db = new Database(targetDb, { readonly: true });
		expect(db.query("SELECT id, place_key, place_path FROM towers ORDER BY id").values()).toEqual([
			["notes", "/sample/notes", "/sample/notes"],
			["site", "/sample/site.git", "/sample/site.git"],
			["sub", "/sample/sub", "/sample/sub"],
			["west", "/sample/west", "/sample/west"],
		]);
		expect(db.query("SELECT id, place_key FROM tickets ORDER BY id").values()).toEqual([
			[1, "/sample/west"],
			[2, "/sample/west"],
			[3, "/sample/sub"],
			[4, "/sample/orphan-repo"],
			[5, "/sample/orphan-dir"],
			[6, "/sample/site.git"],
		]);
	});

	test("refuses unmapped and invalid legacy ticket place keys by kind with counts before writing anything", () => {
		const { copyDir, targetDb, destDir, env } = importFixture();
		{
			using legacy = new Database(path.join(copyDir, "airport.db"));
			const add = (id: number, repo: string) => {
				legacy.run(
					`INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated)
					 VALUES (?, ?, 'Place', ?, 'Body', 'new', 'controller:west', 100, 100)`,
					[id, repo, `Ticket ${id}`],
				);
				legacy.run("INSERT INTO log (ticket, kind, author, text, at) VALUES (?, 'filed', 'controller:west', '', 100)", [id]);
			};
			add(1, "mystery-key");
			add(2, "mystery-key");
			add(3, "place:/sample/custom");
			add(4, "folder:relative/dir");
			add(5, "/.git");
		}

		const result = runMigrate(["--from", copyDir, "--to", targetDb], env);
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("cannot rewrite legacy place identifiers:");
		expect(result.stderr).toContain("invalid_folder_key=1");
		expect(result.stderr).toContain("invalid_git_dir_key=1");
		expect(result.stderr).toContain("unmapped_key=3");
		for (const raw of ["mystery-key", "/sample/custom", "relative/dir"]) {
			expect(result.stderr).not.toContain(raw);
		}
		expect(fs.existsSync(targetDb)).toBe(false);
		expect(fs.readdirSync(destDir)).toEqual([]);
	});

	test("refuses conflicting and invalid tower snapshot places by kind with counts before writing anything", () => {
		const { copyDir, targetDb, destDir, env } = importFixture();
		for (const [id, doc] of [
			["a", { version: 2, space: "a", label: "A", folder: "/sample/a", spaceFolder: "/sample/a", repo: { key: "/sample/shared/.git", label: "A", main: "/sample/a" }, flights: [] }],
			["b", { version: 2, space: "b", label: "B", folder: "/sample/b", spaceFolder: "/sample/b", repo: { key: "/sample/shared/.git", label: "B", main: "/sample/b" }, flights: [] }],
			["bad", { version: 2, space: "bad", label: "Bad", folder: "relative/folder", spaceFolder: "relative/folder", flights: [] }],
			["badrepo", { version: 2, space: "badrepo", label: "BadRepo", folder: "/sample/badrepo", spaceFolder: "/sample/badrepo", repo: { key: "/sample/x/.git", label: "BadRepo", main: "relative/main" }, flights: [] }],
		] as const) {
			const dir = path.join(copyDir, "spaces", id);
			fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(dir, "store.json"), JSON.stringify(doc));
		}

		const result = runMigrate(["--from", copyDir, "--to", targetDb], env);
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("conflicting_tower_snapshot=1, invalid_tower_place=2");
		for (const raw of ["/sample/a", "/sample/b", "relative/folder", "relative/main"]) {
			expect(result.stderr).not.toContain(raw);
		}
		expect(fs.existsSync(targetDb)).toBe(false);
		expect(fs.readdirSync(destDir)).toEqual([]);
	});

	test("refuses two legacy ticket keys that would merge into one target place before writing anything", () => {
		const { copyDir, targetDb, destDir, env } = importFixture();
		{
			using legacy = new Database(path.join(copyDir, "airport.db"));
			for (const [id, repo] of [
				[1, "/sample/both/.git"],
				[2, "folder:/sample/both"],
			] as const) {
				legacy.run(
					`INSERT INTO tickets (id, repo, repoLabel, title, body, state, filedBy, created, updated)
					 VALUES (?, ?, 'Both', ?, 'Body', 'new', 'controller:west', 100, 100)`,
					[id, repo, `Ticket ${id}`],
				);
				legacy.run("INSERT INTO log (ticket, kind, author, text, at) VALUES (?, 'filed', 'controller:west', '', 100)", [id]);
			}
		}

		const result = runMigrate(["--from", copyDir, "--to", targetDb], env);
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("merged_places=1");
		expect(result.stderr).not.toContain("/sample/both");
		expect(fs.existsSync(targetDb)).toBe(false);
		expect(fs.readdirSync(destDir)).toEqual([]);
	});

	test.each([
		["AIRPORT_SERVER_HOME", (root: string, env: Record<string, string>) => {
			const home = path.join(root, "fresh-home");
			env.AIRPORT_SERVER_HOME = home;
			return home;
		}],
		["XDG_STATE_HOME beside legacy airport dir", (root: string, env: Record<string, string>) => {
			const xdg = path.join(root, "xdg");
			fs.mkdirSync(path.join(xdg, "airport"), { recursive: true });
			delete env.AIRPORT_SERVER_HOME;
			env.XDG_STATE_HOME = xdg;
			return path.join(xdg, "airport-server");
		}],
		["HOME beside legacy airport dir", (root: string, env: Record<string, string>) => {
			const userHome = path.join(root, "user-home");
			fs.mkdirSync(path.join(userHome, ".local", "state", "airport"), { recursive: true });
			delete env.AIRPORT_SERVER_HOME;
			delete env.XDG_STATE_HOME;
			env.HOME = userHome;
			return path.join(userHome, ".local", "state", "airport-server");
		}],
	])("migrate without --to resolves %s, creates a private home, and plain serve serves the imported tower and ticket over HTTP", async (_label, configureHome) => {
		const { root, copyDir, env } = importFixture("sample");
		const homeEnv = { ...env };
		const freshHome = configureHome(root, homeEnv);

		const result = runMigrate(["--from", copyDir], homeEnv);
		expect(result.exitCode).toBe(0);
		expect(result.stderr).toBe("");
		expect(fs.statSync(freshHome).mode & 0o777).toBe(0o700);
		expect(fs.existsSync(path.join(freshHome, "airport.db"))).toBe(true);

		const { url, humanToken, startLine } = await startServed(env, freshHome);
		expect(startLine).toBe(`airport-server serve: opened existing database in ${freshHome}\n`);
		const towers = await api<TowerListResponse>(url, "/api/v1/towers", "GET", bearer(humanToken));
		expect(towers.status).toBe(200);
		expect(towers.body.towers).toMatchObject([{ id: "west", place_key: "/sample/main", label: "West" }]);

		const ticket = await api<TicketView>(url, "/api/v1/tickets/1", "GET", bearer(humanToken));
		expect(ticket.status).toBe(200);
		expect(ticket.body.ticket).toMatchObject({ id: 1, title: "Sample", body: "Body", place_key: "/sample/main" });
	});

	test("migrate into a home whose server is running refuses and changes nothing", async () => {
		const { root, copyDir, env } = importFixture("sample");
		const runningHome = path.join(root, "running-home");
		fs.mkdirSync(runningHome, { mode: 0o700 });
		const { url, humanToken } = await startServed(env, runningHome);
		const beforeCopy = snapshotTree(copyDir);
		const homeEnv = { ...env, AIRPORT_SERVER_HOME: runningHome };

		for (const args of [
			["--from", copyDir],
			["--from", copyDir, "--to", path.join(runningHome, "other.db")],
		]) {
			const result = runMigrate(args, homeEnv);
			expect(result).toEqual({
				exitCode: 1,
				stdout: "",
				stderr: "airport-server migrate: server already running for this home\n",
			});
		}
		expect(fs.existsSync(path.join(runningHome, "other.db"))).toBe(false);
		expect(snapshotTree(copyDir)).toEqual(beforeCopy);
		expect(await api(url, "/api/v1/towers", "GET", bearer(humanToken))).toEqual({ status: 200, body: { towers: [] } });
	});

	test.each([
		["default --to with airport.db", "airport.db", undefined, "destination already exists: the server home already has a database; if it is an empty one a server created, move it aside"],
		["default --to with airport.db-wal", "airport.db-wal", undefined, "unsafe destination: destination database-wal sidecar exists"],
		["default --to with airport.db-shm", "airport.db-shm", undefined, "unsafe destination: destination database-shm sidecar exists"],
		["default --to with airport.db-journal", "airport.db-journal", undefined, "unsafe destination: destination database-journal sidecar exists"],
		["explicit --to other.db with airport.db", "airport.db", "other.db", "unsafe destination: the server home already has airport.db; if it is an empty one a server created, move it aside"],
		["explicit --to other.db with airport.db-wal", "airport.db-wal", "other.db", "unsafe destination: server home database-wal sidecar exists"],
		["explicit --to sub/other.db with airport.db", "airport.db", "sub/other.db", "unsafe destination: the server home already has airport.db; if it is an empty one a server created, move it aside"],
		["explicit --to other.db when other.db exists without airport.db", "other.db", "other.db", "destination already exists: the destination already has a database; if it is an empty one a server created, move it aside"],
	])("migrate into a server home that already has a database or sidecar refuses without leaving a lock (%s)", (_label, existing, explicitName, expected) => {
		const { root, copyDir, env } = importFixture("sample");
		const existingHome = path.join(root, "existing-home");
		fs.mkdirSync(existingHome, { mode: 0o700 });
		if (explicitName?.includes("/")) fs.mkdirSync(path.join(existingHome, path.dirname(explicitName)), { mode: 0o700 });
		fs.writeFileSync(path.join(existingHome, existing), "existing");
		const beforeHome = snapshotTree(existingHome);
		const beforeCopy = snapshotTree(copyDir);
		const args = explicitName ? ["--from", copyDir, "--to", path.join(existingHome, explicitName)] : ["--from", copyDir];

		const result = runMigrate(args, { ...env, AIRPORT_SERVER_HOME: existingHome });
		expect(result).toEqual({
			exitCode: 1,
			stdout: "",
			stderr: `airport-server migrate: ${expected}\n`,
		});
		expect(snapshotTree(existingHome)).toEqual(beforeHome);
		expect(snapshotTree(copyDir)).toEqual(beforeCopy);
	});

	test("migrate with explicit --to outside server home refuses when destination already exists", () => {
		const { root, copyDir, env } = importFixture("sample");
		const destDir = path.join(root, "outside-dest");
		fs.mkdirSync(destDir, { mode: 0o700 });
		const target = path.join(destDir, "airport.db");
		fs.writeFileSync(target, "existing");
		const beforeDest = snapshotTree(destDir);
		const beforeCopy = snapshotTree(copyDir);

		const result = runMigrate(["--from", copyDir, "--to", target], env);
		expect(result).toEqual({
			exitCode: 1,
			stdout: "",
			stderr: "airport-server migrate: destination already exists: the destination already has a database; if it is an empty one a server created, move it aside\n",
		});
		expect(snapshotTree(destDir)).toEqual(beforeDest);
		expect(snapshotTree(copyDir)).toEqual(beforeCopy);
	});

	test("a failed migrate into an empty server home removes the lock file it created", () => {
		const { root, copyDir, env } = importFixture("claims");
		const emptyHome = path.join(root, "empty-home");
		fs.mkdirSync(emptyHome, { mode: 0o700 });

		const result = runMigrate(["--from", copyDir], { ...env, AIRPORT_SERVER_HOME: emptyHome });
		expect(result.exitCode).toBe(1);
		expect(result.stdout).toBe("");
		expect(result.stderr).toContain("claimed tickets must be drained before migration:");
		expect(fs.readdirSync(emptyHome)).toEqual([]);
	});

	test("migrate without --to refuses when no home environment variable is set", () => {
		const { copyDir } = importFixture();
		expect(runMigrate(["--from", copyDir], {})).toEqual({
			exitCode: 1,
			stdout: "",
			stderr: "airport-server migrate: AIRPORT_SERVER_HOME, XDG_STATE_HOME, or HOME must be set\n",
		});
	});
});
