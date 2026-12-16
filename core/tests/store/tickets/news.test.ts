import { Database } from "bun:sqlite";
import { describe, expect, test, afterEach } from "bun:test";
import { controllerName, WORKSPACE_GONE } from "../../../store/tickets/names.ts";
import type { Tickets } from "../../../store/tickets/types.ts";
import { add, addMany, addReady, BAD_BODIES, cleanup, CONTROLLER, ERROR, fresh, lastLog, newsOf, NOW, open, OTHER, refused, REPO, scratch, ticketIn } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

describe("news", () => {
	const ZERO = { log: 0, messages: 0 };

	test("returns the entries that are news for the space in the order they were written, with the newest log id and message id as cursor", () => {
		const store = fresh();
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [], messages: [], cursor: ZERO });
		add(store, { by: "controller:sp1" }, 100);
		add(store, { by: "sp2/a" }, 200);
		add(store, { ...OTHER, by: "sp2/a" }, 300);
		add(store, { by: "controller:sp2" }, 400);
		add(store, { by: "controller:sp1" }, 500);
		const filed = store.get(2).log[0];

		store.ready(REPO, [1, 2, 4, 5], CONTROLLER, 900);
		store.ready(OTHER.repo, [3], CONTROLLER, 900);
		store.claim(1, "sp1/a", 1_000);
		store.note(1, "sp1/a", "started", 1_100);
		store.note(1, "controller:sp1", "a hint", 1_400);
		store.claim(2, "sp10/a", 1_500);
		store.done([2], "sp10/a", "finished", {}, 1_600);
		store.claim(3, "sp1/a", 1_800);
		store.done([3], "sp1/a", "finished", {}, 1_900);
		const doneElsewhere = lastLog(store, 3);
		store.claim(4, "sp1/a", 2_000);
		store.release(4, "sp1/a", "sp1/a", "the flight was closed", 2_100);
		const released = lastLog(store, 4);
		store.claim(5, "sp1/a", 2_200);
		store.release(5, "sp1/a", "controller:sp1", "the flight was closed", 2_300);
		const cursor = store.news("probe", []).cursor;

		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [filed, doneElsewhere, released], messages: [], cursor });
	});

	test("answers each entry and message with its row id, the number the cursors count in", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		add(store, { by: "sp2/a" });
		store.message("sp1/a@t1", "first", NOW);
		add(store, { by: "sp2/a" });
		store.message("sp1/a@t1", "second", NOW);
		const heard = store.news("sp1", [REPO]);
		expect(heard.entries.map(({ id, ticket }) => [id, ticket])).toEqual([[1, 1], [2, 2]]);
		expect(heard.messages.map(({ id, text }) => [id, text])).toEqual([[1, "first"], [2, "second"]]);
	});

	test("takes filed entries only from the repositories given and the other entries from every repository", () => {
		const store = fresh();
		store.news("sp1", []);
		add(store, { by: "sp2/a" }, 100);
		add(store, { ...OTHER, by: "sp2/a" }, 200);
		add(store);
		const [filed, filedElsewhere] = [store.get(1).log[0], store.get(2).log[0]];
		store.ready(REPO, [1, 3], CONTROLLER, 900);
		store.ready(OTHER.repo, [2], CONTROLLER, 900);
		store.claim(1, "sp1/a", 1_000);
		store.claim(2, "sp1/a", 1_100);
		store.claim(3, "sp1/a", 1_150);
		store.done([2], "sp1/a", "finished", {}, 1_300);
		const done = lastLog(store, 2);
		store.release(3, "sp1/a", "sp1/a", "the flight was closed", 1_400);
		const released = lastLog(store, 3);
		expect(newsOf(store, "sp1", []).entries).toEqual([done, released]);
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([filed, done, released]);
		expect(newsOf(store, "sp1", [OTHER.repo]).entries).toEqual([filedElsewhere, done, released]);
		expect(newsOf(store, "sp1", [REPO, OTHER.repo]).entries).toEqual([filed, filedElsewhere, done, released]);
	});

	test("does not replay history on the first ask, and each space has its own first ask", () => {
		const store = fresh();
		add(store, { by: "sp2/a" });
		store.ready(REPO, [1], CONTROLLER, NOW);
		store.claim(1, "sp1/a", NOW);
		store.done([1], "sp1/a", "finished", {}, NOW);
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [], messages: [], cursor: { log: 4, messages: 0 } });
		add(store, { by: "sp2/a" });
		const filed = store.get(2).log[0];
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [filed], messages: [], cursor: { log: 5, messages: 0 } });
		expect(newsOf(store, "sp2", [REPO])).toEqual({ entries: [], messages: [], cursor: { log: 5, messages: 0 } });
	});

	test("treats a ticket filed by a session of the asking space itself as news", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		add(store, { by: "sp1/a" });
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([store.get(1).log[0]]);
	});

	test("compares the start of an author as plain text, so a space with similar letters is another space", () => {
		const store = fresh();
		store.news("s_1", [REPO]);
		addReady(store, 3);
		["sx1/a", "S_1/a", "s_1/a"].forEach((author, place) => {
			store.claim(place + 1, author, NOW);
			store.done([place + 1], author, "finished", {}, NOW);
		});
		expect(newsOf(store, "s_1", [REPO]).entries).toEqual([lastLog(store, 3)]);
	});

	test("compares the start of a filing author with the controller prefix as plain text", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		for (const by of ["controllerx", "CONTROLLER:sp1", "controller:sp1"]) add(store, { by });
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([1, 2].map((id) => store.get(id).log[0]));
	});

	test("counts the prefix of an author only at the start of the name", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		ticketIn(store, "ready");
		store.claim(1, "xsp1/a", NOW);
		store.done([1], "xsp1/a", "finished", {}, NOW);
		add(store, { by: "xcontroller:sp1" });
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([store.get(2).log[0]]);
	});

	test("returns the same entries until markRead moves the cursor", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.news("sp1", [REPO]);
		store.done([1], "sp1/a", "finished", {}, NOW);
		const done = lastLog(store, 1);
		const cursor = { log: 4, messages: 0 };
		for (let ask = 0; ask < 3; ask++) {
			expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [done], messages: [], cursor });
		}
		store.markRead("sp1", cursor, new Map());
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [], messages: [], cursor });
	});

	test("moves the cursor to the ids given and never back", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/a", NOW);
		store.claim(2, "sp1/a", NOW);
		store.news("sp1", [REPO]);
		store.done([1], "sp1/a", "first", {}, NOW);
		store.done([2], "sp1/a", "second", {}, NOW);
		const second = lastLog(store, 2);
		store.markRead("sp1", { log: 7, messages: 0 }, new Map());
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [second], messages: [], cursor: { log: 8, messages: 0 } });
		store.markRead("sp1", { log: 8, messages: 0 }, new Map());
		store.markRead("sp1", { log: 7, messages: 0 }, new Map());
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [], messages: [], cursor: { log: 8, messages: 0 } });
	});

	test("keeps the larger of each of the two cursors on its own", () => {
		const store = fresh();
		for (let place = 0; place < 3; place++) add(store, { by: "sp2/a" }, 300);
		for (const text of ["m1", "m2", "m3", "m4"]) store.message("sp1/a@t1", text, 200);
		store.markRead("sp1", { log: 2, messages: 0 }, new Map());
		store.markRead("sp1", { log: 0, messages: 2 }, new Map());
		const heard = store.news("sp1", [REPO]);
		expect(heard.entries.map((entry) => entry.ticket)).toEqual([3]);
		expect(heard.messages.map((message) => message.text)).toEqual(["m3", "m4"]);
	});

	test("sets the cursors of a space that has none to the ids given", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/a", NOW);
		store.claim(2, "sp1/a", NOW);
		store.done([1], "sp1/a", "first", {}, NOW);
		store.done([2], "sp1/a", "second", {}, NOW);
		const second = lastLog(store, 2);
		store.markRead("sp1", { log: 7, messages: 0 }, new Map());
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [second], messages: [], cursor: { log: 8, messages: 0 } });
	});

	test("leaves a cursor where it is when markRead is given 0", () => {
		const store = fresh();
		addMany(store, 5, { by: "sp2/a" });
		store.markRead("sp1", { log: 3, messages: 0 }, new Map());
		store.markRead("sp1", ZERO, new Map());
		expect(store.news("sp1", [REPO]).entries.map((entry) => entry.ticket)).toEqual([4, 5]);
	});

	test("gives a space that only had its watch set the cursor given to markRead", () => {
		const store = fresh();
		addMany(store, 5, { by: "sp2/a" });
		store.setWatch("sp1", 30);
		store.markRead("sp1", { log: 3, messages: 0 }, new Map());
		expect(store.news("sp1", [REPO]).entries.map((entry) => entry.ticket)).toEqual([4, 5]);
		expect(store.watch("sp1")).toBe(30);
	});

	test("takes released entries only from sessions of the asking space", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		store.news("sp2", [REPO]);
		addReady(store, 2);
		store.claim(1, "sp2/a", 1_000);
		store.claim(2, "sp2/a", 1_200);
		store.release(2, "sp2/a", "sp2/a", "the flight was closed", 1_300);
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([]);
		expect(newsOf(store, "sp2", [REPO]).entries).toEqual([lastLog(store, 2)]);
	});

	test("takes a let go entry from sessions of the asking space only, and no given or claimed entry", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		store.news("sp2", [REPO]);
		addReady(store, 3);
		store.give(3, "sp1/a", false, "start now", 900, null);
		store.claim(1, "sp2/a", 1_000);
		store.claim(2, "sp1/a", 1_100);
		store.letGo(1, "sp2/a", "pausing", "b1", 1_200);
		store.letGo(2, "sp1/a", "not mine", undefined, 1_300);
		expect(lastLog(store, 2)).toEqual({ type: "log", ticket: 2, kind: "let go", author: "sp1/a", text: "not mine", at: 1_300 });
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([lastLog(store, 2)]);
		expect(newsOf(store, "sp2", [REPO]).entries).toEqual([lastLog(store, 1)]);
	});

	test("returns the entries in the order they were written and the newest written as cursor, whatever order and times the callers gave", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		add(store, { by: "sp2/a" }, 3_000);
		add(store, { by: "sp2/a" }, 2_000);
		add(store, { by: "sp2/a" }, 1_000);
		const filed = [1, 2, 3].map((id) => store.get(id).log[0]);
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: filed, messages: [], cursor: { log: 3, messages: 0 } });
	});

	test("takes the filed entry of a session of its own space from a repository it did not name", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		add(store, { ...OTHER, by: "sp1/a@t1" });
		add(store, { ...OTHER, by: "controller:sp1" });
		add(store, { ...OTHER, by: "sp2/a@t1" });
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [store.get(1).log[0]], messages: [], cursor: { log: 3, messages: 0 } });
	});

	test("takes a repository as a plain string, case and trailing slash included", () => {
		const store = fresh();
		store.news("sp1", ["/r"]);
		add(store, { repo: "/r2", repoLabel: "r2", by: "sp2/a" });
		add(store, { repo: "/R", repoLabel: "R", by: "sp2/a" });
		add(store, { repo: "/r/", repoLabel: "r", by: "sp2/a" });
		add(store, { by: "sp2/a" });
		expect(newsOf(store, "sp1", ["/r"]).entries).toEqual([store.get(4).log[0]]);
	});

	test("compares the start of an author as plain text whatever characters the space has", () => {
		const store = fresh();
		const spaces: [string, string][] = [
			["s?1", "sx1"],
			["s.1", "sx1"],
			["s*", "sxyz"],
			["s[ab]", "sa"],
			["s(1)", "s1"],
			["s%", "sxyz"],
		];
		for (const [space, lookalike] of spaces) {
			store.news(space, [REPO]);
			const [first, second] = addReady(store, 2);
			store.claim(first.id, `${lookalike}/a`, NOW);
			store.done([first.id], `${lookalike}/a`, "finished", {}, NOW);
			store.claim(second.id, `${space}/a`, NOW);
			store.done([second.id], `${space}/a`, "finished", {}, NOW);
			expect(newsOf(store, space, []).entries).toEqual([lastLog(store, second.id)]);

			store.message(`${lookalike}/a`, "not for this space", NOW);
			store.message(`${space}/a`, "for this space", NOW);
			expect(store.news(space, []).messages.map((message) => message.text)).toContain("for this space");
			expect(store.news(space, []).messages.map((message) => message.text)).not.toContain("not for this space");
		}
	});

	test("keeps the entries of tickets that moved on since, and drops those of a closed ticket", () => {
		const store = fresh();
		addReady(store, 3);
		store.news("sp1", []);
		store.claim(1, "sp1/a", 1_000);
		store.done([1], "sp1/a", "finished", {}, 1_100);
		store.claim(1, "sp1/b", 1_200, () => true);
		store.claim(2, "sp1/a", 1_300);
		store.release(2, "sp1/a", "sp1/a", "the flight was closed", 1_400);
		store.claim(2, "sp1/b", 1_500);
		store.claim(3, "sp1/a", 1_600);
		store.done([3], "sp1/a", "finished", {}, 1_700);
		store.closeTicket(3, CONTROLLER, "dropped", 1_800);
		const wanted = [1, 2, 3].flatMap((id) => store.get(id).log.filter((entry) => entry.kind === "done" || entry.kind === "released"));
		expect(wanted).toHaveLength(3);
		expect(newsOf(store, "sp1", []).entries).toEqual(wanted.slice(0, 2));
	});

	test("sets the cursors of a space to 0 when markRead is given 0, so the entries since the start are news", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.done([1], "sp1/a", "finished", {}, NOW);
		store.markRead("sp1", ZERO, new Map());
		expect(newsOf(store, "sp1", [])).toEqual({ entries: [lastLog(store, 1)], messages: [], cursor: { log: 4, messages: 0 } });
	});

	test("keeps a cursor that markRead put beyond the newest entry", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.news("sp1", []);
		store.markRead("sp1", { log: 100, messages: 100 }, new Map());
		store.done([1], "sp1/a", "finished", {}, NOW);
		store.message("sp1/a", "after the cursor", NOW);
		expect(newsOf(store, "sp1", [])).toEqual({ entries: [], messages: [], cursor: { log: 4, messages: 1 } });
	});

	test("takes nothing of a closed ticket, its filing included", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		add(store, { by: "sp2/a" }, 100);
		add(store, { by: "sp2/a" }, 200);
		store.ready(REPO, [1, 2], CONTROLLER, 900);
		store.claim(1, "sp1/a", 1_000);
		store.claim(2, "sp1/a", 1_200);
		store.done([2], "sp1/a", "finished", {}, 1_300);
		expect(store.news("sp1", [REPO]).entries).toHaveLength(3);
		store.closeTicket(1, CONTROLLER, "dropped", 1_400);
		store.closeTicket(2, CONTROLLER, "merged", 1_400);
		expect(store.news("sp1", [REPO]).entries).toEqual([]);
	});

	test("keeps a done report that a later sent back or claim followed", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		addReady(store, 3);
		for (const id of [1, 2, 3]) {
			store.claim(id, "sp1/a", 1_000);
			store.done([id], "sp1/a", "finished", {}, 1_100);
		}
		store.give(1, "sp1/a", true, "more work", 1_200, null);
		store.claim(2, "sp1/b", 1_300, () => true);
		const dones = [1, 2, 3].map((id) => store.get(id).log.find((entry) => entry.kind === "done")!);
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual(dones);
	});

	test("shows a done once when its own pilot claims the ticket again before the pull, and not again once read", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		addReady(store, 1);
		store.claim(1, "sp1/a@t1", 1_000);
		store.done([1], "sp1/a@t1", "finished", {}, 1_100);
		store.claim(1, "sp1/a@t1", 1_200);
		expect(store.get(1).state).toBe("claimed");
		const { entries, cursor } = store.news("sp1", [REPO]);
		expect(entries.map((entry) => entry.kind)).toEqual(["done"]);
		store.markRead("sp1", cursor, new Map());
		expect(store.news("sp1", [REPO]).entries).toEqual([]);
	});

	test("keeps a released and a let go entry that a later given followed", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		addReady(store, 4);
		for (const id of [1, 2, 3, 4]) store.claim(id, "sp1/a", 1_000);
		store.release(1, "sp1/a", "sp1/a", "the flight was closed", 1_100);
		store.letGo(2, "sp1/a", "pausing", undefined, 1_100);
		store.release(3, "sp1/a", "sp1/a", "the flight was closed", 1_100);
		store.letGo(4, "sp1/a", "pausing", undefined, 1_100);
		store.give(1, "sp1/b", false, "take it", 1_200, null);
		store.give(2, "sp1/b", false, "", 1_200, null);
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([1, 2, 3, 4].map((id) => store.get(id).log.find((entry) => entry.kind === "released" || entry.kind === "let go")!));
	});

	test("keeps a filed entry after the ticket was put in the queue and claimed", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		add(store, { by: "sp2/a" }, 100);
		store.ready(REPO, [1], CONTROLLER, 900);
		store.claim(1, "sp1/a", 1_000);
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([store.get(1).log[0]]);
	});

	test("answers the file's newest log id and message id as cursor, leaving out a log entry gone stale and a message of another workspace", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		addReady(store, 4);
		store.claim(4, "sp1/a", 1_000);
		store.done([4], "sp1/a", "finished", {}, 1_100);
		store.claim(1, "sp1/a", 1_200);
		const first = store.message("sp1/a", "first", 1_300);
		const second = store.message("sp1/b", "second", 1_400);
		store.message("sp2/a", "elsewhere, written last", 1_450);
		// The file's newest message is the other workspace's, id 3: `cursor` moves past it, though `messages` holds only the workspace's own.
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [lastLog(store, 4)], messages: [first, second], cursor: { log: 11, messages: 3 } });
		store.claim(2, "sp1/a", 1_500);
		store.done([2], "sp1/a", "finished", {}, 1_600);
		store.closeTicket(2, CONTROLLER, "merged", 2_000);
		expect(newsOf(store, "sp1", [REPO])).toEqual({ entries: [lastLog(store, 4)], messages: [first, second], cursor: { log: 14, messages: 3 } });
	});

	describe("messages", () => {
		test("returns a message as written, once for each ask until seen or markRead goes past it, in the order written whatever times were given", () => {
			const store = fresh();
			store.news("sp1", []);
			const later = store.message("sp1/a@t1", "written first", 3_000);
			const earlier = store.message("sp1/b@t2", "written second", 2_000);
			expect(later).toEqual({ author: "sp1/a@t1", text: "written first", at: 3_000 });
			for (let ask = 0; ask < 3; ask++) expect(newsOf(store, "sp1", []).messages).toEqual([later, earlier]);
			const { cursor } = store.news("sp1", []);
			store.markRead("sp1", cursor, new Map());
			expect(newsOf(store, "sp1", []).messages).toEqual([]);

			const third = store.message("sp1/a@t1", "third", 4_000);
			expect(newsOf(store, "sp1", []).messages).toEqual([third]);
			store.markRead("sp1", store.news("sp1", []).cursor, new Map());
			expect(newsOf(store, "sp1", []).messages).toEqual([]);
		});

		test("leaves unread a message written after the read's cursor was taken, when the read is marked", () => {
			const store = fresh();
			store.news("sp1", []);
			const first = store.message("sp1/a", "first", 1_000);
			const read = newsOf(store, "sp1", []);
			expect(read.messages).toEqual([first]);
			const between = store.message("sp1/a", "between the read and its mark", 1_100);
			store.markRead("sp1", read.cursor, new Map());
			expect(newsOf(store, "sp1", []).messages).toEqual([between]);
			const again = store.news("sp1", []);
			store.markRead("sp1", again.cursor, new Map());
			expect(newsOf(store, "sp1", []).messages).toEqual([]);
		});

		test("hears only the messages of the workspace's own flights, by the start of the author's name taken as plain text", () => {
			const store = fresh();
			store.news("sp1", []);
			store.news("sp2", []);
			const mine = store.message("sp1/a@t1", "mine", 1_000);
			const theirs = store.message("sp2/a@t1", "theirs", 1_000);
			for (const author of ["sp10/a@t1", "xsp1/a@t1", "SP1/a@t1", "controller:sp1", "sp1"]) store.message(author, "not sp1's flight", 1_000);
			expect(newsOf(store, "sp1", []).messages).toEqual([mine]);
			expect(newsOf(store, "sp2", []).messages).toEqual([theirs]);
			expect(newsOf(store, "sp3", []).messages).toEqual([]);
		});

		test("is never stale: a closed ticket, a later log entry or a later note drops no message", () => {
			const store = fresh();
			store.news("sp1", [REPO]);
			const id = ticketIn(store, "claimed");
			const kept = store.message("sp1/a", "before the ticket moved", 1_000);
			store.done([id], "sp1/a", "finished", {}, 1_100);
			store.give(id, "sp1/a", true, "more work", 1_200, null);
			store.letGo(id, "sp1/a", "pausing", undefined, 1_300);
			store.claim(id, "sp1/b", 1_400);
			store.note(id, "sp1/b", "going on", 1_500);
			store.closeTicket(id, CONTROLLER, "dropped", 1_600);
			const after = store.message("sp1/a", "after it closed", 1_700);
			expect(newsOf(store, "sp1", [REPO]).messages).toEqual([kept, after]);
		});

		test("answers a message written before the workspace's first ask at that first ask, and keeps it unread until markRead", () => {
			const store = fresh();
			const early = store.message("sp1/a@t1", "asked before the controller read anything", 100);
			add(store, { by: "sp2/a" });
			const first = newsOf(store, "sp1", [REPO]);
			expect(first).toEqual({ entries: [], messages: [early], cursor: { log: 1, messages: 1 } });
			expect(newsOf(store, "sp1", [REPO]).messages).toEqual([early]);
			expect(newsOf(store, "sp2", [REPO]).messages).toEqual([]);
			store.markRead("sp1", first.cursor, new Map());
			expect(newsOf(store, "sp1", [REPO]).messages).toEqual([]);
		});

		test("writes no ticket, note or log entry", () => {
			const store = fresh();
			const id = ticketIn(store, "claimed");
			const before = store.get(id);
			store.message("sp1/a", "a question", 2_000);
			expect(store.get(id)).toEqual(before);
			expect(store.list([REPO]).map(({ id: listed, updated }) => [listed, updated])).toEqual([[id, before.updated]]);
		});

		test("stores the text trimmed, and refuses one that is blank or over 2000 characters after trimming, counted in code points, writing nothing", () => {
			const store = fresh();
			store.news("sp1", []);
			expect(store.message("sp1/a@t1", "\n  a question \t", 1_000)).toEqual({ author: "sp1/a@t1", text: "a question", at: 1_000 });
			expect(store.message("sp1/a@t1", "\u00a0\u00a0padded\u2003", 1_100).text).toBe("padded");
			expect(store.message("sp1/a@t1", `  ${"x".repeat(2000)}\n`, 1_200).text).toBe("x".repeat(2000));
			expect(store.message("sp1/a@t1", "\u{1F600}".repeat(2000), 1_300).text).toBe("\u{1F600}".repeat(2000));
			for (const text of [...BAD_BODIES, "x".repeat(2001), `  ${"x".repeat(2001)}\n`, "\u{1F600}".repeat(2001)]) refused(store, ERROR.messageBody, () => store.message("sp1/a@t1", text, 2_000));
			expect(store.news("sp1", []).messages.map(({ text }) => text)).toEqual(["a question", "padded", "x".repeat(2000), "\u{1F600}".repeat(2000)]);
		});
	});
});

