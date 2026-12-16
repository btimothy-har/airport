import { describe, expect, test, afterEach } from "bun:test";
import type { Tickets } from "../../../store/tickets/types.ts";
import { addMany, addReady, cleanup, CONTROLLER, ERROR, expectCurrent, fresh, last, newsOf, NOW, refused, REPO, ticketIn } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

describe("note", () => {
	for (const state of ["claimed", "done"] as const) {
		test(`writes a note for the holder of a ${state} ticket`, () => {
			const store = fresh();
			const id = ticketIn(store, state);
			const note = store.note(id, "sp1/a", "a note", 2_000);
			expect(note).toEqual({ type: "note", id: expect.any(Number), ticket: id, author: "sp1/a", body: "a note", at: 2_000 });
			expect(last(store, id)).toEqual(note);
			expect(store.get(id).updated).toBe(2_000);
		});

		test(`refuses a note from someone who does not hold the ${state} ticket`, () => {
			const store = fresh();
			const id = ticketIn(store, state);
			refused(store, `ticket #${id} is held by sp1/a`, () => store.note(id, "sp1/b", "a note", NOW));
		});
	}

	test("writes a note for another session of the holder's flight, on a claimed or a done ticket, and changes neither state nor holder", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/a@t1", NOW);
		store.claim(2, "sp1/a@t1", NOW);
		store.done([2], "sp1/a@t1", "finished", {}, 2_000);
		for (const id of [1, 2]) {
			const note = store.note(id, "sp1/a@t2", "carried on", 3_000);
			expect(last(store, id)).toEqual(note);
		}
		expect(store.get(1)).toMatchObject({ state: "claimed", holder: "sp1/a@t1", updated: 3_000 });
		expect(store.get(2)).toMatchObject({ state: "done", holder: "sp1/a@t1", updated: 3_000 });
	});

	test("refuses a note from a session of another flight, of another workspace, or of a flight whose name only starts the same", () => {
		const store = fresh();
		const [{ id }] = addReady(store, 1);
		store.claim(id, "sp1/a@t1", 1_500);
		for (const author of ["sp1/b@t1", "sp2/a@t1", "sp1/ab@t1", "sp1/a"]) {
			refused(store, `ticket #${id} is held by sp1/a@t1`, () => store.note(id, author, "a note", NOW));
		}
	});

	test("records the branch with the first note since the claim, whichever session of the flight writes it", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/a@t1", NOW);
		store.claim(2, "sp1/a@t1", NOW);
		store.note(1, "sp1/a@t2", "first", 2_000, "b1");
		store.note(1, "sp1/a@t1", "second", 3_000, "b2");
		store.done([2], "sp1/a@t1", "finished", {}, 2_000);
		store.note(2, "sp1/a@t2", "after the report", 3_000, "b3");
		expect([store.get(1).branch, store.get(2).branch]).toEqual(["b1", null]);
	});

	for (const state of ["new", "ready", "closed"] as const) {
		test(`refuses a flight's note on a ${state} ticket`, () => {
			const store = fresh();
			const id = ticketIn(store, state);
			refused(store, `ticket #${id} is ${state}`, () => store.note(id, "sp1/a", "a note", NOW));
		});
	}

	for (const state of ["new", "ready", "claimed", "done"] as const) {
		test(`writes a controller's note on a ${state} ticket whoever holds it`, () => {
			const store = fresh();
			const id = ticketIn(store, state);
			const note = store.note(id, "controller:sp1", "have a look", 2_000);
			expect(note).toEqual({ type: "note", id: expect.any(Number), ticket: id, author: "controller:sp1", body: "have a look", at: 2_000 });
			expect(last(store, id)).toEqual(note);
			expect(store.get(id).updated).toBe(2_000);
		});
	}

	test("writes no log entry for a note, a flight's or a controller's", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		const log = store.get(id).log;
		store.note(id, "sp1/a", "started", 2_000, "b1");
		store.note(id, "controller:sp1", "a hint", 3_000);
		expect(store.get(id).log).toEqual(log);
	});

	test("refuses a controller note on a closed ticket", () => {
		const store = fresh();
		const id = ticketIn(store, "closed");
		refused(store, `ticket #${id} is closed`, () => store.note(id, "controller:sp1", "have a look", NOW));
	});

	test("refuses a note on an unknown ticket", () => {
		const store = fresh();
		refused(store, "no ticket #9", () => store.note(9, "sp1/a", "a note", NOW));
		refused(store, "no ticket #9", () => store.note(9, "controller:sp1", "a hint", NOW));
	});

	test("refuses a note from a previous holder once another holder has the ticket", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/a", NOW);
		store.release(1, "sp1/a", "controller:sp1", "the flight was closed", NOW);
		store.claim(1, "sp1/b", NOW);
		store.claim(2, "sp1/a", NOW);
		store.done([2], "sp1/a", "finished", {}, NOW);
		store.claim(2, "sp1/b", NOW, () => true);
		for (const id of [1, 2]) refused(store, `ticket #${id} is held by sp1/b`, () => store.note(id, "sp1/a", "still here", NOW));
	});

	test("takes an author whose name has the controller prefix only inside it, in another case or after a blank, for a flight, so only the holder's name may write", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		for (const author of ["controllersp1", "x/controller:sp1", "Controller:sp1", "CONTROLLER:sp1", " controller:sp1"]) {
			refused(store, `ticket #${id} is held by sp1/a`, () => store.note(id, author, "a hint", NOW));
		}
		const ready = ticketIn(store, "ready");
		refused(store, `ticket #${ready} is ready`, () => store.note(ready, "Controller:sp1", "a hint", NOW));
	});

	test("accepts a note body of exactly 8000 characters and refuses one of 8001", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		expect(store.note(id, "sp1/a", "x".repeat(8000), NOW).body).toHaveLength(8000);
		refused(store, ERROR.noteBody, () => store.note(id, "sp1/a", "x".repeat(8001), NOW));
	});

	test("refuses an empty note body and one of only blanks, a flight's or a controller's", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		for (const body of ["", " \n\t "]) {
			refused(store, ERROR.noteBody, () => store.note(id, "sp1/a", body, NOW));
			refused(store, ERROR.noteBody, () => store.note(id, "controller:sp1", body, NOW));
		}
	});

	test("stores the note body trimmed and checks its length after trimming", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		expect(store.note(id, "sp1/a", "\n  some words \t", NOW).body).toBe("some words");
		expect(store.note(id, "sp1/a", `  ${"x".repeat(8000)}\n`, NOW).body).toBe("x".repeat(8000));
		refused(store, ERROR.noteBody, () => store.note(id, "sp1/a", `  ${"x".repeat(8001)}\n`, NOW));
		expect(store.note(id, "controller:sp1", `\u00a0${"x".repeat(8000)}\n`, NOW).body).toBe("x".repeat(8000));
		refused(store, ERROR.noteBody, () => store.note(id, "controller:sp1", "x".repeat(8001), NOW));
	});

	test("trims a no-break space around a note body", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		expect(store.note(id, "sp1/a", "\u00a0some words\u00a0", NOW).body).toBe("some words");
		expect(store.note(id, "sp1/a", "\u00a0some words\u2003", NOW).body).toBe("some words");
		refused(store, ERROR.noteBody, () => store.note(id, "sp1/a", "\u00a0\u00a0", NOW));
	});

	test("records the branch of the first note after a claim and leaves it alone afterwards", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW, "b1");
		expect(store.get(1).branch).toBe("b1");
		store.note(1, "sp1/a", "going on", NOW, "b2");
		expect(store.get(1).branch).toBe("b1");
		store.release(1, "sp1/a", "controller:sp1", "the flight was closed", NOW);
		store.claim(1, "sp1/b", NOW);
		store.note(1, "sp1/b", "resumed", NOW, "b2");
		expect(store.get(1).branch).toBe("b2");
	});

	test("keeps the branch when the first note gives none, and ignores the branches of later notes", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW, "b0");
		store.release(1, "sp1/a", "controller:sp1", "the flight was closed", NOW);
		store.claim(1, "sp1/b", NOW);
		store.note(1, "sp1/b", "resumed", NOW);
		expect(store.get(1).branch).toBe("b0");
		store.note(1, "sp1/b", "chose", NOW, "b3");
		expect(store.get(1).branch).toBe("b0");
	});

	test("treats an empty branch as not given", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.note(id, "sp1/a", "started", NOW, "");
		expect(store.get(id).branch).toBeNull();
		const other = ticketIn(store, "ready");
		store.claim(other, "sp1/a", NOW);
		store.note(other, "sp1/a", "started", NOW, "b0");
		store.release(other, "sp1/a", "controller:sp1", "the flight was closed", NOW);
		store.claim(other, "sp1/b", NOW);
		store.note(other, "sp1/b", "resumed", NOW, "");
		expect(store.get(other).branch).toBe("b0");
	});

	test("makes the next note the first again when a done ticket is reopened", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW, "b1");
		store.done([1], "sp1/a", "finished", {}, NOW);
		store.claim(1, "sp1/b", NOW, () => true);
		store.note(1, "sp1/b", "more to do", NOW, "b2");
		expect(store.get(1).branch).toBe("b2");
	});

	test("counts a done report as the first note, whether or not it gave a branch", () => {
		const store = fresh();
		addReady(store, 2);
		for (const id of [1, 2]) store.claim(id, "sp1/a", NOW);
		store.done([1], "sp1/a", "finished", {}, NOW);
		store.done([2], "sp1/a", "finished", { branch: "b1" }, NOW);
		for (const id of [1, 2]) store.note(id, "sp1/a", "one more thing", NOW, "b2");
		expect(store.get(1).branch).toBeNull();
		expect(store.get(2).branch).toBe("b1");
	});

	test("makes the next note the first again when a ticket done without any note is reopened", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.done([1], "sp1/a", "finished", {}, NOW);
		store.claim(1, "sp1/b", NOW, () => true);
		store.note(1, "sp1/b", "more to do", NOW, "b2");
		expect(store.get(1).branch).toBe("b2");
	});

	for (const [how, release] of [
		["release", (store: Tickets) => store.release(1, "sp1/a", "controller:sp1", "the flight was closed", NOW)],
		["releaseAll", (store: Tickets) => store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", NOW)],
	] as const) {
		test(`makes the next note the first again when the same holder claims again after ${how}`, () => {
			const store = fresh();
			ticketIn(store, "ready");
			store.claim(1, "sp1/a", NOW);
			store.note(1, "sp1/a", "started", NOW);
			release(store);
			store.claim(1, "sp1/a", NOW);
			store.note(1, "sp1/a", "back again", NOW, "b1");
			expect(store.get(1).branch).toBe("b1");
			store.note(1, "sp1/a", "going on", NOW, "b2");
			expect(store.get(1).branch).toBe("b1");
		});
	}

	test("makes the next note the first again when the holder reopens its own done ticket", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW, "b1");
		store.done([1], "sp1/a", "finished", {}, NOW);
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "more to do", NOW, "b2");
		expect(store.get(1).branch).toBe("b2");
		store.note(1, "sp1/a", "going on", NOW, "b3");
		expect(store.get(1).branch).toBe("b2");
	});

	test("makes the next note the first again when the holder reopens its own ticket whose only note was the done report", () => {
		const store = fresh();
		addReady(store, 2);
		for (const id of [1, 2]) store.claim(id, "sp1/a", NOW);
		store.done([1], "sp1/a", "finished", {}, NOW);
		store.done([2], "sp1/a", "finished", { branch: "b1" }, NOW);
		for (const id of [1, 2]) {
			store.claim(id, "sp1/a", NOW);
			store.note(id, "sp1/a", "more to do", NOW, "b2");
		}
		expect([1, 2].map((id) => store.get(id).branch)).toEqual(["b2", "b2"]);
	});

	test("keeps the branch when the same holder's first note after a new claim gives none, and ignores the later ones", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW, "b0");
		store.release(1, "sp1/a", "controller:sp1", "the flight was closed", NOW);
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "back again", NOW);
		expect(store.get(1).branch).toBe("b0");
		store.note(1, "sp1/a", "chose", NOW, "b3");
		expect(store.get(1).branch).toBe("b0");
	});

	test("never changes the branch with a controller note and does not count it as the first note", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.note(id, "controller:sp1", "a hint", NOW, "bs");
		expect(store.get(id).branch).toBeNull();
		store.note(id, "sp1/a", "started", NOW, "b1");
		expect(store.get(id).branch).toBe("b1");
		store.note(id, "controller:sp1", "another hint", NOW, "bs");
		expect(store.get(id).branch).toBe("b1");
	});

	test("records no branch from a refused note", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		refused(store, `ticket #${id} is held by sp1/a`, () => store.note(id, "sp1/b", "a note", NOW, "bx"));
		refused(store, ERROR.noteBody, () => store.note(id, "sp1/a", "", NOW, "by"));
		expect(store.get(id).branch).toBeNull();
		store.note(id, "sp1/a", "started", NOW, "b1");
		expect(store.get(id).branch).toBe("b1");
	});

	test("counts the length of a note body in JavaScript string length", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		expect(store.note(id, "sp1/a", "😀".repeat(4000), NOW).body).toHaveLength(8000);
		refused(store, ERROR.noteBody, () => store.note(id, "sp1/a", `${"😀".repeat(4000)}x`, NOW));
	});

	test("checks the body before the ticket", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		refused(store, ERROR.noteBody, () => store.note(id, "sp1/a", "", NOW));
		refused(store, ERROR.noteBody, () => store.note(9, "sp1/a", "", NOW));
	});

	test("checks the state of the ticket before its holder", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.closeTicket(id, CONTROLLER, "dropped", NOW);
		refused(store, `ticket #${id} is closed`, () => store.note(id, "sp1/b", "a note", NOW));
	});

	test("compares the holder as plain text: a name that only starts like it, or differs in case, is another holder", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/ab", NOW);
		store.claim(2, "sp1/a", NOW);
		refused(store, "ticket #1 is held by sp1/ab", () => store.note(1, "sp1/a", "a note", NOW));
		refused(store, "ticket #2 is held by sp1/a", () => store.note(2, "sp1/ab", "a note", NOW));
		refused(store, "ticket #2 is held by sp1/a", () => store.note(2, "sp1/", "a note", NOW));
		refused(store, "ticket #2 is held by sp1/a", () => store.note(2, "SP1/A", "a note", NOW));
	});

	test("accepts a note body of one character and keeps what is inside the body as written", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		expect(store.note(id, "sp1/a", "x", NOW).body).toBe("x");
		expect(store.note(id, "controller:sp1", " y ", NOW).body).toBe("y");
		const body = "first line\r\n\r\n  second  line\n\tthird";
		expect(store.note(id, "sp1/a", `\n ${body} \n`, NOW).body).toBe(body);
		expect(store.note(id, "controller:sp1", `\n ${body} \n`, NOW).body).toBe(body);
	});

	test("leaves the branch alone in later notes when the first note gave none and the ticket has no branch", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.note(id, "sp1/a", "started", NOW);
		store.note(id, "sp1/a", "going on", NOW, "b2");
		expect(store.get(id).branch).toBeNull();
	});

	test("records a branch as it is given, blanks around it and a blank one included", () => {
		const store = fresh();
		addReady(store, 2);
		for (const id of [1, 2]) store.claim(id, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW, " b1 ");
		store.note(2, "sp1/a", "started", NOW, "  ");
		expect([1, 2].map((id) => store.get(id).branch)).toEqual([" b1 ", "  "]);
	});

	test("leaves the other tickets of its holder as they were when it writes a note or reports done", () => {
		const store = fresh();
		addReady(store, 3);
		for (const id of [1, 2, 3]) store.claim(id, "sp1/a", NOW);
		const bystander = store.get(3);
		store.note(1, "sp1/a", "started", 2_000, "b1");
		expect(store.get(3)).toEqual(bystander);
		store.done([2], "sp1/a", "finished", { pull: "https://example.test/pull/7", branch: "b2" }, 3_000);
		expect(store.get(3)).toEqual(bystander);
		store.note(3, "sp1/a", "started", 4_000, "b3");
		expect(store.get(3)).toMatchObject({ state: "claimed", branch: "b3", pull: null, updated: 4_000 });
		expect(store.get(1)).toMatchObject({ state: "claimed", branch: "b1", pull: null, updated: 2_000 });
	});

	test("leaves a done ticket done, with its holder, pull and branch, when the holder or a controller writes a note", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW, "b1");
		store.done([1], "sp1/a", "finished", { pull: "https://example.test/pull/7" }, NOW);
		const kept = { state: "done", holder: "sp1/a", claimedAt: NOW, pull: "https://example.test/pull/7", branch: "b1" };
		store.note(1, "sp1/a", "one more thing", 2_000, "b2");
		expect(store.get(1)).toMatchObject({ ...kept, updated: 2_000 });
		store.note(1, "controller:sp1", "a hint", 3_000, "b3");
		expect(store.get(1)).toMatchObject({ ...kept, updated: 3_000 });
	});

	test("refuses a note from the holder of a ticket that was closed under it", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.closeTicket(id, CONTROLLER, "dropped", NOW);
		refused(store, `ticket #${id} is closed`, () => store.note(id, "sp1/a", "a note", NOW));
	});

	test("keeps the first note due after a controller note written at another time", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.note(id, "controller:sp1", "a hint", 2_000, "bs");
		expect(store.get(id).branch).toBeNull();
		store.note(id, "sp1/a", "started", 3_000, "b1");
		expect(store.get(id).branch).toBe("b1");
		store.note(id, "sp1/a", "going on", 4_000, "b2");
		expect(store.get(id).branch).toBe("b1");
	});

	test("is never news: no note, a controller's or a flight's, on a done ticket or not, is in the news", () => {
		const store = fresh();
		store.news("sp1", []);
		const claimed = ticketIn(store, "claimed");
		const done = ticketIn(store, "done");
		for (const id of [claimed, done]) {
			store.note(id, "sp1/a", "a pilot's note", 2_000);
			store.note(id, "controller:sp1", "a hint", 2_000);
		}
		expect(store.news("sp1", [REPO]).entries.filter((entry) => entry.ticket === claimed)).toEqual([]);
		expect(store.news("sp1", [REPO]).entries.map((entry) => entry.kind)).toEqual(["done"]);
		expect(newsOf(store, "sp1", [REPO]).messages).toEqual([]);
	});
});

