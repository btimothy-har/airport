import { describe, expect, test, afterEach } from "bun:test";
import { add, addMany, cleanup, CONTROLLER, ERROR, expectCurrent, fresh, NOW, open, OTHER, queue, refused, REPO, scratch, ticketIn, unrank } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

describe("file", () => {
	test("makes a new ticket with nothing held, ranked or closed, and returns it", () => {
		const store = fresh();
		const ticket = add(store, { title: "Fix the build", body: "It fails on main" }, 5_000);
		expect(ticket).toEqual({
			id: 1,
			repo: REPO,
			repoLabel: "r",
			title: "Fix the build",
			body: "It fails on main",
			state: "new",
			rank: null,
			filedBy: "controller:sp1",
			holder: null,
			claimedAt: null,
			branch: null,
			pull: null,
			closedAs: null,
			created: 5_000,
			updated: 5_000,
		});
		expectCurrent(store, ticket);
	});

	test("numbers tickets 1, 2, 3, growing by one across repositories", () => {
		const store = fresh();
		expect([add(store), add(store, OTHER), add(store)].map((ticket) => ticket.id)).toEqual([1, 2, 3]);
	});

	test("logs one filed entry by the filer, at the given time, with no text and writes no note", () => {
		const store = fresh();
		add(store, { by: "sp2/b" }, 7_000);
		expect(store.get(1).log).toEqual([{ type: "log", ticket: 1, kind: "filed", author: "sp2/b", text: "", at: 7_000 }]);
		expect(store.get(1).notes).toEqual([]);
	});

	test("accepts a title of exactly 120 characters and refuses one of 121", () => {
		const store = fresh();
		expect(add(store, { title: "x".repeat(120) }).title).toHaveLength(120);
		refused(store, ERROR.title, () => add(store, { title: "x".repeat(121) }));
	});

	test("refuses an empty title and a title of only blanks", () => {
		const store = fresh();
		for (const title of ["", "  \t "]) refused(store, ERROR.title, () => add(store, { title }));
	});

	test("refuses a title with a line break", () => {
		const store = fresh();
		for (const title of ["one\ntwo", "one\rtwo"]) refused(store, ERROR.title, () => add(store, { title }));
	});

	test("accepts a title with a line break at the very start or end and stores it trimmed", () => {
		const store = fresh();
		for (const title of ["title\n", "\ntitle", "title\r", "\r\ntitle\r\n"]) expect(add(store, { title }).title).toBe("title");
	});

	test("stores the title trimmed and checks its length after trimming", () => {
		const store = fresh();
		expect(add(store, { title: "\t padded title  " }).title).toBe("padded title");
		expect(add(store, { title: `  ${"x".repeat(120)} ` }).title).toBe("x".repeat(120));
		refused(store, ERROR.title, () => add(store, { title: ` ${"x".repeat(121)} ` }));
	});

	test("trims every character that JavaScript trims, a no-break space included", () => {
		const store = fresh();
		const ticket = add(store, { title: "\u00a0\ufeffpadded title\u00a0", body: "\u00a0some words\u2003" });
		expect([ticket.title, ticket.body]).toEqual(["padded title", "some words"]);
		refused(store, ERROR.title, () => add(store, { title: "\u00a0\u00a0" }));
		refused(store, ERROR.body, () => add(store, { body: "\u00a0\u2003" }));
	});

	test("accepts a body of exactly 8000 characters and refuses one of 8001", () => {
		const store = fresh();
		expect(add(store, { body: "x".repeat(8000) }).body).toHaveLength(8000);
		refused(store, ERROR.body, () => add(store, { body: "x".repeat(8001) }));
	});

	test("refuses an empty body and a body of only blanks", () => {
		const store = fresh();
		for (const body of ["", " \n\t "]) refused(store, ERROR.body, () => add(store, { body }));
	});

	test("stores the body trimmed and checks its length after trimming", () => {
		const store = fresh();
		expect(add(store, { body: "\n  some words \n" }).body).toBe("some words");
		expect(add(store, { body: `  ${"x".repeat(8000)}\n` }).body).toBe("x".repeat(8000));
		refused(store, ERROR.body, () => add(store, { body: `  ${"x".repeat(8001)}\n` }));
	});

	test("leaves no gap in the numbering after a refusal", () => {
		const store = fresh();
		refused(store, ERROR.title, () => add(store, { title: "" }));
		refused(store, ERROR.body, () => add(store, { body: "" }));
		expect(add(store).id).toBe(1);
	});

	test("counts lengths in JavaScript string length", () => {
		const store = fresh();
		expect(add(store, { title: "😀".repeat(60) }).title).toHaveLength(120);
		refused(store, ERROR.title, () => add(store, { title: `${"😀".repeat(60)}x` }));
		expect(add(store, { body: "😀".repeat(4000) }).body).toHaveLength(8000);
		refused(store, ERROR.body, () => add(store, { body: `${"😀".repeat(4000)}x` }));
	});

	test("stores a title between its trimmed ends as given, inner blanks included", () => {
		const store = fresh();
		expect(add(store, { title: "two  spaces\tand tab" }).title).toBe("two  spaces\tand tab");
	});

	test("takes only a line feed or a carriage return for a line break in a title", () => {
		const store = fresh();
		for (const title of ["a\u2028b", "a\u2029b", "a\vb", "a\fb", "a\u0085b"]) expect(add(store, { title }).title).toBe(title);
	});

	test("stores a body of several lines as given between its trimmed ends", () => {
		const store = fresh();
		const body = "line one\n\nline two\r\nline three  x\n\n\n  indented";
		expect(add(store, { body: `\n${body}\n ` }).body).toBe(body);
		expect(store.get(1).body).toBe(body);
	});

	test("stores the label given with each ticket, whatever label the repository had before", () => {
		const store = fresh();
		add(store);
		expect(add(store, { repoLabel: "renamed" }).repoLabel).toBe("renamed");
		expect(store.get(2).repoLabel).toBe("renamed");
	});

	test("checks the title before the body", () => {
		const store = fresh();
		refused(store, ERROR.title, () => add(store, { title: "", body: "" }));
		refused(store, ERROR.title, () => add(store, { title: "x".repeat(121), body: "x".repeat(8001) }));
		refused(store, ERROR.title, () => add(store, { title: "one\ntwo", body: "" }));
		refused(store, ERROR.body, () => add(store, { body: "" }));
	});

	test("refuses a title with a line break whatever its length", () => {
		const store = fresh();
		for (const title of [`${"x".repeat(60)}\n${"x".repeat(59)}`, `${"x".repeat(110)}\r${"x".repeat(9)}`]) {
			refused(store, ERROR.title, () => add(store, { title }));
		}
	});

	test("stores the blanks at the end of the lines of a body as given", () => {
		const store = fresh();
		const body = "one  \ntwo\t\n\t\nthree";
		expect(add(store, { body }).body).toBe(body);
	});

	test("accepts a title of one character and a body of one character", () => {
		const store = fresh();
		expect(add(store, { title: "x", body: "y" })).toMatchObject({ title: "x", body: "y" });
		expect(add(store, { title: " x ", body: " y " })).toMatchObject({ title: "x", body: "y" });
	});
});