describe("a workspace that left flights behind", () => {
	const GONE = `${WORKSPACE_GONE}: flight a was closed`;
	const OLD = "sp1/a@TA";

	type ControllerRow = { space: string; watch: number | null; logCursor: number | null; messageCursor: number | null };

	function controllerRows(file: string): ControllerRow[] {
		const db = new Database(file, { readonly: true });
		try {
			return db.query<ControllerRow, []>("SELECT space, watch, logCursor, messageCursor FROM controllers ORDER BY space").all();
		} finally {
			db.close();
		}
	}

	function seedController(file: string, sql: string): void {
		const db = new Database(file);
		db.exec(sql);
		db.close();
	}

	// A store whose newest log id is 7, with the row of controllers the sql inserts.
	function storeWith(sql?: string): { file: string; store: Tickets } {
		const file = scratch();
		const store = open(file);
		addMany(store, 7, { by: "sp2/a" });
		if (sql !== undefined) seedController(file, sql);
		return { file, store };
	}

	// A ticket claimed by the old session of flight a, so that the new controller of "sp9" can put it back.
	function claimedByOld(store: Tickets): number {
		const { id } = add(store);
		store.ready(REPO, [id], CONTROLLER, NOW);
		store.claim(id, OLD, NOW);
		return id;
	}

	// Every ticket with its notes and log; unlike `snapshot` it asks no news, so it adds no controllers row.
	const ticketsOf = (store: Tickets) => store.list([REPO, OTHER.repo]).map(({ id }) => store.get(id));

	describe("startNews", () => {
		test("a workspace with no controllers row gets a row at the newest log id with message cursor 0, and nothing else is written", () => {
			const { file, store } = storeWith();
			const before = ticketsOf(store);
			store.startNews("spX");
			expect(controllerRows(file)).toEqual([{ space: "spX", watch: null, logCursor: 7, messageCursor: 0 }]);
			expect(ticketsOf(store)).toEqual(before);
		});

		test("a row with logCursor 3 stays at 3", () => {
			const { file, store } = storeWith("INSERT INTO controllers (space, logCursor) VALUES ('spX', 3)");
			const before = controllerRows(file);
			const tickets = ticketsOf(store);
			store.startNews("spX");
			expect(controllerRows(file)).toEqual(before);
			expect(controllerRows(file)).toMatchObject([{ space: "spX", logCursor: 3 }]);
			expect(ticketsOf(store)).toEqual(tickets);
		});

		test("a row whose logCursor is null with watch 45 becomes logCursor 7 and keeps watch 45", () => {
			const { file, store } = storeWith("INSERT INTO controllers (space, watch) VALUES ('spX', 45)");
			const tickets = ticketsOf(store);
			store.startNews("spX");
			expect(controllerRows(file)).toEqual([{ space: "spX", watch: 45, logCursor: 7, messageCursor: 0 }]);
			expect(store.watch("spX")).toBe(45);
			expect(ticketsOf(store)).toEqual(tickets);
		});
	});

	describe("the news cursor a workspace starts with", () => {
		test("gives a workspace with no cursor what its first read gives, so its first read hears nothing from before and what comes after", () => {
			const { store } = storeWith();
			store.startNews("sp9");
			const id = claimedByOld(store);
			store.releaseAll(OLD, controllerName("sp9"), GONE, 2_000);
			expect(store.news("sp9", [REPO]).entries.map((entry) => [entry.ticket, entry.kind])).toEqual([[id, "released"]]);
		});

		test("changes nothing when a cursor exists, however often it runs", () => {
			const { file, store } = storeWith("INSERT INTO controllers (space, watch, logCursor, messageCursor) VALUES ('spX', 45, 3, 2)");
			store.startNews("spX");
			store.startNews("spX");
			expect(controllerRows(file)).toEqual([{ space: "spX", watch: 45, logCursor: 3, messageCursor: 2 }]);
		});

		test("leaves another workspace's row alone", () => {
			const { file, store } = storeWith("INSERT INTO controllers (space, watch) VALUES ('spY', 60)");
			store.startNews("spX");
			expect(controllerRows(file)).toEqual([
				{ space: "spX", watch: null, logCursor: 7, messageCursor: 0 },
				{ space: "spY", watch: 60, logCursor: null, messageCursor: null },
			]);
		});

		test("a second run after the workspace read the news does not move the cursor back", () => {
			const { file, store } = storeWith();
			store.startNews("sp9");
			store.markRead("sp9", { log: 9, messages: 0 }, new Map());
			store.startNews("sp9");
			expect(controllerRows(file)).toEqual([{ space: "sp9", watch: null, logCursor: 9, messageCursor: 0 }]);
		});
	});

	describe("news after a release by the successor", () => {
		test("returns the released entry of an open ticket by the controller of the asking workspace whose text starts with WORKSPACE_GONE", () => {
			const { store } = storeWith();
			store.startNews("sp9");
			const id = claimedByOld(store);
			store.releaseAll(OLD, controllerName("sp9"), GONE, 2_000);
			expect(newsOf(store, "sp9", [REPO]).entries).toEqual([{ type: "log", ticket: id, kind: "released", author: "controller:sp9", text: GONE, at: 2_000 }]);
		});

		test("returns it when the workspace has a moved row with logCursor 3, the entry's id being above 3", () => {
			const { store } = storeWith("INSERT INTO controllers (space, logCursor) VALUES ('sp9', 3)");
			store.startNews("sp9");
			const id = claimedByOld(store);
			store.releaseAll(OLD, controllerName("sp9"), GONE, 2_000);
			const heard = store.news("sp9", [REPO]).entries.filter((entry) => entry.kind === "released");
			expect(heard.map((entry) => [entry.ticket, entry.author, entry.text])).toEqual([[id, "controller:sp9", GONE]]);
			expect(heard[0].id).toBeGreaterThan(3);
		});

		test("does not return a released entry by the controller of the asking workspace with another text", () => {
			const { store } = storeWith();
			store.startNews("sp9");
			const id = claimedByOld(store);
			store.releaseAll(OLD, controllerName("sp9"), "the flight was closed", 2_000);
			expect(lastLog(store, id)).toMatchObject({ kind: "released", author: "controller:sp9", text: "the flight was closed" });
			expect(store.news("sp9", [REPO]).entries).toEqual([]);
		});

		test("does not return a text that has WORKSPACE_GONE elsewhere than at its start", () => {
			const { store } = storeWith();
			store.startNews("sp9");
			claimedByOld(store);
			store.releaseAll(OLD, controllerName("sp9"), `flight a: ${WORKSPACE_GONE}`, 2_000);
			expect(store.news("sp9", [REPO]).entries).toEqual([]);
		});

		test("does not return an entry of a kind other than released by the controller of the asking workspace, whose text starts with WORKSPACE_GONE", () => {
			const { store } = storeWith();
			store.startNews("sp9");
			const id = claimedByOld(store);
			for (const back of [false, true]) expect(store.give(id, controllerName("sp9"), back, GONE, 2_000, null).recorded).toBe(true);
			expect(store.get(id).log.slice(-2)).toMatchObject([
				{ kind: "given", author: "controller:sp9", text: GONE },
				{ kind: "sent back", author: "controller:sp9", text: GONE },
			]);
			expect(store.news("sp9", [REPO]).entries).toEqual([]);
		});

		test("does not return a released entry by another workspace's controller, one whose name only starts like the asking one included", () => {
			const { store } = storeWith();
			store.startNews("sp9");
			store.startNews("sp8");
			claimedByOld(store);
			store.releaseAll(OLD, controllerName("sp8"), GONE, 2_000);
			claimedByOld(store);
			store.releaseAll(OLD, controllerName("sp90"), GONE, 2_200);
			expect(store.news("sp9", [REPO]).entries).toEqual([]);
			expect(store.news("sp8", [REPO]).entries.map((entry) => entry.author)).toEqual(["controller:sp8"]);
		});

		test("does not return a released entry on a closed ticket", () => {
			const { store } = storeWith();
			store.startNews("sp9");
			const id = claimedByOld(store);
			store.releaseAll(OLD, controllerName("sp9"), GONE, 2_000);
			store.closeTicket(id, CONTROLLER, "dropped", 2_100);
			expect(store.news("sp9", [REPO]).entries).toEqual([]);
		});

		test("returns today's entries as before, in the order they were written, beside it", () => {
			const { store } = storeWith();
			store.startNews("sp9");
			const [first, second] = [claimedByOld(store), claimedByOld(store)];
			store.releaseAll(OLD, controllerName("sp9"), GONE, 2_000);
			const filed = add(store, { by: "sp9/b" }, 2_100);
			store.ready(REPO, [filed.id], CONTROLLER, 2_150);
			store.claim(filed.id, "sp9/b", 2_200);
			store.done([filed.id], "sp9/b", "finished", {}, 2_300);
			const heard = store.news("sp9", [REPO]).entries;
			expect(heard.map((entry) => [entry.ticket, entry.kind, entry.author])).toEqual([
				[first, "released", "controller:sp9"],
				[second, "released", "controller:sp9"],
				[filed.id, "filed", "sp9/b"],
				[filed.id, "done", "sp9/b"],
			]);
		});

		test("a ticket put back under the old session's name is not news for the new workspace", () => {
			const { store } = storeWith();
			store.startNews("sp9");
			const id = claimedByOld(store);
			store.release(id, OLD, OLD, "the flight's session ended; branch wt/x", 2_000);
			expect(lastLog(store, id)).toMatchObject({ kind: "released", author: OLD });
			expect(store.news("sp9", [REPO]).entries).toEqual([]);
			store.releaseAll(OLD, OLD, "the flight's session ended; branch wt/x", 2_100);
			expect(store.news("sp9", [REPO]).entries).toEqual([]);
		});

		test("hears the entry again until markRead moves the cursor past it, and not after", () => {
			const { store } = storeWith();
			store.startNews("sp9");
			const id = claimedByOld(store);
			store.releaseAll(OLD, controllerName("sp9"), GONE, 2_000);
			const first = store.news("sp9", [REPO]);
			expect(store.news("sp9", [REPO]).entries).toEqual(first.entries);
			expect(first.entries.map((entry) => entry.ticket)).toEqual([id]);
			store.markRead("sp9", first.cursor, new Map());
			expect(store.news("sp9", [REPO]).entries).toEqual([]);
		});

		test("the entry is lost without startNews when the workspace had no cursor, which is why the closing run starts the news first", () => {
			const { store } = storeWith();
			claimedByOld(store);
			store.releaseAll(OLD, controllerName("sp9"), GONE, 2_000);
			expect(store.news("sp9", [REPO]).entries).toEqual([]);
		});
	});
});