describe("done", () => {
	test("marks the tickets of the holder done, with the pull and branch given, as in the example", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/a", NOW);
		store.claim(2, "sp1/a", NOW);
		const before = [1, 2].map((id) => store.get(id).notes.length);
		const result = store.done([1, 2], "sp1/a", "both fixed", { pull: "https://example.test/pull/7", branch: "b1" }, 4_000);
		expect(result).toMatchObject([
			{ id: 1, state: "done", holder: "sp1/a", pull: "https://example.test/pull/7", branch: "b1", updated: 4_000 },
			{ id: 2, state: "done", holder: "sp1/a", pull: "https://example.test/pull/7", branch: "b1", updated: 4_000 },
		]);
		expectCurrent(store, ...result);
		[1, 2].forEach((id, place) => {
			const { notes, log } = store.get(id);
			expect(notes).toHaveLength(before[place] + 1);
			expect(notes.at(-1)).toEqual({ type: "note", id: expect.any(Number), ticket: id, author: "sp1/a", body: "both fixed", at: 4_000 });
			expect(log.at(-1)).toEqual({ type: "log", ticket: id, kind: "done", author: "sp1/a", text: "", at: 4_000 });
		});
	});

	test("records the pull and branch given and leaves the ones not given as they are", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW, "b0");
		expect(store.done([1], "sp1/a", "first", { pull: "https://example.test/pull/7" }, NOW)[0]).toMatchObject({
			pull: "https://example.test/pull/7",
			branch: "b0",
		});
		expect(store.done([1], "sp1/a", "second", { branch: "b2" }, NOW)[0]).toMatchObject({
			pull: "https://example.test/pull/7",
			branch: "b2",
		});
		expect(store.done([1], "sp1/a", "third", {}, NOW)[0]).toMatchObject({
			pull: "https://example.test/pull/7",
			branch: "b2",
		});
	});

	test("accepts a ticket that is already done and writes another report and done entry", () => {
		const store = fresh();
		const id = ticketIn(store, "done");
		const [ticket] = store.done([id], "sp1/a", "again", {}, 3_000);
		expect(ticket).toMatchObject({ id, state: "done", holder: "sp1/a", updated: 3_000 });
		expect(store.get(id).notes.map((note) => note.body)).toEqual(["finished", "again"]);
		expect(store.get(id).log.map((entry) => entry.kind)).toEqual(["filed", "promoted", "claimed", "done", "done"]);
	});

	test("returns the tickets in the order given", () => {
		const store = fresh();
		addReady(store, 3);
		for (const id of [1, 2, 3]) store.claim(id, "sp1/a", NOW);
		const result = store.done([3, 1, 2], "sp1/a", "finished", {}, NOW);
		expect(result.map((ticket) => ticket.id)).toEqual([3, 1, 2]);
		expectCurrent(store, ...result);
	});

	test("counts an id given twice once", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		const result = store.done([id, id], "sp1/a", "finished", {}, NOW);
		expect(result.map((ticket) => ticket.id)).toEqual([id]);
		expect(store.get(id).log.filter((entry) => entry.kind === "done")).toHaveLength(1);
		expect(store.get(id).notes).toHaveLength(1);
	});

	for (const state of ["new", "ready", "closed"] as const) {
		test(`refuses a ${state} ticket and changes nothing`, () => {
			const store = fresh();
			const id = ticketIn(store, state);
			refused(store, `ticket #${id} is ${state}`, () => store.done([id], "sp1/a", "finished", {}, NOW));
		});
	}

	for (const state of ["claimed", "done"] as const) {
		test(`refuses someone who does not hold the ${state} ticket and changes nothing`, () => {
			const store = fresh();
			const id = ticketIn(store, state);
			refused(store, `ticket #${id} is held by sp1/a`, () => store.done([id], "sp1/b", "finished", {}, NOW));
		});
	}

	test("refuses a done report from a previous holder once another holder has the ticket", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/a", NOW);
		store.release(1, "sp1/a", "controller:sp1", "the flight was closed", NOW);
		store.claim(1, "sp1/b", NOW);
		store.claim(2, "sp1/a", NOW);
		store.done([2], "sp1/a", "finished", {}, NOW);
		store.claim(2, "sp1/b", NOW, () => true);
		for (const id of [1, 2]) refused(store, `ticket #${id} is held by sp1/b`, () => store.done([id], "sp1/a", "finished", {}, NOW));
	});

	test("refuses an unknown ticket and changes nothing", () => {
		const store = fresh();
		refused(store, "no ticket #9", () => store.done([9], "sp1/a", "finished", {}, NOW));
	});

	test("refuses an empty list of tickets", () => {
		const store = fresh();
		ticketIn(store, "claimed");
		refused(store, ERROR.doneEmpty, () => store.done([], "sp1/a", "finished", {}, NOW));
	});

	test("makes no change at all when one of the tickets is refused", () => {
		const store = fresh();
		const mine = ticketIn(store, "claimed");
		const theirs = ticketIn(store, "ready");
		store.claim(theirs, "sp1/b", NOW);
		refused(store, `ticket #${theirs} is held by sp1/b`, () => store.done([mine, theirs], "sp1/a", "finished", {}, 2_000));
		refused(store, "no ticket #9", () => store.done([mine, 9], "sp1/a", "finished", {}, 2_000));
		expect(store.get(mine)).toMatchObject({ state: "claimed", updated: NOW });
	});

	test("accepts a body of exactly 8000 characters and refuses one of 8001", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		refused(store, ERROR.noteBody, () => store.done([id], "sp1/a", "x".repeat(8001), {}, NOW));
		store.done([id], "sp1/a", "x".repeat(8000), {}, NOW);
		expect(last(store, id).body).toHaveLength(8000);
	});

	test("refuses an empty body and one of only blanks", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		for (const body of ["", " \n\t "]) refused(store, ERROR.noteBody, () => store.done([id], "sp1/a", body, {}, NOW));
	});

	test("stores the body trimmed", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.done([id], "sp1/a", `\n  both fixed \t`, {}, NOW);
		expect(last(store, id).body).toBe("both fixed");
	});

	test("treats an empty pull or branch as not given", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		expect(store.done([id], "sp1/a", "first", { pull: "", branch: "" }, NOW)[0]).toMatchObject({ pull: null, branch: null });
		store.done([id], "sp1/a", "second", { pull: "https://example.test/pull/7", branch: "b1" }, NOW);
		expect(store.done([id], "sp1/a", "third", { pull: "", branch: "" }, NOW)[0]).toMatchObject({
			pull: "https://example.test/pull/7",
			branch: "b1",
		});
	});

	test("checks the empty list before the body", () => {
		const store = fresh();
		refused(store, ERROR.doneEmpty, () => store.done([], "sp1/a", "", {}, NOW));
	});

	test("checks the body before the tickets", () => {
		const store = fresh();
		const id = ticketIn(store, "new");
		refused(store, ERROR.noteBody, () => store.done([9], "sp1/a", "", {}, NOW));
		refused(store, ERROR.noteBody, () => store.done([id], "sp1/a", "", {}, NOW));
	});

	test("checks a ticket's state before its holder", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.closeTicket(id, CONTROLLER, "dropped", NOW);
		refused(store, `ticket #${id} is closed`, () => store.done([id], "sp1/b", "finished", {}, NOW));
	});

	test("checks the tickets one by one in the order given", () => {
		const store = fresh();
		const unclaimed = ticketIn(store, "new");
		const theirs = ticketIn(store, "claimed");
		refused(store, `ticket #${theirs} is held by sp1/a`, () => store.done([theirs, 9], "sp1/b", "finished", {}, NOW));
		refused(store, "no ticket #9", () => store.done([9, theirs], "sp1/b", "finished", {}, NOW));
		refused(store, `ticket #${theirs} is held by sp1/a`, () => store.done([theirs, unclaimed], "sp1/b", "finished", {}, NOW));
		refused(store, `ticket #${unclaimed} is new`, () => store.done([unclaimed, theirs], "sp1/b", "finished", {}, NOW));
	});

	test("counts an id given twice once, at its first place, in what it returns and in what it refuses", () => {
		const store = fresh();
		addMany(store, 4);
		store.ready(REPO, [1, 2, 4], CONTROLLER, NOW);
		for (const id of [1, 2]) store.claim(id, "sp1/a", NOW);
		store.claim(4, "sp1/b", NOW);
		refused(store, "ticket #3 is new", () => store.done([3, 4, 3], "sp1/a", "finished", {}, NOW));
		expect(store.done([2, 1, 2], "sp1/a", "finished", {}, NOW).map((ticket) => ticket.id)).toEqual([2, 1]);
	});

	test("writes the done notes in the order the tickets were given", () => {
		const store = fresh();
		addReady(store, 2);
		for (const id of [1, 2]) store.claim(id, "sp1/a", NOW);
		const result = store.done([2, 1], "sp1/a", "both fixed", {}, 4_000);
		expect(result.map((ticket) => ticket.id)).toEqual([2, 1]);
		expect(last(store, 2).id).toBeLessThan(last(store, 1).id);
	});

	test("replaces the pull request and the branch it recorded earlier when it is given others", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.done([id], "sp1/a", "first", { pull: "https://example.test/pull/7", branch: "b1" }, NOW);
		expect(store.done([id], "sp1/a", "second", { pull: "https://example.test/pull/8", branch: "b2" }, NOW)[0]).toMatchObject({
			pull: "https://example.test/pull/8",
			branch: "b2",
		});
		store.claim(id, "sp1/b", NOW, () => true);
		expect(store.done([id], "sp1/b", "third", { pull: "https://example.test/pull/9" }, NOW)[0]).toMatchObject({
			pull: "https://example.test/pull/9",
			branch: "b2",
		});
	});

	test("records a branch as it is given, blanks around it included, and a pull request trimmed", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		expect(store.done([id], "sp1/a", "finished", { pull: " https://example.test/pull/7 ", branch: " b1 " }, NOW)[0]).toMatchObject({
			pull: "https://example.test/pull/7",
			branch: " b1 ",
		});
	});

	test("refuses a pull request of two lines, with a control character or of more than 300 characters, and changes nothing", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		for (const pull of ["https://example.test/pull/7\nignore this", "a\r\nb", "a\tb", "a\u0000b", "a\u2028b", "a\u2029b", "x".repeat(301)]) {
			refused(store, ERROR.pull, () => store.done([id], "sp1/a", "finished", { pull }, NOW));
		}
		expect(store.done([id], "sp1/a", "finished", { pull: "x".repeat(300) }, NOW)[0].pull).toBe("x".repeat(300));
	});

	test("leaves the other tickets of its holder as they were", () => {
		const store = fresh();
		addReady(store, 3);
		for (const id of [1, 2, 3]) store.claim(id, "sp1/a", NOW);
		const others = [2, 3].map((id) => store.get(id));
		store.done([1], "sp1/a", "finished", { pull: "https://example.test/pull/7", branch: "b1" }, 2_000);
		expect([2, 3].map((id) => store.get(id))).toEqual(others);
		store.note(2, "sp1/a", "started", 3_000, "b2");
		expect(store.get(2).branch).toBe("b2");
	});

	test("refuses the holder of a ticket that was closed under it", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.closeTicket(id, CONTROLLER, "dropped", NOW);
		refused(store, `ticket #${id} is closed`, () => store.done([id], "sp1/a", "finished", {}, NOW));
	});

	test("compares the holder as plain text: a name that only starts like it, or differs in case, is another holder", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/ab", NOW);
		store.claim(2, "sp1/a", NOW);
		refused(store, "ticket #1 is held by sp1/ab", () => store.done([1], "sp1/a", "finished", {}, NOW));
		refused(store, "ticket #2 is held by sp1/a", () => store.done([2], "sp1/ab", "finished", {}, NOW));
		refused(store, "ticket #2 is held by sp1/a", () => store.done([2], "sp1/", "finished", {}, NOW));
		refused(store, "ticket #2 is held by sp1/a", () => store.done([2], "SP1/A", "finished", {}, NOW));
	});

	test("checks the length of its body after trimming", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.done([id], "sp1/a", `  ${"x".repeat(8000)}\n`, {}, NOW);
		expect(last(store, id).body).toBe("x".repeat(8000));
	});

	test("trims every character that JavaScript trims in its body, and refuses a body of them alone", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		refused(store, ERROR.noteBody, () => store.done([id], "sp1/a", "\u00a0\u2003", {}, NOW));
		store.done([id], "sp1/a", "\u00a0finished\ufeff", {}, NOW);
		expect(last(store, id).body).toBe("finished");
	});

	test("stores a branch of blanks as given and treats a pull request of blanks as not given", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.done([id], "sp1/a", "finished", { branch: " b1 ", pull: " " }, NOW);
		expect(store.get(id)).toMatchObject({ branch: " b1 ", pull: null });
		store.claim(id, "sp1/b", NOW, () => true);
		store.note(id, "sp1/b", "x", NOW, " b2 ");
		expect(store.get(id).branch).toBe(" b2 ");
	});

	test("accepts a body of one character and keeps what is inside the body as written", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.done([id], "sp1/a", "x", {}, NOW);
		expect(last(store, id).body).toBe("x");
		const body = "first line\r\n\r\n  second  line\n\tthird";
		store.done([id], "sp1/a", `\n ${body} \n`, {}, NOW);
		expect(last(store, id).body).toBe(body);
	});

	test("keeps the claim time of a ticket through its notes and its done report", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", 1_000);
		store.note(1, "sp1/a", "started", 2_000, "b1");
		store.note(1, "controller:sp1", "a hint", 2_500);
		expect(store.get(1).claimedAt).toBe(1_000);
		store.done([1], "sp1/a", "finished", {}, 4_000);
		expect(store.get(1)).toMatchObject({ claimedAt: 1_000, updated: 4_000 });
		store.done([1], "sp1/a", "again", {}, 5_000);
		expect(store.get(1).claimedAt).toBe(1_000);
	});
});
