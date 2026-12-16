import { Database } from "bun:sqlite";
import { describe, expect, test, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { openTickets } from "../../../store/tickets/open.ts";
import { TICKET_FILE } from "../../../store/tickets/schema.ts";
import { TicketError } from "../../../store/tickets/types.ts";
import { add, addMany, cleanup, CONTROLLER, ERROR, newsOf, NOW, open, openOwn, race, REPO, scratch, snapshot } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

describe("openTickets", () => {
	test("creates a missing file readable by its owner only, with its schema", () => {
		const file = scratch();
		expect(fs.existsSync(file)).toBe(false);
		const store = openTickets(file);
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		expect(add(store).id).toBe(1);
		store.dispose();
	});

	test("creates a file with schema version 3", () => {
		const file = scratch();
		openTickets(file).dispose();
		const db = new Database(file);
		expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 3 });
		db.close();
	});

	test("creates an index on the parent of a ticket", () => {
		const file = scratch();
		openTickets(file).dispose();
		const db = new Database(file);
		expect(db.query("PRAGMA index_list(tickets)").all()).toEqual(expect.arrayContaining([expect.objectContaining({ name: "tickets_parent" })]));
		db.close();
	});

	test("throws and creates nothing when the folder is missing", () => {
		const folder = path.dirname(scratch());
		const file = path.join(folder, "missing", TICKET_FILE);
		expect(() => openTickets(file)).toThrow();
		expect(fs.readdirSync(folder)).toEqual([]);
	});

	test("refuses a file whose schema version is higher than its own", () => {
		const file = scratch();
		const db = new Database(file, { create: true });
		db.exec("PRAGMA user_version = 4");
		db.close();
		expect(() => openTickets(file)).toThrow(new TicketError(ERROR.newer));
		expect(() => openTickets(file)).toThrow(TicketError);
	});

	test("refuses a file that a newer airport raised to a later schema version", () => {
		const file = scratch();
		const first = openTickets(file);
		add(first);
		first.dispose();
		const db = new Database(file);
		db.exec("PRAGMA user_version = 4");
		db.close();
		expect(() => openTickets(file)).toThrow(new TicketError(ERROR.newer));
		expect(() => openTickets(file)).toThrow(TicketError);
	});

	test("refuses a file of version 2 put in its place by hand, naming airport.db, and leaves it byte for byte as it was", () => {
		const file = scratch();
		const db = new Database(file, { create: true });
		// In write-ahead mode, as the airport leaves its own file.
		db.exec("PRAGMA journal_mode = WAL");
		db.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, ticket INTEGER NOT NULL, kind TEXT NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL)");
		db.exec("PRAGMA user_version = 2");
		db.close();
		const before = fs.readFileSync(file);
		expect(() => openTickets(file)).toThrow(new TicketError("airport.db has version 2, which this airport does not read (it reads 3): give the airport a state folder of its own"));
		expect(fs.readFileSync(file).equals(before)).toBe(true);
	});

	test("refuses a file whose version is neither its own, a newer one nor 0 (a negative one) as one it does not read, and leaves it byte for byte as it was", () => {
		const file = scratch();
		const db = new Database(file, { create: true });
		db.exec("PRAGMA journal_mode = WAL");
		db.exec("CREATE TABLE flights (id TEXT PRIMARY KEY, title TEXT)");
		db.exec("INSERT INTO flights VALUES ('a', 'first')");
		db.exec("PRAGMA user_version = -1");
		db.close();
		const before = fs.readFileSync(file);
		expect(() => openTickets(file)).toThrow(new TicketError(ERROR.earlier));
		expect(() => openTickets(file)).toThrow(TicketError);
		expect(fs.readFileSync(file).equals(before)).toBe(true);
	});

	test("leaves no write-ahead or shared-memory file beside a file it refuses", () => {
		const file = scratch();
		const db = new Database(file, { create: true });
		db.exec("PRAGMA user_version = 4");
		db.close();
		expect(() => openTickets(file)).toThrow(new TicketError(ERROR.newer));
		expect([`${file}-wal`, `${file}-shm`].map((side) => fs.existsSync(side))).toEqual([false, false]);
	});

	test("leaves no write-ahead or shared-memory file beside a file in write-ahead mode that it refuses", () => {
		const file = scratch();
		openTickets(file).dispose();
		const db = new Database(file);
		db.exec("PRAGMA user_version = 4");
		db.close();
		expect(() => openTickets(file)).toThrow(new TicketError(ERROR.newer));
		expect([`${file}-wal`, `${file}-shm`].map((side) => fs.existsSync(side))).toEqual([false, false]);
	});

	test("creates no table in a file it refuses", () => {
		const file = scratch();
		const db = new Database(file, { create: true });
		db.exec("PRAGMA user_version = 4");
		db.close();
		expect(() => openTickets(file)).toThrow(new TicketError(ERROR.newer));
		const after = new Database(file);
		expect(after.query("SELECT name FROM sqlite_master").all()).toEqual([]);
		after.close();
	});

	test("keeps tickets, notes, sessions and controllers across a dispose and a reopen", () => {
		const file = scratch();
		const first = openOwn(file);
		addMany(first, 2);
		first.ready(REPO, [2, 1], CONTROLLER, 2_000);
		first.claim(2, "sp1/a", 3_000);
		first.note(2, "sp1/a", "started", 4_000, "b1");
		first.register({ key: "sp1/a", terminal: "t1" });
		first.place("sp1/a", "t1", "/wt/a");
		first.setWatch("sp1", 30);
		first.news("sp1", [REPO]);
		first.done([2], "sp1/a", "finished", {}, 6_000);
		const before = {
			state: snapshot(first),
			session: first.sessionRow("sp1/a"),
			watch: first.watch("sp1"),
			news: first.news("sp1", [REPO]),
		};
		expect(before.news.entries).toHaveLength(1);
		first.dispose();

		const second = openOwn(file);
		expect({
			state: snapshot(second),
			session: second.sessionRow("sp1/a"),
			watch: second.watch("sp1"),
			news: second.news("sp1", [REPO]),
		}).toEqual(before);
		second.dispose();
	});

	test("goes on working for another connection after one is disposed", () => {
		const file = scratch();
		const first = openTickets(file);
		const second = openTickets(file);
		add(first);
		first.dispose();
		expect(second.get(1).title).toBe("a title");
		add(second);
		expect(second.list([REPO]).map((ticket) => ticket.id)).toEqual([1, 2]);
		second.dispose();
		const third = openTickets(file);
		expect(third.list([REPO]).map((ticket) => ticket.id)).toEqual([1, 2]);
		third.dispose();
	});

	test("leaves no write-ahead or shared-memory file behind when the only connection is disposed", () => {
		const file = scratch();
		const sideFiles = [`${file}-wal`, `${file}-shm`];
		const store = openTickets(file);
		add(store);
		// Both exist while the connection is open, so their absence afterwards is not vacuous.
		expect(sideFiles.map((side) => fs.existsSync(side))).toEqual([true, true]);
		store.dispose();
		expect(sideFiles.map((side) => fs.existsSync(side))).toEqual([false, false]);
	});

	test("lets exactly one of two processes claim the same ready ticket and refuses the other", async () => {
		const body = `
const store = openTickets(file);
start();
store.claim(1, args[0], Date.now());
console.log("won");
store.dispose();`;
		const holders = ["sp1/a", "sp1/b"];
		for (let round = 0; round < 5; round++) {
			const file = scratch();
			const seed = openTickets(file);
			add(seed);
			seed.ready(REPO, [1], CONTROLLER, NOW);
			seed.dispose();

			const outs = await race(
				file,
				body,
				holders.map((holder) => [holder]),
			);
			const winners = holders.filter((_, place) => outs[place] === "won");
			expect(winners).toHaveLength(1);
			expect(outs.filter((out) => out !== "won")).toEqual([`ticket #1 is held by ${winners[0]}`]);
			const check = openTickets(file);
			expect(check.get(1)).toMatchObject({ state: "claimed", holder: winners[0] });
			check.dispose();
		}
	}, 60_000);

	test("lets twelve processes open the same missing file at once and file a ticket each", async () => {
		const body = `
start();
const store = openTickets(file);
store.file({ repo: "/r", repoLabel: "r", title: "from " + args[0], body: "a body", by: "sp1/" + args[0] }, Date.now());
store.dispose();
console.log("ok");`;
		const runs = Array.from({ length: 12 }, (_, place) => [String(place)]);
		const ids = Array.from({ length: 12 }, (_, place) => place + 1);
		for (let round = 0; round < 15; round++) {
			const file = scratch();
			expect(await race(file, body, runs)).toEqual(runs.map(() => "ok"));
			expect(fs.statSync(file).mode & 0o777).toBe(0o600);
			const check = openTickets(file);
			expect(check.list([REPO]).map((ticket) => ticket.id)).toEqual(ids);
			expect(ids.flatMap((id) => check.get(id).log.map((entry) => entry.kind))).toEqual(ids.map(() => "filed"));
			check.dispose();
		}
	}, 60_000);

	test("puts the file in write-ahead mode", () => {
		const file = scratch();
		const store = openTickets(file);
		const db = new Database(file);
		expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
		db.close();
		store.dispose();
	});

	test("puts a file that is not in write-ahead mode into it when it opens it", () => {
		const file = scratch();
		openTickets(file).dispose();
		const plain = new Database(file);
		plain.exec("PRAGMA journal_mode = DELETE");
		expect(plain.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "delete" });
		plain.close();
		open(file);
		const db = new Database(file);
		expect(db.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
		db.close();
	});

	test("keeps the first note of a claim used up across a dispose and a reopen", () => {
		const file = scratch();
		const first = openTickets(file);
		add(first);
		first.ready(REPO, [1], CONTROLLER, NOW);
		first.claim(1, "sp1/a", NOW);
		first.note(1, "sp1/a", "started", NOW, "b1");
		first.dispose();
		const second = open(file);
		second.note(1, "sp1/a", "went on", NOW, "b2");
		expect(second.get(1).branch).toBe("b1");
	});

	test("keeps the first note of a claim due across a dispose and a reopen", () => {
		const file = scratch();
		const first = openTickets(file);
		add(first);
		first.ready(REPO, [1], CONTROLLER, NOW);
		first.claim(1, "sp1/a", NOW);
		first.dispose();
		const second = open(file);
		second.note(1, "sp1/a", "started", NOW, "b1");
		expect(second.get(1).branch).toBe("b1");
	});

	test("lets a third connection open and write while the second is open and the first is disposed", () => {
		const file = scratch();
		const first = openTickets(file);
		const second = openTickets(file);
		add(first);
		first.dispose();
		const third = openTickets(file);
		expect(third.list([REPO]).map((ticket) => ticket.id)).toEqual([1]);
		add(third);
		expect(second.list([REPO]).map((ticket) => ticket.id)).toEqual([1, 2]);
		second.dispose();
		third.dispose();
		expect(open(file).list([REPO]).map((ticket) => ticket.id)).toEqual([1, 2]);
	});

	test("creates the write-ahead and shared-memory files readable by their owner only", () => {
		const file = scratch();
		add(open(file));
		expect([file, `${file}-wal`, `${file}-shm`].map((name) => fs.statSync(name).mode & 0o777)).toEqual([0o600, 0o600, 0o600]);
	});

	test("keeps the watch of a space that never asked for news across a dispose and a reopen", () => {
		const file = scratch();
		const first = openTickets(file);
		first.setWatch("sp1", 30);
		first.dispose();
		const second = open(file);
		expect(second.watch("sp1")).toBe(30);
		expect(newsOf(second, "sp1", [])).toEqual({ entries: [], messages: [], cursor: { log: 0, messages: 0 } });
	});
});