describe("ready", () => {
	test("puts the tickets given at the top of the queue in the order given", () => {
		const store = fresh();
		addMany(store, 3);
		store.ready(REPO, [1, 2, 3], CONTROLLER, NOW);
		expect(queue(store)).toEqual([
			[1, 1],
			[2, 2],
			[3, 3],
		]);
		store.ready(REPO, [3, 1], CONTROLLER, NOW);
		expect(queue(store)).toEqual([
			[3, 1],
			[1, 2],
			[2, 3],
		]);
	});

	test("puts a ticket that was new ahead of the tickets already queued", () => {
		const store = fresh();
		addMany(store, 4);
		store.ready(REPO, [1, 2], CONTROLLER, NOW);
		store.ready(REPO, [4], CONTROLLER, NOW);
		expect(queue(store)).toEqual([
			[4, 1],
			[1, 2],
			[2, 3],
		]);
		expect(store.get(3)).toMatchObject({ state: "new", rank: null });
	});

	test("keeps the other ready tickets in the order they had", () => {
		const store = fresh();
		addMany(store, 4);
		store.ready(REPO, [3, 1, 2], CONTROLLER, NOW);
		store.ready(REPO, [4], CONTROLLER, NOW);
		expect(queue(store)).toEqual([
			[4, 1],
			[3, 2],
			[1, 3],
			[2, 4],
		]);
	});

	test("keeps the rank of a ticket that leaves the ready state, so a rank can repeat", () => {
		const store = fresh();
		addMany(store, 3);
		store.ready(REPO, [1, 2], CONTROLLER, NOW);
		store.claim(1, "sp1/a", NOW);
		store.closeTicket(2, CONTROLLER, "dropped", NOW);
		store.ready(REPO, [3], CONTROLLER, NOW);
		expect(store.get(1)).toMatchObject({ state: "claimed", rank: 1 });
		expect(store.get(2)).toMatchObject({ state: "closed", rank: 2 });
		expect(store.get(3)).toMatchObject({ state: "ready", rank: 1 });
		expect(store.list([REPO]).map((ticket) => ticket.id)).toEqual([3, 1, 2]);
	});

	test("leaves tickets of other repositories and in other states as they were", () => {
		const store = fresh();
		addMany(store, 5);
		addMany(store, 2, OTHER);
		store.ready(REPO, [1, 2, 3], CONTROLLER, NOW);
		store.claim(1, "sp1/a", NOW);
		store.claim(2, "sp1/a", NOW);
		store.done([2], "sp1/a", "finished", {}, NOW);
		store.closeTicket(3, CONTROLLER, "dropped", NOW);
		store.ready(OTHER.repo, [7, 6], CONTROLLER, NOW);
		const untouched = [1, 2, 3, 4, 6, 7];
		const before = untouched.map((id) => store.get(id));
		store.ready(REPO, [5], CONTROLLER, 2_000);
		expect(untouched.map((id) => store.get(id))).toEqual(before);
		expect(queue(store)).toEqual([[5, 1]]);
		expect(queue(store, [OTHER.repo])).toEqual([
			[7, 1],
			[6, 2],
		]);
	});

	test("sets the updated time only on the tickets whose state or rank the call changes", () => {
		const store = fresh();
		addMany(store, 4);
		add(store, OTHER);
		store.ready(REPO, [1, 2, 3], CONTROLLER, 2_000);
		store.ready(OTHER.repo, [5], CONTROLLER, 2_000);
		store.ready(REPO, [1, 4], CONTROLLER, 3_000);
		const updated = [1, 2, 3, 4, 5].map((id) => store.get(id).updated);
		expect(updated).toEqual([2_000, 3_000, 3_000, 3_000, 2_000]);
		store.ready(REPO, [1, 4], CONTROLLER, 4_000);
		expect([1, 2, 3, 4, 5].map((id) => store.get(id).updated)).toEqual(updated);
	});

	test("returns the tickets given in the order given", () => {
		const store = fresh();
		addMany(store, 3);
		const result = store.ready(REPO, [3, 1], CONTROLLER, NOW);
		expect(result).toMatchObject([
			{ id: 3, state: "ready", rank: 1 },
			{ id: 1, state: "ready", rank: 2 },
		]);
		expectCurrent(store, ...result);
	});

	test("counts an id given twice once, at its first place", () => {
		const store = fresh();
		addMany(store, 3);
		store.ready(REPO, [1, 2, 3], CONTROLLER, NOW);
		const result = store.ready(REPO, [2, 1, 2], CONTROLLER, NOW);
		expect(result.map((ticket) => ticket.id)).toEqual([2, 1]);
		expect(queue(store)).toEqual([
			[2, 1],
			[1, 2],
			[3, 3],
		]);
	});

	test("logs promoted by the author for each ticket that was new, and nothing for one that was already ready", () => {
		const store = fresh();
		addMany(store, 3);
		store.ready(REPO, [1, 2], CONTROLLER, NOW);
		store.ready(REPO, [3, 2, 1], "controller:sp2", 2_000);
		const promoted = (id: number) => store.get(id).log.filter(({ kind }) => kind === "promoted");
		expect(promoted(1)).toEqual([{ type: "log", ticket: 1, kind: "promoted", author: CONTROLLER, text: "", at: NOW }]);
		expect(promoted(2)).toEqual([{ type: "log", ticket: 2, kind: "promoted", author: CONTROLLER, text: "", at: NOW }]);
		expect(promoted(3)).toEqual([{ type: "log", ticket: 3, kind: "promoted", author: "controller:sp2", text: "", at: 2_000 }]);
		expect(store.get(3).notes).toEqual([]);
	});

	for (const state of ["claimed", "done", "closed"] as const) {
		test(`refuses a ${state} ticket and changes nothing`, () => {
			const store = fresh();
			const id = ticketIn(store, state);
			refused(store, `ticket #${id} is ${state}`, () => store.ready(REPO, [id], CONTROLLER, NOW));
		});
	}

	test("refuses a ticket of another repository and changes nothing", () => {
		const store = fresh();
		add(store, OTHER);
		refused(store, "ticket #1 is in another place", () => store.ready(REPO, [1], CONTROLLER, NOW));
	});

	test("refuses a ticket of a repository whose key only starts like the given one", () => {
		const store = fresh();
		add(store, { repo: "/r2" });
		refused(store, "ticket #1 is in another place", () => store.ready(REPO, [1], CONTROLLER, NOW));
	});

	test("refuses an unknown ticket and changes nothing", () => {
		const store = fresh();
		refused(store, "no ticket #9", () => store.ready(REPO, [9], CONTROLLER, NOW));
	});

	test("refuses an empty list of tickets", () => {
		const store = fresh();
		add(store);
		refused(store, ERROR.readyEmpty, () => store.ready(REPO, [], CONTROLLER, NOW));
	});

	test("makes no change at all when one of the tickets is refused", () => {
		const store = fresh();
		addMany(store, 3);
		store.ready(REPO, [1], CONTROLLER, NOW);
		ticketIn(store, "claimed");
		add(store, OTHER);
		refused(store, "ticket #4 is claimed", () => store.ready(REPO, [2, 3, 4], CONTROLLER, 2_000));
		refused(store, "ticket #5 is in another place", () => store.ready(REPO, [2, 5], CONTROLLER, 2_000));
		refused(store, "no ticket #9", () => store.ready(REPO, [2, 9], CONTROLLER, 2_000));
	});

	test("checks the tickets one by one in the order given", () => {
		const store = fresh();
		const claimed = ticketIn(store, "claimed");
		const elsewhere = add(store, OTHER).id;
		refused(store, `ticket #${claimed} is claimed`, () => store.ready(REPO, [claimed, 9], CONTROLLER, NOW));
		refused(store, "no ticket #9", () => store.ready(REPO, [9, claimed], CONTROLLER, NOW));
		refused(store, `ticket #${claimed} is claimed`, () => store.ready(REPO, [claimed, elsewhere], CONTROLLER, NOW));
		refused(store, `ticket #${elsewhere} is in another place`, () => store.ready(REPO, [elsewhere, claimed], CONTROLLER, NOW));
	});

	test("names the state of a ticket before its repository", () => {
		const store = fresh();
		const id = add(store, OTHER).id;
		store.ready(OTHER.repo, [id], CONTROLLER, NOW);
		store.claim(id, "sp1/a", NOW);
		refused(store, `ticket #${id} is claimed`, () => store.ready(REPO, [id], CONTROLLER, NOW));
	});

	test("refuses a ready ticket of another repository and changes nothing", () => {
		const store = fresh();
		add(store, OTHER);
		store.ready(OTHER.repo, [1], CONTROLLER, NOW);
		refused(store, "ticket #1 is in another place", () => store.ready(REPO, [1], CONTROLLER, 2_000));
	});

	test("takes a repository as a plain string when it checks and ranks", () => {
		const store = fresh();
		for (const key of ["/R", "/r/", "/rx", "/r_", "/r_"]) add(store, { repo: key, repoLabel: "r" });
		store.ready("/R", [1], CONTROLLER, NOW);
		store.ready("/rx", [3], CONTROLLER, NOW);
		store.ready("/r_", [4], CONTROLLER, NOW);
		refused(store, "ticket #1 is in another place", () => store.ready(REPO, [1], CONTROLLER, 2_000));
		refused(store, "ticket #2 is in another place", () => store.ready(REPO, [2], CONTROLLER, 2_000));
		store.ready("/r_", [5], CONTROLLER, 3_000);
		expect(queue(store, ["/R"])).toEqual([[1, 1]]);
		expect(queue(store, ["/rx"])).toEqual([[3, 1]]);
		expect(queue(store, ["/r_"])).toEqual([
			[5, 1],
			[4, 2],
		]);
	});

	test("ranks the queue of a repository apart from another repository with the same label", () => {
		const store = fresh();
		for (const key of ["/a/x", "/b/x", "/b/x"]) add(store, { repo: key, repoLabel: "x" });
		store.ready("/a/x", [1], CONTROLLER, NOW);
		store.ready("/b/x", [2], CONTROLLER, NOW);
		store.ready("/b/x", [3], CONTROLLER, NOW);
		expect(queue(store, ["/a/x"])).toEqual([[1, 1]]);
		expect(queue(store, ["/b/x"])).toEqual([
			[3, 1],
			[2, 2],
		]);
	});

	test("keeps ready tickets of equal rank in id order when it ranks the others", () => {
		const store = fresh();
		addMany(store, 4);
		store.ready(REPO, [1, 2], CONTROLLER, NOW);
		store.claim(1, "sp1/a", NOW);
		store.ready(REPO, [3], CONTROLLER, NOW);
		store.release(1, "sp1/a", "controller:sp1", "stopped", NOW);
		expect(queue(store)).toEqual([
			[1, 1],
			[3, 1],
			[2, 2],
		]);
		store.ready(REPO, [4], CONTROLLER, NOW);
		expect(queue(store)).toEqual([
			[4, 1],
			[1, 2],
			[3, 3],
			[2, 4],
		]);
	});

	test("returns the tickets given as they are, those the call leaves unchanged included", () => {
		const store = fresh();
		addMany(store, 2);
		store.ready(REPO, [1, 2], CONTROLLER, 2_000);
		const result = store.ready(REPO, [1, 2], CONTROLLER, 3_000);
		expect(result.map(({ id, rank, updated }) => [id, rank, updated])).toEqual([
			[1, 1, 2_000],
			[2, 2, 2_000],
		]);
	});

	test("keeps the rank of a claimed ticket through its notes and its done report", () => {
		const store = fresh();
		addMany(store, 2);
		store.ready(REPO, [1, 2], CONTROLLER, NOW);
		store.claim(2, "sp1/a", NOW);
		const ranks = [store.get(2).rank];
		store.note(2, "sp1/a", "started", NOW, "b1");
		ranks.push(store.get(2).rank);
		store.note(2, "controller:sp1", "a hint", NOW);
		ranks.push(store.get(2).rank);
		store.done([2], "sp1/a", "finished", {}, NOW);
		ranks.push(store.get(2).rank);
		expect(ranks).toEqual([2, 2, 2, 2]);
	});

	test("orders twelve tickets by rank as a number and not as text, and ranks a released one after them", () => {
		const file = scratch();
		const store = open(file);
		const ids = addMany(store, 12).map((ticket) => ticket.id);
		store.ready(REPO, ids, CONTROLLER, NOW);
		store.ready(REPO, [12], CONTROLLER, NOW);
		expect(queue(store)).toEqual([[12, 1], ...ids.slice(0, 11).map((id): [number, number] => [id, id + 1])]);
		const thirteenth = add(store).id;
		store.ready(REPO, [thirteenth], CONTROLLER, NOW);
		store.claim(thirteenth, "sp1/a", NOW);
		unrank(file, thirteenth);
		expect(store.release(thirteenth, "sp1/a", "controller:sp1", "stop", NOW)[0].rank).toBe(14);
	});
});
