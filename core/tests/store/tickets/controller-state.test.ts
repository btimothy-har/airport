import { Database } from "bun:sqlite";
import { describe, expect, test, afterEach } from "bun:test";
import { openTickets } from "../../../store/tickets/open.ts";
import type { Tickets } from "../../../store/tickets/types.ts";
import { add, cleanup, ERROR, failOn, files, fresh, lastLog, newsOf, NOW, open, refused, REPO, scratch, ticketIn } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

describe("conditions", () => {
	const read = (store: Tickets, space: string): Record<string, string> => Object.fromEntries(store.readConditions(space));
	const NONE = { log: 0, messages: 0 };

	test("is empty for a space that read none", () => {
		expect(read(fresh(), "sp1")).toEqual({});
	});

	test("markRead records the conditions, replaces one read again, and moves the cursor forward only", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		add(store, { by: "sp2/a" });
		const filed = store.get(1).log[0];
		store.markRead("sp1", NONE, new Map([["f1@t1", "blocked"], ["f2@t2", "ended"]]));
		expect(read(store, "sp1")).toEqual({ "f1@t1": "blocked", "f2@t2": "ended" });
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([filed]);
		store.markRead("sp1", { log: 1, messages: 0 }, new Map([["f1@t1", "error"]]));
		expect(read(store, "sp1")).toEqual({ "f1@t1": "error", "f2@t2": "ended" });
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([]);
	});

	test("markRead never moves the cursor back", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		add(store, { by: "sp2/a" });
		store.markRead("sp1", { log: 1, messages: 0 }, new Map());
		store.markRead("sp1", NONE, new Map());
		add(store, { by: "sp2/a" });
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([store.get(2).log[0]]);
	});

	test("markRead leaves both the cursor and the conditions as they were when it throws", () => {
		const file = scratch();
		const store = open(file);
		store.news("sp1", [REPO]);
		add(store, { by: "sp2/a" });
		const filed = store.get(1).log[0];
		store.markRead("sp1", NONE, new Map([["f0@t0", "ended"]]));
		failOn(file, "CREATE TRIGGER fail BEFORE INSERT ON conditions WHEN NEW.flight = 'f2@t2' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
		expect(() => store.markRead("sp1", { log: 1, messages: 0 }, new Map([["f1@t1", "blocked"], ["f2@t2", "ended"]]))).toThrow();
		expect(read(store, "sp1")).toEqual({ "f0@t0": "ended" });
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([filed]);
		failOn(file, "DROP TRIGGER fail");
		store.markRead("sp1", { log: 1, messages: 0 }, new Map([["f1@t1", "blocked"], ["f2@t2", "ended"]]));
		expect(read(store, "sp1")).toEqual({ "f0@t0": "ended", "f1@t1": "blocked", "f2@t2": "ended" });
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([]);
	});

	test("forgetConditions deletes a row only while its condition is the one given, so a mark written since stays", () => {
		const store = fresh();
		store.markRead("sp1", NONE, new Map([["f1@t1", "blocked"], ["f2@t2", "ended"], ["f3@t3", "error"]]));
		store.forgetConditions("sp1", new Map([["f1@t1", "blocked"], ["f2@t2", "error"], ["f9@t9", "ended"]]));
		expect(read(store, "sp1")).toEqual({ "f2@t2": "ended", "f3@t3": "error" });
		store.markRead("sp1", NONE, new Map([["f1@t1", "blocked"]]));
		expect(read(store, "sp1")).toEqual({ "f1@t1": "blocked", "f2@t2": "ended", "f3@t3": "error" });
	});

	test("keeps each space's conditions apart", () => {
		const store = fresh();
		store.markRead("sp1", NONE, new Map([["f1@t1", "blocked"]]));
		store.markRead("sp2", NONE, new Map([["f1@t1", "blocked"]]));
		store.forgetConditions("sp2", new Map([["f1@t1", "blocked"]]));
		expect(read(store, "sp1")).toEqual({ "f1@t1": "blocked" });
		expect(read(store, "sp2")).toEqual({});
	});

	test("keeps what was read across a dispose and a reopen", () => {
		const file = scratch();
		const first = openTickets(file);
		first.markRead("sp1", NONE, new Map([["f1@t1", "blocked"], ["f2@t2", "ended"]]));
		first.forgetConditions("sp1", new Map([["f2@t2", "ended"]]));
		first.dispose();
		expect(read(open(file), "sp1")).toEqual({ "f1@t1": "blocked" });
	});
});

