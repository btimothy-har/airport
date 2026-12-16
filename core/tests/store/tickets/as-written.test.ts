import { Database } from "bun:sqlite";
import { describe, expect, test, afterEach } from "bun:test";
import type { SessionRow, Ticket } from "../../../store/tickets/types.ts";
import { add, addMany, addReady, cleanup, CONTROLLER, ERROR, fresh, last, lastLog, LATER, newsOf, NOW, ODD_NAMES, open, queue, refused, REPO, scratch, ticketIn, unchanged, unrank, variantsOf } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

// One test per kind of value, each going over every input of that kind. Holders: claim, note, done, release, releaseAll.
// Release authors: release, releaseAll. Controller note authors: note. Filing authors: file's by. Repository keys: file, list,
// ready, news. Session keys and terminals: register, place, sessionRow. Spaces: news, seen, watch, setWatch.
describe("names, keys and spaces taken as written", () => {
	test("takes a holder as written, so a name that differs in case, by a blank or by one more character is another holder", () => {
		for (const other of variantsOf("sp1/a")) {
			const store = fresh();
			addReady(store, 3);
			store.claim(1, "sp1/a", NOW);
			expect(store.claim(2, other, NOW).holder).toBe(other);
			store.claim(3, other, NOW);
			for (const [id, holder, stranger] of [
				[1, "sp1/a", other],
				[2, other, "sp1/a"],
			] as const) {
				refused(store, `ticket #${id} is held by ${holder}`, () => store.note(id, stranger, "x", NOW));
				refused(store, `ticket #${id} is held by ${holder}`, () => store.done([id], stranger, "finished", {}, NOW));
				unchanged(store, () => store.release(id, stranger, "controller:sp1", "stop", NOW));
			}
			expect(store.note(2, other, "x", NOW).author).toBe(other);
			expect(store.done([3], other, "finished", {}, NOW)[0]).toMatchObject({ holder: other, state: "done" });
			expect(last(store, 3).author).toBe(other);
			expect(store.releaseAll(other, "controller:sp1", "stop", NOW).map((ticket) => ticket.id)).toEqual([2]);
			expect(store.get(1)).toMatchObject({ state: "claimed", holder: "sp1/a" });
			expect(store.releaseAll("sp1/a", "controller:sp1", "stop", NOW).map((ticket) => ticket.id)).toEqual([1]);
		}
	});

	test("stores the author of a release as written", () => {
		const store = fresh();
		for (const author of ["sp1/a", "controller:sp1", ...variantsOf("sp1/a"), ...variantsOf("controller:sp1")]) {
			const first = ticketIn(store, "ready");
			const second = ticketIn(store, "ready");
			store.claim(first, "sp1/a", NOW);
			store.claim(second, "sp1/a", NOW);
			store.release(first, "sp1/a", author, "stop", NOW);
			expect(lastLog(store, first).author).toBe(author);
			store.releaseAll("sp1/a", author, "stop", NOW);
			expect(lastLog(store, second).author).toBe(author);
		}
	});

	test("takes the author of a controller note as written: only a name that starts with controller: counts, and it is stored as written", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		for (const author of [" controller:sp1", "CONTROLLER:SP1"]) refused(store, `ticket #${id} is held by sp1/a`, () => store.note(id, author, "a hint", NOW));
		for (const author of ["controller:sp1 ", "controller:sp1x", "controller:sp1/"]) expect(store.note(id, author, "a hint", NOW).author).toBe(author);
	});

	test("stores the author of a filed ticket as written, and only a name that starts with controller: keeps its filed entry out of the news", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		const news = [" controller:sp1", "CONTROLLER:SP1", "sp1/a"];
		const quiet = ["controller:sp1", "controller:sp1 ", "controller:sp1x", "controller:sp1/"];
		for (const by of [...news, ...quiet]) {
			const ticket = add(store, { by });
			expect(ticket.filedBy).toBe(by);
			expect(store.get(ticket.id).log[0].author).toBe(by);
		}
		expect(store.news("sp1", [REPO]).entries.map((entry) => entry.author)).toEqual(news);
	});

	test("takes a repository key as written by file, list, ready and news, so another case, a blank, one more character or a trailing slash is another repository", () => {
		const keys = [REPO, ...variantsOf(REPO), `${REPO}/`];
		const store = fresh();
		store.news("sp1", []);
		const ids = keys.map((key) => add(store, { repo: key, repoLabel: key, by: "sp2/a" }).id);
		keys.forEach((key, place) => {
			expect(store.get(ids[place])).toMatchObject({ repo: key, repoLabel: key });
			expect(store.list([key]).map((ticket) => ticket.id)).toEqual([ids[place]]);
			expect(newsOf(store, "sp1", [key]).entries).toEqual([store.get(ids[place]).log[0]]);
		});
		for (const id of ids.slice(1)) refused(store, `ticket #${id} is in another place`, () => store.ready(REPO, [id], CONTROLLER, NOW));
		for (const [place, key] of keys.entries()) store.ready(key, [ids[place]], CONTROLLER, NOW);
		keys.forEach((key, place) => expect(queue(store, [key])).toEqual([[ids[place], 1]]));
	});

	test("stores the label given with each ticket as written", () => {
		const store = fresh();
		const labels = [" r ", "R", "r/", "rx", "two  words"];
		for (const repoLabel of labels) expect(add(store, { repoLabel }).repoLabel).toBe(repoLabel);
		expect(store.list([REPO]).map((ticket) => ticket.repoLabel)).toEqual(labels);
	});

	test("takes a session key as written, so another case, a blank or one more character is another key", () => {
		const store = fresh();
		store.register({ key: "sp1/a", terminal: "t1" });
		store.place("sp1/a", "t1", "/wt/a");
		for (const key of variantsOf("sp1/a")) {
			expect(store.sessionRow(key)).toBeUndefined();
			store.place(key, "t1", "/wt/other");
			expect(store.sessionRow(key)).toBeUndefined();
			store.register({ key, terminal: "t1" });
			expect(store.sessionRow(key)).toEqual({ key, terminal: "t1", worktree: null });
			store.place(key, "t1", "/wt/v");
			expect(store.sessionRow(key)).toEqual({ key, terminal: "t1", worktree: "/wt/v" });
			expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: "/wt/a" });
		}
	});

	test("takes a terminal as written, so another case, a blank or one more character is another terminal, and a worktree as given", () => {
		const store = fresh();
		for (const terminal of variantsOf("t1")) {
			store.register({ key: "sp1/a", terminal: "t1" });
			store.place("sp1/a", terminal, "/wt/other");
			expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t1", worktree: null });
			store.register({ key: "sp1/a", terminal });
			expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal, worktree: null });
			store.place("sp1/a", "t1", "/wt/other");
			expect(store.sessionRow("sp1/a")?.worktree).toBeNull();
			store.place("sp1/a", terminal, " /wt/a ");
			expect(store.sessionRow("sp1/a")?.worktree).toBe(" /wt/a ");
			store.place("sp1/a", terminal, " ");
			expect(store.sessionRow("sp1/a")?.worktree).toBe(" ");
		}
	});

	test("takes a space as written, so another case, a blank or one more character is another space for news, markRead and the watch", () => {
		for (const other of variantsOf("sp1")) {
			const store = fresh();
			addReady(store, 2);
			store.claim(1, "sp1/a", NOW);
			store.claim(2, `${other}/a`, NOW);
			store.news("sp1", []);
			store.news(other, []);
			store.done([1], "sp1/a", "finished", {}, NOW);
			store.done([2], `${other}/a`, "finished", {}, NOW);
			const [mine, theirs] = [lastLog(store, 1), lastLog(store, 2)];
			expect(newsOf(store, "sp1", []).entries).toEqual([mine]);
			expect(newsOf(store, other, []).entries).toEqual([theirs]);
			store.markRead("sp1", store.news(other, []).cursor, new Map());
			expect(newsOf(store, "sp1", []).entries).toEqual([]);
			expect(newsOf(store, other, []).entries).toEqual([theirs]);
			store.setWatch("sp1", 60);
			expect(store.watch(other)).toBe(30);
			store.setWatch(other, 45);
			expect([store.watch("sp1"), store.watch(other)]).toEqual([60, 45]);
		}
	});

	test("takes a session key as written, blanks included", () => {
		const store = fresh();
		store.register({ key: " sp1/a ", terminal: "t1" });
		expect(store.sessionRow(" sp1/a ")).toEqual({ key: " sp1/a ", terminal: "t1", worktree: null });
		expect(store.sessionRow("sp1/a")).toBeUndefined();
		store.register({ key: "sp1/b", terminal: "t2" });
		expect(store.sessionRow(" sp1/b ")).toBeUndefined();
		expect(store.sessionRow("sp1/b")).toEqual({ key: "sp1/b", terminal: "t2", worktree: null });
	});

	test("takes a space as written, case included", () => {
		const store = fresh();
		store.news("Sp1", []);
		store.news("sp1", []);
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.done([1], "sp1/a", "finished", {}, NOW);
		expect(newsOf(store, "Sp1", []).entries).toEqual([]);
		expect(newsOf(store, "sp1", []).entries).toEqual([lastLog(store, 1)]);
	});

	test("takes an author as written, blanks included", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		add(store, { by: " controller:sp1" });
		expect(newsOf(store, "sp1", [REPO]).entries).toEqual([store.get(1).log[0]]);
	});

	test("lists a ticket once when a repository is given twice", () => {
		const store = fresh();
		add(store);
		expect(store.list([REPO, REPO]).map((ticket) => ticket.id)).toEqual([1]);
	});

	test("takes a filed entry once when a repository is given twice", () => {
		const store = fresh();
		store.news("sp1", [REPO]);
		add(store, { by: "sp2/a" });
		expect(newsOf(store, "sp1", [REPO, REPO]).entries).toEqual([store.get(1).log[0]]);
	});

	test("takes a holder or an author with a quote, a double quote or a backslash, or the empty string, like any other name", () => {
		const store = fresh();
		for (const name of ODD_NAMES) {
			const [first, second, third] = addReady(store, 3).map((ticket) => ticket.id);
			for (const id of [first, second, third]) expect(store.claim(id, name, NOW).holder).toBe(name);
			expect(store.note(first, name, "x", NOW).author).toBe(name);
			expect(store.done([first], name, "finished", {}, NOW)[0].holder).toBe(name);
			expect(last(store, first).author).toBe(name);
			expect(store.release(second, name, name, "stop", NOW)[0]).toMatchObject({ state: "ready", holder: null });
			expect(lastLog(store, second).author).toBe(name);
			expect(store.releaseAll(name, name, "stop", NOW).map((ticket) => ticket.id)).toEqual([third]);
			expect(lastLog(store, third).author).toBe(name);
		}
	});

	test("takes a repository key and a filing author with a quote, a double quote or a backslash, or the empty string, like any other", () => {
		const store = fresh();
		store.news("sp1", []);
		for (const name of ODD_NAMES) {
			const ticket = add(store, { repo: name, repoLabel: name, by: name });
			expect(ticket).toMatchObject({ repo: name, repoLabel: name, filedBy: name });
			expect(store.list([name]).map((listed) => listed.id)).toEqual([ticket.id]);
			expect(store.ready(name, [ticket.id], CONTROLLER, NOW)[0].rank).toBe(1);
			expect(newsOf(store, "sp1", [name]).entries).toEqual([store.get(ticket.id).log[0]]);
		}
	});

	test("takes a session key, a terminal, a worktree and a space with a quote, a double quote or a backslash, or the empty string, like any other", () => {
		const store = fresh();
		for (const name of ODD_NAMES) {
			store.register({ key: name, terminal: name });
			expect(store.sessionRow(name)).toEqual({ key: name, terminal: name, worktree: null });
			store.place(name, name, `/wt/${name}`);
			expect(store.sessionRow(name)).toEqual({ key: name, terminal: name, worktree: `/wt/${name}` });
		}
		for (const space of ODD_NAMES) {
			const id = ticketIn(store, "ready");
			store.claim(id, `${space}/a`, NOW);
			store.news(space, []);
			store.done([id], `${space}/a`, "finished", {}, NOW);
			expect(newsOf(store, space, []).entries).toEqual([lastLog(store, id)]);
			store.markRead(space, store.news(space, []).cursor, new Map());
			expect(newsOf(store, space, []).entries).toEqual([]);
			store.setWatch(space, 45);
			expect(store.watch(space)).toBe(45);
		}
	});

	test("takes the characters * ? and [ in a repository key as themselves, so no key is a pattern for another", () => {
		const keys = ["/rx", "/ry", "/r*", "/r?", "/r[xy]"];
		const file = scratch();
		const store = open(file);
		keys.forEach((_, place) => store.news(`s${place}`, []));
		// The queue of the key at place n is n + 1 long, so a key that read another's queue would rank by another count.
		const ids = keys.map((key, place) => addMany(store, place + 2, { repo: key, repoLabel: key, by: "sp2/a" }).map((ticket) => ticket.id));
		keys.forEach((key, place) => {
			expect(store.list([key]).map((ticket) => ticket.id)).toEqual(ids[place]);
			expect(store.news(`s${place}`, [key]).entries.map((entry) => entry.ticket)).toEqual(ids[place]);
			for (const [other, [stranger]] of ids.entries()) {
				if (other !== place) refused(store, `ticket #${stranger} is in another place`, () => store.ready(key, [stranger], CONTROLLER, NOW));
			}
			store.ready(key, ids[place], CONTROLLER, NOW);
			store.claim(ids[place][place + 1], "sp1/a", NOW);
			unrank(file, ids[place][place + 1]);
		});
		store.releaseAll("sp1/a", "controller:sp1", "stop", NOW);
		keys.forEach((key, place) => {
			expect(queue(store, [key])).toEqual(ids[place].map((id, rank): [number, number] => [id, rank + 1]));
		});
	});

	test("takes the characters * ? and [ in a session key as themselves, so no key is a pattern for another", () => {
		const keys = ["sp1/a", "sp2/a", "sp1/*", "sp?/a", "sp[12]/a"];
		for (const order of [keys, [...keys].reverse()]) {
			const store = fresh();
			for (const key of order) store.register({ key, terminal: "t1" });
			for (const key of order) expect(store.sessionRow(key)).toEqual({ key, terminal: "t1", worktree: null });
			for (const key of order) store.place(key, "t1", `/wt/${key}`);
			for (const key of order) expect(store.sessionRow(key)).toEqual({ key, terminal: "t1", worktree: `/wt/${key}` });
		}
	});

	test("takes the characters * ? and [ in a holder as themselves, so no holder is a pattern for another", () => {
		const holders = ["sp1/a", "sp1/*", "sp?/a", "sp[12]/a"];
		const store = fresh();
		const ids = addReady(store, holders.length).map((ticket) => ticket.id);
		holders.forEach((holder, place) => store.claim(ids[place], holder, NOW));
		for (const [place, stranger] of holders.entries()) {
			for (const [owner, holder] of holders.entries()) {
				if (owner === place) continue;
				const id = ids[owner];
				refused(store, `ticket #${id} is held by ${holder}`, () => store.note(id, stranger, "x", NOW));
				refused(store, `ticket #${id} is held by ${holder}`, () => store.done([id], stranger, "finished", {}, NOW));
				unchanged(store, () => store.release(id, stranger, "controller:sp1", "stop", NOW));
			}
		}
		holders.forEach((holder, place) => {
			expect(store.releaseAll(holder, "controller:sp1", "stop", NOW).map((ticket) => ticket.id)).toEqual([ids[place]]);
		});
	});

	test("stores a title, a body, a note, a report and a reason as given, a letter followed by a combining accent staying two characters", () => {
		const store = fresh();
		const accented = "cafe\u0301";
		const [first, second] = addMany(store, 2, { title: accented, body: accented }).map((ticket) => ticket.id);
		store.ready(REPO, [first, second], CONTROLLER, NOW);
		for (const id of [first, second]) {
			expect(store.get(id)).toMatchObject({ title: accented, body: accented });
			store.claim(id, "sp1/a", NOW);
		}
		expect(store.get(first).title).toHaveLength(5);
		expect(store.note(first, "sp1/a", accented, NOW).body).toBe(accented);
		expect(store.note(first, "controller:sp1", accented, NOW).body).toBe(accented);
		store.done([second], "sp1/a", accented, {}, NOW);
		expect(last(store, second).body).toBe(accented);
		store.release(first, "sp1/a", "controller:sp1", accented, NOW);
		expect(lastLog(store, first).text).toBe(accented);
	});

	test("takes a holder as written, so a letter with a combining accent is not the letter that holds the accent", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "cafe\u0301", NOW);
		store.claim(2, "caf\u00e9", NOW);
		expect([store.get(1).holder, store.get(2).holder]).toEqual(["cafe\u0301", "caf\u00e9"]);
		refused(store, "ticket #1 is held by cafe\u0301", () => store.note(1, "caf\u00e9", "x", NOW));
		unchanged(store, () => store.release(1, "caf\u00e9", "controller:sp1", "stop", NOW));
		expect(store.releaseAll("caf\u00e9", "controller:sp1", "stop", NOW).map((ticket) => ticket.id)).toEqual([2]);
	});
});

