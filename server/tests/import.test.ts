import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { components } from "../../client/schema.d.ts";
import { SCRATCHPAD_FILE } from "../../core/store/scratchpad.ts";
import { TICKET_FILE } from "../../core/store/tickets/schema.ts";
import { type ImportFixture, importFixture, runMigrate, walLiveFixture } from "./import-fixture.ts";
import { api, bearer, mintToken } from "./tickets-fixture.ts";

type ControllerNewsResponse = components["schemas"]["ControllerNewsResponse"];

function snapshotTree(root: string) {
	return fs.readdirSync(root, { recursive: true, encoding: "utf8" }).sort().map(entry => {
		const file = path.join(root, entry);
		return fs.lstatSync(file).isDirectory()
			? [`${entry}/`]
			: [entry, new Bun.CryptoHasher("sha256").update(fs.readFileSync(file)).digest("hex")];
	});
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
	const base = {
		imported: { towers: 0, watches: 0, scratchpad_entries: 0, plans: 0 },
		skipped_plans: [] as { id: number; omp_session_id: string; state: string }[],
		towers_with_flights: [] as string[],
		dropped_cursors: [] as string[],
		dropped_unknown_keys: [] as string[],
		adjusted_watches: [] as { tower_id: string; from_seconds: number; to_seconds: number }[],
		skipped_watches: [] as { tower_id: string; watch_seconds: number }[],
		unowned_plans: [] as { id: number; omp_session_id: string }[],
		malformed_watches: [] as unknown[],
		skipped_tower_directories: [] as unknown[],
		pending_handover_tickets: [] as number[],
	};
	if (kind === "empty") return base;
	return {
		...base,
		imported: { towers: 2, watches: 2, scratchpad_entries: 2, plans: 2 },
		skipped_plans: [
			{ id: 3, omp_session_id: "sess-active", state: "active" },
			{ id: 4, omp_session_id: "sess-held", state: "held" },
		],
		adjusted_watches: [{ tower_id: "east", from_seconds: 100000, to_seconds: 86400 }],
		skipped_watches: [{ tower_id: "ghost", watch_seconds: 60 }],
		unowned_plans: [{ id: 2, omp_session_id: "sess-ended" }],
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
		"integrity_check: ok",
		"foreign_key_check: ok",
		"Left behind: inbox threads; deliveries; wake files; locks; live flights and sessions; pilot messages (all); " +
			"legacy conditions and cursors; assignment and withdrawal state; inbox pane; " +
			(normal ? "1 active and 1 held flight plans." : "0 active and 0 held flight plans."),
		`archive summary: ${JSON.stringify(archiveSummary(kind))}`,
		"",
	].join("\n");
}