describe("watch", () => {
	test("is 30 seconds until it is set", () => {
		const store = fresh();
		expect(store.watch("sp1")).toBe(30);
	});

	test("is set for one space only, and 0 is allowed", () => {
		const store = fresh();
		store.setWatch("sp1", 45);
		expect(store.watch("sp1")).toBe(45);
		expect(store.watch("sp2")).toBe(30);
		store.setWatch("sp1", 0);
		expect(store.watch("sp1")).toBe(0);
	});

	test("is 30 seconds for a space that asked for news or had news marked read, until it is set", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		store.markRead("sp2", { log: 5, messages: 5 }, new Map());
		expect([store.watch("sp1"), store.watch("sp2")]).toEqual([30, 30]);
		store.setWatch("sp1", 45);
		expect(store.watch("sp1")).toBe(45);
	});

	test("moveController gives a space's whole row, cursors and watch, to another space, replacing the other's, and a space with no row moves nothing", () => {
		const store = fresh();
		const rows = (): unknown[] => new Database(files.get(store)!, { readonly: true }).query("SELECT space, watch, logCursor, messageCursor FROM controllers ORDER BY space").all();
		store.setWatch("sp1", 45);
		store.markRead("sp1", { log: 5, messages: 3 }, new Map());
		store.setWatch("sp7", 90);
		store.setWatch("sp9", 10);
		store.moveController("sp1", "sp9");
		expect(rows()).toEqual([
			{ space: "sp7", watch: 90, logCursor: null, messageCursor: null },
			{ space: "sp9", watch: 45, logCursor: 5, messageCursor: 3 },
		]);
		store.moveController("sp1", "sp9");
		expect(rows()).toHaveLength(2);
		expect(store.watch("sp1")).toBe(30);
	});

	test("keeps a watch that was set when the space asks for news or has news marked read", () => {
		const store = fresh();
		store.setWatch("sp1", 45);
		store.news("sp1", [REPO]);
		store.markRead("sp1", { log: 5, messages: 5 }, new Map());
		expect(store.watch("sp1")).toBe(45);
	});

	test("refuses seconds that are not a whole number of 0 or more and keeps the watch", () => {
		const store = fresh();
		for (const seconds of [-1, 1.5, Number.NaN]) {
			refused(store, ERROR.watch, () => store.setWatch("sp1", seconds));
			expect(store.watch("sp1")).toBe(30);
		}
		store.setWatch("sp1", 45);
		refused(store, ERROR.watch, () => store.setWatch("sp1", -1));
		expect(store.watch("sp1")).toBe(45);
	});

	test("does not set the cursor of a space that never asked for news", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.done([1], "sp1/a", "finished", {}, NOW);
		store.setWatch("sp1", 30);
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [], messages: [], cursor: { log: 4, messages: 0 } });
	});

	test("leaves the cursor of a space that asked for news where it was", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.news("sp1", [REPO]);
		store.done([1], "sp1/a", "finished", {}, NOW);
		store.setWatch("sp1", 30);
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([lastLog(store, 1)]);
	});

	test("writes no cursor when it refuses seconds", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.done([1], "sp1/a", "finished", {}, NOW);
		refused(store, ERROR.watch, () => store.setWatch("sp1", -1));
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [], messages: [], cursor: { log: 4, messages: 0 } });
	});

	test("does not set the cursor of a space whose watch is set before entries are written", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.setWatch("sp1", 30);
		store.done([1], "sp1/a", "finished", {}, NOW);
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [], messages: [], cursor: { log: 4, messages: 0 } });
	});

	test("refuses infinity", () => {
		const store = fresh();
		for (const seconds of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
			refused(store, ERROR.watch, () => store.setWatch("sp1", seconds));
			expect(store.watch("sp1")).toBe(30);
		}
	});

	test("leaves the watch of another space that has a row as it was", () => {
		const store = fresh();
		store.news("sp2", [REPO]);
		store.setWatch("sp1", 45);
		expect(store.watch("sp2")).toBe(30);
		store.setWatch("sp2", 60);
		store.setWatch("sp1", 10);
		expect(store.watch("sp2")).toBe(60);
	});

	test("takes a whole number of seconds however large", () => {
		const store = fresh();
		for (const seconds of [2 ** 40, Number.MAX_SAFE_INTEGER, 2 ** 53, 2 ** 60, 1e21]) {
			store.setWatch("sp1", seconds);
			expect(store.watch("sp1")).toBe(seconds);
		}
	});
});