describe("every operation", () => {
	test("keeps holder and claim time in step with the state through a ticket's life", () => {
		const store = fresh();
		const expectHolder = (holder: string | null): void => {
			const ticket = store.get(1);
			expect(ticket.holder).toBe(holder);
			if (holder === null) expect(ticket.claimedAt).toBeNull();
			else expect(ticket.claimedAt).toEqual(expect.any(Number));
		};
		add(store);
		expectHolder(null);
		store.ready(REPO, [1], CONTROLLER, NOW);
		expectHolder(null);
		store.claim(1, "sp1/a", NOW);
		expectHolder("sp1/a");
		store.done([1], "sp1/a", "finished", {}, NOW);
		expectHolder("sp1/a");
		store.claim(1, "sp1/b", NOW, () => true);
		expectHolder("sp1/b");
		store.release(1, "sp1/b", "controller:sp1", "the flight was closed", NOW);
		expectHolder(null);
		store.claim(1, "sp1/c", NOW);
		store.releaseAll("sp1/c", "controller:sp1", "the flight was closed", NOW);
		expectHolder(null);
	});

	test("ranks a ticket once it is ready and not before", () => {
		const store = fresh();
		addMany(store, 4);
		store.closeTicket(3, CONTROLLER, "dropped", NOW);
		expect([1, 2, 3, 4].map((id) => store.get(id).rank)).toEqual([null, null, null, null]);
		store.ready(REPO, [4], CONTROLLER, NOW);
		expect(store.get(4)).toMatchObject({ state: "ready", rank: 1 });
		expect([1, 2, 3].map((id) => store.get(id).rank)).toEqual([null, null, null]);
		for (const ticket of store.list([REPO], ["ready"])) expect(ticket.rank).not.toBeNull();
	});

	test("starts the log of every ticket with its filed entry and numbers log entries and notes in the order written across tickets", () => {
		const file = scratch();
		const store = open(file);
		addReady(store, 2);
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW);
		store.note(2, "controller:sp1", "a hint", NOW);
		store.done([1], "sp1/a", "finished", {}, NOW);
		store.claim(2, "sp1/b", NOW);
		store.release(2, "sp1/b", "controller:sp1", "the flight was closed", NOW);
		for (const id of [1, 2]) expect(store.get(id).log[0]?.kind).toBe("filed");
		const db = new Database(file);
		expect(db.query("SELECT id, ticket, kind FROM log ORDER BY id").all()).toEqual([
			{ id: 1, ticket: 1, kind: "filed" },
			{ id: 2, ticket: 2, kind: "filed" },
			{ id: 3, ticket: 1, kind: "promoted" },
			{ id: 4, ticket: 2, kind: "promoted" },
			{ id: 5, ticket: 1, kind: "claimed" },
			{ id: 6, ticket: 1, kind: "done" },
			{ id: 7, ticket: 2, kind: "claimed" },
			{ id: 8, ticket: 2, kind: "released" },
		]);
		expect(db.query("SELECT id, ticket FROM notes ORDER BY id").all()).toEqual([
			{ id: 1, ticket: 1 },
			{ id: 2, ticket: 2 },
			{ id: 3, ticket: 1 },
		]);
		db.close();
	});

	test("sets the updated time from the time given and keeps the created time", () => {
		const store = fresh();
		add(store, {}, 100);
		add(store, {}, 100);
		const operations: [number, () => unknown][] = [
			[200, () => store.ready(REPO, [1], CONTROLLER, 200)],
			[300, () => store.claim(1, "sp1/a", 300)],
			[400, () => store.note(1, "sp1/a", "started", 400, "b1")],
			[450, () => store.note(1, "sp1/a", "chose", 450)],
			[475, () => store.note(1, "controller:sp1", "a hint", 475)],
			[480, () => store.under([1], 2, 480)],
			[490, () => store.under([1], null, 490)],
			[500, () => store.done([1], "sp1/a", "finished", {}, 500)],
			[550, () => store.note(1, "sp1/a", "waiting", 550)],
			[600, () => store.claim(1, "sp1/b", 600, () => true)],
			[700, () => store.release(1, "sp1/b", "controller:sp1", "the flight was closed", 700)],
			[800, () => store.claim(1, "sp1/a", 800)],
			[900, () => store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", 900)],
			[1_000, () => store.closeTicket(1, CONTROLLER, "dropped", 1_000)],
		];
		expect(store.get(1)).toMatchObject({ created: 100, updated: 100 });
		for (const [at, run] of operations) {
			run();
			expect(store.get(1)).toMatchObject({ created: 100, updated: at });
		}
	});

	test("stores the time given even when it is earlier than the time the ticket already has", () => {
		const store = fresh();
		add(store, {}, 5_000);
		add(store, {}, 5_000);
		const operations: [number, () => unknown][] = [
			[4_000, () => store.ready(REPO, [1], CONTROLLER, 4_000)],
			[3_000, () => store.claim(1, "sp1/a", 3_000)],
			[2_900, () => store.note(1, "sp1/a", "started", 2_900, "b1")],
			[2_800, () => store.note(1, "controller:sp1", "a hint", 2_800)],
			[2_750, () => store.under([1], 2, 2_750)],
			[2_740, () => store.under([1], null, 2_740)],
			[2_700, () => store.done([1], "sp1/a", "finished", {}, 2_700)],
			[2_600, () => store.claim(1, "sp1/b", 2_600, () => true)],
			[2_500, () => store.release(1, "sp1/b", "controller:sp1", "stop", 2_500)],
			[2_400, () => store.claim(1, "sp1/a", 2_400)],
			[2_300, () => store.releaseAll("sp1/a", "controller:sp1", "stop", 2_300)],
			[2_200, () => store.closeTicket(1, CONTROLLER, "dropped", 2_200)],
		];
		for (const [at, run] of operations) {
			run();
			expect(store.get(1)).toMatchObject({ created: 5_000, updated: at });
		}
	});

	test("changes nothing when it refuses at a time that differs from the ticket's updated time", () => {
		const store = fresh();
		addMany(store, 3);
		store.ready(REPO, [1, 2], CONTROLLER, NOW);
		store.claim(1, "sp1/a", NOW);
		store.ready(REPO, [2], CONTROLLER, NOW);
		store.closeTicket(3, CONTROLLER, "dropped", NOW);
		add(store);
		store.under([4], 2, NOW);
		expect([1, 2, 3].map((id) => store.get(id).state)).toEqual(["claimed", "ready", "closed"]);
		refused(store, "ticket #1 is held by sp1/a", () => store.claim(1, "sp1/b", LATER));
		refused(store, "ticket #2 is ready", () => store.note(2, "sp1/a", "x", LATER));
		refused(store, "ticket #1 is held by sp1/a", () => store.note(1, "sp1/b", "x", LATER));
		refused(store, "ticket #3 is closed", () => store.note(3, "controller:sp1", "x", LATER));
		refused(store, ERROR.noteBody, () => store.note(1, "sp1/a", " ", LATER));
		refused(store, "ticket #2 is ready", () => store.done([1, 2], "sp1/a", "finished", {}, LATER));
		refused(store, "ticket #1 is held by sp1/a", () => store.done([1], "sp1/b", "finished", {}, LATER));
		refused(store, ERROR.noteBody, () => store.done([1], "sp1/a", " ", {}, LATER));
		refused(store, "ticket #1 is claimed", () => store.ready(REPO, [2, 1], CONTROLLER, LATER));
		refused(store, "ticket #3 is closed", () => store.closeTicket(3, CONTROLLER, "merged", LATER));
		refused(store, "ticket #3 is closed", () => store.under([1], 3, LATER));
		refused(store, "ticket #2 has open tickets under it: #4", () => store.closeTicket(2, CONTROLLER, "merged", LATER));
		refused(store, ERROR.reason, () => store.releaseAll("sp1/a", "controller:sp1", " ", LATER));
		refused(store, ERROR.reason, () => store.release(1, "sp1/a", "controller:sp1", " ", LATER));
		refused(store, "no ticket #9", () => store.claim(9, "sp1/a", LATER));
	});

	test("leaves every ticket as it was when a release at another time finds nothing to release", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		unchanged(store, () => store.release(1, "sp1/b", "controller:sp1", "stop", LATER));
		unchanged(store, () => store.releaseAll("sp1/b", "controller:sp1", "stop", LATER));
	});

	test("returns tickets, notes and sessions with exactly the fields of their interface and no field that is undefined", () => {
		const fields = (value: object): string[] => Object.keys(value).sort();
		const ticketFields = [
			"id", "repo", "repoLabel", "title", "body", "state", "rank", "filedBy", "holder", "claimedAt", "branch", "pull", "closedAs", "created", "updated",
		].sort();
		const noteFields = ["type", "id", "ticket", "author", "body", "at"].sort();
		const logFields = ["type", "ticket", "kind", "author", "text", "at"].sort();
		const latestNoteFields = ["type", "author", "at"].sort();
		const latestLogFields = ["type", "kind", "author", "text", "at"].sort();
		const sessionFields = ["key", "terminal", "worktree"].sort();
		const store = fresh();
		store.news("sp1", []);
		const filed = add(store);
		addMany(store, 4);
		const returned: Ticket[] = [
			filed,
			...store.ready(REPO, [1, 2, 3, 4], CONTROLLER, NOW),
			store.claim(1, "sp1/a", NOW),
			...store.done([1], "sp1/a", "finished", {}, NOW),
			store.claim(3, "sp1/a", NOW),
			...store.release(3, "sp1/a", "controller:sp1", "stop", NOW),
			store.claim(4, "sp1/a", NOW),
		];
		const written = store.note(4, "sp1/a", "x", NOW);
		returned.push(...store.releaseAll("sp1/a", "controller:sp1", "stop", NOW), store.closeTicket(5, CONTROLLER, "dropped", NOW));
		store.register({ key: "sp1/a", terminal: "t1" });
		const sessions = [store.sessionRow("sp1/a") as SessionRow];
		store.place("sp1/a", "t1", "/wt/a");
		sessions.push(store.sessionRow("sp1/a") as SessionRow);
		const sent = store.message("sp1/a", "a question", NOW);
		const heard = store.news("sp1", [REPO]);
		const entries = heard.entries;
		const latests = store.list([REPO]).map(({ latest }) => latest);
		const shapes: [object[], string[]][] = [
			[returned, ticketFields],
			[[written, ...store.get(4).notes, ...store.get(1).notes], noteFields],
			[store.get(1).log, logFields],
			[entries, [...logFields, "id"].sort()],
			[latests.filter(({ type }) => type === "note"), latestNoteFields],
			[latests.filter(({ type }) => type === "log"), latestLogFields],
			[[sent], ["author", "text", "at"].sort()],
			[heard.messages, ["id", "author", "text", "at"].sort()],
			[sessions, sessionFields],
			[[store.get(1)], [...ticketFields, "notes", "log", "children", "after", "labels"].sort()],
			[store.list([REPO]), [...ticketFields, "latest"].sort()],
		];
		expect([returned.length, entries.length, heard.messages.length]).toEqual([12, 1, 1]);
		for (const [values, expected] of shapes) {
			for (const value of values) {
				expect(fields(value)).toEqual(expected);
				expect(Object.values(value)).not.toContain(undefined);
			}
		}
	});
});