describe("airport migrate CLI", () => {
	test.each([
		["no arguments", []],
		["missing --to", ["--from", "copy"]],
		["duplicate --to", ["--from", "copy", "--to", "one", "--to", "two"]],
		["unsupported --allow-claimed flag", ["--from", "copy", "--to", "new.db", "--allow-claimed"]],
	])("refuses invalid arguments (%s) with exact usage", (_label, args) => {
		expect(runMigrate(args, {})).toEqual({
			exitCode: 1, stdout: "", stderr: "airport migrate: usage: airport migrate --from <copy-dir> --to <new-db-path>\n",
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
		["AIRPORT_SERVER_HOME live root", ({ destDir, env }) => {
			env.AIRPORT_SERVER_HOME = destDir;
			return `unsafe destination: inside a live directory: ${JSON.stringify(destDir)}`;
		}],
		["AIRPORT_SERVER_DB_PATH inside copy", ({ copyDir, env }) => {
			const dbPath = path.join(copyDir, TICKET_FILE);
			env.AIRPORT_SERVER_DB_PATH = dbPath;
			return `unsafe copy: contains the configured server database: ${JSON.stringify(dbPath)}`;
		}],
	] satisfies [string, (fixture: ImportFixture) => string][])(
		"refuses env-derived live path (%s) without changing copy or destination", (_label, configure) => {
			const fixture = importFixture();
			expectRefusal(fixture, `airport migrate: ${configure(fixture)}\n`);
		},
	);

	test.each([
		["trailing slash", "new.db/"],
		["dot segment", "."],
		["parent segment", ".."],
	])("refuses malformed destination target (%s) without changing copy or destination", (_label, suffix) => {
		const fixture = importFixture();
		expectRefusal(fixture, "airport migrate: unsafe destination: expected a database filename\n", `${fixture.destDir}/${suffix}`);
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
			["east", "folder:/sample/east", "/sample/east", "East", "East", "/sample/east", "/sample/east-space", 0, 0],
			["west", "repo-west", "/sample/main", "West", "West", "/sample/west", "/sample/west-space", 1, 70],
		]);
		expect(db.query(`SELECT id, repo_json, controller_json, controller_terminal_key FROM towers ORDER BY id`).values()
			.map(([id, repo, controller, key]) => [id, JSON.parse(String(repo)), JSON.parse(String(controller)), key])).toEqual([
			["east", null, null, null],
			["west", { key: "repo-west", label: "West", main: "/sample/main", folder: null },
				{ terminal: "seat1", tab: "tab1", since: 70, launched: 80 }, "seat1"],
		]);
		expect(db.query("SELECT tower_id, watch_seconds, log_cursor FROM controller_state ORDER BY tower_id").values()).toEqual([
			["east", 86400, 23], ["west", 45, 23],
		]);

		expect(db.query(`SELECT id, place_key, place_label, title, body, state, rank, filed_by, parent, created_at, updated_at
			FROM tickets ORDER BY id`).values()).toEqual([
			[1, "repo-west", "West", "Parent work", "Top body", "new", null, "west", null, 100, 106],
			[2, "repo-west", "West", "Queued child", "Child body", "ready", 2, "west", 1, 110, 225],
			[3, "repo-west", "West", "First done", "Done one", "done", 1, "west", null, 130, 162],
			[4, "folder:/sample/east", "East", "Second done", "Done two", "closed", 1, "east", null, 170, 205],
			[5, "folder:/sample/east", "East", "Closed item", "Closed body", "closed", null, "east", null, 210, 220],
		]);
		expect(db.query(`SELECT id, holder, holder_flight, assigned_to, claimed_at, branch, pull, closed_as
			FROM tickets ORDER BY id`).values()).toEqual([
			[1, null, null, null, null, null, null, null],
			[2, null, null, null, null, "work/letgo", null, null],
			[3, "west/fern@seat1", "archived", null, 150, "work/fern", "https://example.test/pull/3", null],
			[4, "east/rail@seat2", "archived", null, 190, null, null, "merged"],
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
				findings: [{ priority: "P1", title: "Guard missing", evidence: "line 42" }],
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
			`airport migrate: warning: leftover staging directory beside destination: ${JSON.stringify(stale)}; safe to remove only after confirming no importer is running, and never open its database in SQLite`,
			"airport migrate: claimed tickets must be drained before migration:",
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

		expectRefusal(fixture, "airport migrate: invalid legacy schema: missing table tickets\n");
	});

	test("documented sqlite3 WAL backup commands prepare a DELETE-mode copy whose WAL-only rows migrate", () => {
		if (!Bun.which("sqlite3")) {
			throw new Error("sqlite3 CLI is required on PATH to run the WAL backup migration test");
		}
		const fixture = walLiveFixture();
		try {
			for (const file of [TICKET_FILE, SCRATCHPAD_FILE]) {
				const walPath = path.join(fixture.liveDir, `${file}-wal`);
				expect(fs.existsSync(walPath)).toBe(true);
				expect(fs.statSync(walPath).size).toBeGreaterThan(0);
			}

			const prepare = Bun.spawnSync(
				[
					"sh",
					"-eu",
					"-c",
					`umask 077
					cd "$1"
					mkdir -p spaces/west
					for db in airport.db scratchpad.db; do
						sqlite3 -readonly "$2/$db" ".backup $db"
						test "$(sqlite3 "$db" 'PRAGMA journal_mode=DELETE;')" = delete
						test ! -e "$db-wal" && test ! -e "$db-journal" || exit 1
						rm -f "$db-shm"
					done
					cp "$2/spaces/west/store.json" "spaces/west/store.json"
					cp "$2/reports" "reports"
					printf 'airport-import-copy-v1\\n' > .airport-import-copy`,
					"prepare-copy",
					fixture.copyDir,
					fixture.liveDir,
				],
				{ stdout: "pipe", stderr: "pipe" },
			);
			expect({ exitCode: prepare.exitCode, stderr: prepare.stderr.toString() }).toEqual({ exitCode: 0, stderr: "" });
		} finally {
			fixture.releaseReaders();
		}

		for (const file of [TICKET_FILE, SCRATCHPAD_FILE]) {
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
			expect(news).toEqual({ status: 200, body: { updates: [], cursor: 23, conditions: [] } });
		}
	});
});
