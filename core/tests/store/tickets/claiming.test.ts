import { describe, expect, test, afterEach } from "bun:test";
import type { Tickets } from "../../../store/tickets/types.ts";
import { add, addMany, cleanup, CONTROLLER, ERROR, expectCurrent, failOn, fresh, lastLog, NOW, open, OTHER, PULL, queue, refused, REPO, scratch, snapshot, STATES, ticketIn, unrank } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

describe("claim", () => {
	test("claims a ready ticket for the holder at the given time and returns it", () => {
		const store = fresh();
		const id = ticketIn(store, "ready");
		const { notes, log } = store.get(id);
		const ticket = store.claim(id, "sp1/a", 2_000);
		expect(ticket).toMatchObject({ id, state: "claimed", holder: "sp1/a", claimedAt: 2_000, rank: 1, branch: null, pull: null, updated: 2_000 });
		expectCurrent(store, ticket);
		expect(store.get(id).notes).toEqual(notes);
		expect(store.get(id).log).toEqual([...log, { type: "log", ticket: id, kind: "claimed", author: "sp1/a", text: "", at: 2_000 }]);
	});

	test("refuses a new ticket, whoever asks and whatever the predicate says", () => {
		const store = fresh();
		const id = ticketIn(store, "new");
		refused(store, `ticket #${id} is new`, () => store.claim(id, "sp1/a", 2_000));
		refused(store, `ticket #${id} is new`, () => store.claim(id, "sp1/a", 2_000, () => true));
	});

	test("refuses a closed ticket as closed, whether it kept a holder or not, and whatever the predicate says", () => {
		const store = fresh();
		const never = ticketIn(store, "closed");
		const held = ticketIn(store, "claimed");
		store.closeTicket(held, CONTROLLER, "merged", NOW);
		for (const id of [never, held]) {
			for (const holder of ["sp1/a", "sp1/b"]) {
				refused(store, `ticket #${id} is closed`, () => store.claim(id, holder, 2_000));
				refused(store, `ticket #${id} is closed`, () => store.claim(id, holder, 2_000, () => true));
			}
		}
	});

	test("refuses an unknown ticket", () => {
		const store = fresh();
		refused(store, "no ticket #9", () => store.claim(9, "sp1/a", NOW));
	});

	for (const [state, words] of [
		["claimed", "is held by"],
		["done", "was reported done by"],
	] as const) {
		test(`refuses a ${state} ticket of another session without a predicate or when it says no, and asks it only about the holder`, () => {
			const store = fresh();
			const id = ticketIn(store, state);
			const asked: string[] = [];
			refused(store, `ticket #${id} ${words} sp1/a`, () => store.claim(id, "sp1/b", 2_000));
			refused(store, `ticket #${id} ${words} sp1/a`, () =>
				store.claim(id, "sp1/b", 2_000, (current) => {
					asked.push(current);
					return false;
				}),
			);
			expect(new Set(asked)).toEqual(new Set(["sp1/a"]));
		});

		test(`refuses a ${state} ticket to another terminal of the holder's flight unless the predicate says yes`, () => {
			const store = fresh();
			const id = ticketIn(store, "ready");
			store.claim(id, "sp1/a@t1", NOW);
			if (state === "done") store.done([id], "sp1/a@t1", "finished", {}, NOW);
			refused(store, `ticket #${id} ${words} sp1/a@t1`, () => store.claim(id, "sp1/a@t2", 2_000));
			expect(store.claim(id, "sp1/a@t2", 2_000, () => true)).toMatchObject({ state: "claimed", holder: "sp1/a@t2" });
		});

		test(`takes a ${state} ticket of another session when the predicate says yes, keeping its rank, branch, pull and notes`, () => {
			const store = fresh();
			addMany(store, 2);
			store.ready(REPO, [1, 2], CONTROLLER, NOW);
			store.claim(2, "sp1/a", NOW);
			store.note(2, "sp1/a", "started", NOW, "b1");
			if (state === "done") store.done([2], "sp1/a", "finished", { pull: PULL }, NOW);
			const { notes, log } = store.get(2);
			const asked: string[] = [];
			const ticket = store.claim(2, "sp1/b", 9_000, (current) => {
				asked.push(current);
				return true;
			});
			expect(asked).toEqual(["sp1/a"]);
			expect(ticket).toMatchObject({
				state: "claimed",
				holder: "sp1/b",
				claimedAt: 9_000,
				updated: 9_000,
				rank: 2,
				branch: "b1",
				pull: state === "done" ? PULL : null,
			});
			expectCurrent(store, ticket);
			expect(store.get(2).notes).toEqual(notes);
			expect(store.get(2).log).toEqual([...log, { type: "log", ticket: 2, kind: "claimed", author: "sp1/b", text: "", at: 9_000 }]);
		});

		test(`makes the first note of the taker's claim of a ${state} ticket record the branch again`, () => {
			const store = fresh();
			const id = ticketIn(store, "ready");
			store.claim(id, "sp1/a", NOW);
			store.note(id, "sp1/a", "started", NOW, "b1");
			if (state === "done") store.done([id], "sp1/a", "finished", {}, NOW);
			store.claim(id, "sp1/b", 2_000, () => true);
			store.note(id, "sp1/b", "carrying on", 3_000, "b2");
			store.note(id, "sp1/b", "more", 4_000, "b3");
			expect(store.get(id).branch).toBe("b2");
		});
	}

	for (const [state, words] of [
		["claimed", "is held by"],
		["done", "was reported done by"],
	] as const) {
		for (const [back, kind] of [
			[false, "given"],
			[true, "sent back"],
		] as const) {
			test(`takes a ${state} ticket of another session, with no callback, once its newest entry is ${kind} to the claimer`, () => {
				const store = fresh();
				const id = ticketIn(store, state);
				refused(store, `ticket #${id} ${words} sp1/a`, () => store.claim(id, "sp2/b@t1", 2_000));
				store.give(id, "sp2/b@t1", back, "", 2_500, "sp1/a");
				const ticket = store.claim(id, "sp2/b@t1", 3_000);
				expect(ticket).toMatchObject({ state: "claimed", holder: "sp2/b@t1", claimedAt: 3_000, updated: 3_000, rank: 1 });
				expectCurrent(store, ticket);
				expect(lastLog(store, id)).toEqual({ type: "log", ticket: id, kind: "claimed", author: "sp2/b@t1", text: "", at: 3_000 });
			});
		}
	}

	test("still takes a ticket given to the claimer when a controller's note follows, as a note is no log entry", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.give(id, "sp2/b@t1", false, "", 2_000, "sp1/a");
		store.note(id, CONTROLLER, "a word for the pilot", 3_000);
		expect(store.claim(id, "sp2/b@t1", 4_000)).toMatchObject({ state: "claimed", holder: "sp2/b@t1" });
	});

	test("refuses a ticket given to another session than the claimer", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.give(id, "sp1/c@t1", false, "", 2_000, "sp1/a");
		refused(store, `ticket #${id} is held by sp1/a`, () => store.claim(id, "sp2/b@t1", 3_000));
	});

	test("refuses the claimer once a later entry is the newest: another claim, a done report, or a release and another claim", () => {
		const later: Record<string, [(store: Tickets, id: number) => void, string]> = {
			claimed: [(store, id) => void store.claim(id, "sp1/c@t1", 3_000, () => true), "is held by"],
			done: [
				(store, id) => {
					store.claim(id, "sp1/c@t1", 3_000, () => true);
					store.done([id], "sp1/c@t1", "finished", {}, 4_000);
				},
				"was reported done by",
			],
			released: [
				(store, id) => {
					store.release(id, "sp1/a", CONTROLLER, "stop", 3_000);
					store.claim(id, "sp1/c@t1", 4_000);
				},
				"is held by",
			],
		};
		for (const [run, words] of Object.values(later)) {
			const store = fresh();
			const id = ticketIn(store, "claimed");
			store.give(id, "sp2/b@t1", false, "", 2_000, "sp1/a");
			run(store, id);
			refused(store, `ticket #${id} ${words} sp1/c@t1`, () => store.claim(id, "sp2/b@t1", 5_000));
		}
	});

	test("takes the newest entry by write order, whatever its time: a hand-over written after a claim wins, and so does a claim written after a hand-over", () => {
		const giftLast = fresh();
		const first = ticketIn(giftLast, "claimed");
		giftLast.claim(first, "sp1/c@t1", 3_000, () => true);
		giftLast.give(first, "sp2/b@t1", false, "", 2_000, "sp1/c@t1");
		expect(giftLast.claim(first, "sp2/b@t1", 4_000)).toMatchObject({ state: "claimed", holder: "sp2/b@t1" });

		const claimLast = fresh();
		const second = ticketIn(claimLast, "claimed");
		claimLast.give(second, "sp2/b@t1", false, "", 3_000, "sp1/a");
		claimLast.claim(second, "sp1/c@t1", 2_000, () => true);
		refused(claimLast, `ticket #${second} is held by sp1/c@t1`, () => claimLast.claim(second, "sp2/b@t1", 4_000));

		const tieGiftFirst = fresh();
		const third = ticketIn(tieGiftFirst, "claimed");
		tieGiftFirst.give(third, "sp2/b@t1", false, "", 2_000, "sp1/a");
		tieGiftFirst.claim(third, "sp1/c@t1", 2_000, () => true);
		refused(tieGiftFirst, `ticket #${third} is held by sp1/c@t1`, () => tieGiftFirst.claim(third, "sp2/b@t1", 4_000));

		const tieClaimFirst = fresh();
		const fourth = ticketIn(tieClaimFirst, "claimed");
		tieClaimFirst.claim(fourth, "sp1/c@t1", 2_000, () => true);
		tieClaimFirst.give(fourth, "sp2/b@t1", false, "", 2_000, "sp1/c@t1");
		expect(tieClaimFirst.claim(fourth, "sp2/b@t1", 4_000)).toMatchObject({ state: "claimed", holder: "sp2/b@t1" });
	});

	test("claims a done ticket again for the session that reported it, without a predicate, keeping its rank, branch and pull", () => {
		const store = fresh();
		const id = ticketIn(store, "ready");
		store.claim(id, "sp1/a", NOW);
		store.note(id, "sp1/a", "started", NOW, "b1");
		store.done([id], "sp1/a", "finished", { pull: PULL }, NOW);
		const notes = store.get(id).notes;
		const ticket = store.claim(id, "sp1/a", 5_000, () => {
			throw new Error("a holder is not asked about itself");
		});
		expect(ticket).toMatchObject({ state: "claimed", holder: "sp1/a", claimedAt: 5_000, updated: 5_000, rank: 1, pull: PULL, branch: "b1" });
		expectCurrent(store, ticket);
		expect(store.get(id).notes).toEqual(notes);
		expect(store.get(id).log.map(({ kind }) => kind)).toEqual(["filed", "promoted", "claimed", "done", "claimed"]);
		expect(lastLog(store, id)).toEqual({ type: "log", ticket: id, kind: "claimed", author: "sp1/a", text: "", at: 5_000 });
	});

	test("returns a ticket the caller holds as it is and writes nothing, so its claim time and first note stay", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.note(id, "sp1/a", "started", 1_500, "b1");
		const before = snapshot(store);
		const ticket = store.claim(id, "sp1/a", 9_000, () => {
			throw new Error("a holder is not asked about itself");
		});
		expect(ticket).toMatchObject({ state: "claimed", holder: "sp1/a", claimedAt: NOW, updated: 1_500, branch: "b1" });
		expect(snapshot(store)).toEqual(before);
		store.note(id, "sp1/a", "more", 9_500, "other");
		expect(store.get(id).branch).toBe("b1");
	});

	test("lets a holder hold two tickets", () => {
		const store = fresh();
		addMany(store, 2);
		store.ready(REPO, [1, 2], CONTROLLER, NOW);
		store.claim(1, "sp1/a", NOW);
		store.claim(2, "sp1/a", NOW);
		expect(store.list([REPO], ["claimed"]).map(({ id, holder }) => [id, holder])).toEqual([
			[1, "sp1/a"],
			[2, "sp1/a"],
		]);
	});

	test("keeps the rank of a done ticket it takes, so the ticket is back in its place once released", () => {
		const store = fresh();
		addMany(store, 3);
		store.ready(REPO, [1, 2, 3], CONTROLLER, NOW);
		store.claim(2, "sp1/a", NOW);
		store.done([2], "sp1/a", "finished", {}, NOW);
		expect(store.claim(2, "sp1/b", 2_000, () => true).rank).toBe(2);
		store.release(2, "sp1/b", "controller:sp1", "stopped", 3_000);
		expect(queue(store)).toEqual([
			[1, 1],
			[2, 2],
			[3, 3],
		]);
	});

	test("never writes a sent back entry", () => {
		const store = fresh();
		const id = ticketIn(store, "done");
		store.claim(id, "sp1/a", 2_000);
		store.done([id], "sp1/a", "again", {}, 3_000);
		store.claim(id, "sp1/a@t2", 4_000, () => true);
		expect(store.get(id).log.map(({ kind }) => kind)).not.toContain("sent back");
	});

	test("changes no other ticket of the holder, its done ones included", () => {
		const store = fresh();
		addMany(store, 3);
		store.ready(REPO, [1, 2, 3], CONTROLLER, NOW);
		store.claim(1, "sp1/a", 2_000);
		store.claim(2, "sp1/a", 3_000);
		store.done([2], "sp1/a", "finished", {}, 3_500);
		const before = [1, 2].map((id) => store.get(id));
		store.claim(3, "sp1/a", 4_000);
		expect([1, 2].map((id) => store.get(id))).toEqual(before);
	});

	test("leaves the first note of a claim still due as it was when it refuses a claim", () => {
		const store = fresh();
		const claimed = ticketIn(store, "claimed");
		store.note(claimed, "sp1/a", "started", NOW, "b1");
		const finished = ticketIn(store, "done");
		store.note(finished, "sp1/a", "more", NOW, "b2");
		refused(store, `ticket #${claimed} is held by sp1/a`, () => store.claim(claimed, "sp1/b", 2_000));
		refused(store, `ticket #${finished} was reported done by sp1/a`, () => store.claim(finished, "sp1/b", 2_000));
		store.note(claimed, "sp1/a", "again", 3_000, "other");
		store.note(finished, "sp1/a", "again", 3_000, "other");
		expect([claimed, finished].map((id) => store.get(id).branch)).toEqual(["b1", null]);
	});
});

describe("give", () => {
	for (const [back, kind] of [
		[false, "given"],
		[true, "sent back"],
	] as const) {
		test(`writes a ${kind} entry by the session it is given to with the text trimmed, and nothing else`, () => {
			const store = fresh();
			const id = ticketIn(store, "ready");
			const before = store.get(id);
			const answer = store.give(id, "sp1/a@t1", back, "  start with the tests \n", 2_000, null);
			expect(answer.recorded).toBe(true);
			expectCurrent(store, answer.ticket);
			expect(store.get(id)).toEqual({
				...before,
				log: [...before.log, { type: "log", ticket: id, kind, author: "sp1/a@t1", text: "start with the tests", at: 2_000 }],
			});
		});

		test(`writes a ${kind} entry with no text when none is given`, () => {
			const store = fresh();
			const id = ticketIn(store, "ready");
			store.give(id, "sp1/a@t1", back, "  ", 2_000, null);
			expect(lastLog(store, id)).toEqual({ type: "log", ticket: id, kind, author: "sp1/a@t1", text: "", at: 2_000 });
		});
	}

	test("changes nothing but the log of a ticket that is not closed, in any state", () => {
		for (const state of STATES.filter((state) => state !== "closed")) {
			const store = fresh();
			const id = ticketIn(store, state);
			const { log, ...rest } = store.get(id);
			expect(store.give(id, "sp1/b@t2", false, "a text", 2_000, rest.holder).recorded).toBe(true);
			const { log: after, ...restAfter } = store.get(id);
			expect(restAfter).toEqual(rest);
			expect(after).toHaveLength(log.length + 1);
		}
	});

	test("writes nothing and answers the ticket as it is for a closed ticket, whatever holder was seen", () => {
		const store = fresh();
		const never = ticketIn(store, "closed");
		const held = ticketIn(store, "claimed");
		store.closeTicket(held, CONTROLLER, "merged", NOW);
		for (const id of [never, held]) {
			for (const seen of [null, "sp1/a"]) {
				const before = snapshot(store);
				const answer = store.give(id, "sp1/a", false, "again", 2_000, seen);
				expect(answer.recorded).toBe(false);
				expect(answer.ticket).toMatchObject({ id, state: "closed" });
				expectCurrent(store, answer.ticket);
				expect(snapshot(store)).toEqual(before);
			}
		}
	});

	test("writes for a ticket nobody holds, its holder itself, or a session of its holder's flight, whatever holder was seen", () => {
		for (const [state, to] of [
			["new", "sp1/a@t1"],
			["ready", "sp1/a@t1"],
			["claimed", "sp1/a@t1"],
			["claimed", "sp1/a@t2"],
			["done", "sp1/a@t1"],
			["done", "sp1/a@t2"],
		] as const) {
			for (const seen of [null, "sp1/z@t1"]) {
				const store = fresh();
				const id = ticketIn(store, "new");
				if (state !== "new") store.ready(REPO, [id], CONTROLLER, NOW);
				if (state === "claimed" || state === "done") store.claim(id, "sp1/a@t1", NOW);
				if (state === "done") store.done([id], "sp1/a@t1", "finished", {}, NOW);
				const answer = store.give(id, to, false, "go", 2_000, seen);
				expect(answer.recorded).toBe(true);
				expect(lastLog(store, id)).toEqual({ type: "log", ticket: id, kind: "given", author: to, text: "go", at: 2_000 });
			}
		}
	});

	for (const state of ["claimed", "done"] as const) {
		test(`writes nothing for a ${state} ticket of another flight unless its holder is the one seen`, () => {
			const store = fresh();
			const id = ticketIn(store, state);
			const before = snapshot(store);
			for (const seen of [null, "sp1/z"]) {
				const answer = store.give(id, "sp1/b@t2", false, "go", 2_000, seen);
				expect(answer.recorded).toBe(false);
				expect(answer.ticket).toMatchObject({ id, state, holder: "sp1/a" });
				expect(snapshot(store)).toEqual(before);
			}
			expect(store.give(id, "sp1/b@t2", false, "go", 2_000, "sp1/a").recorded).toBe(true);
			expect(lastLog(store, id)).toEqual({ type: "log", ticket: id, kind: "given", author: "sp1/b@t2", text: "go", at: 2_000 });
		});
	}

	test("writes nothing when the holder is not the one seen, even a holder that a take would allow the receiver to take from", () => {
		const store = fresh();
		const id = ticketIn(store, "ready");
		store.claim(id, "sp1/c@t1", NOW);
		const before = snapshot(store);
		expect(store.give(id, "sp1/b@t2", false, "go", 2_000, null).recorded).toBe(false);
		expect(store.give(id, "sp1/b@t2", false, "go", 2_000, "sp1/a").recorded).toBe(false);
		expect(snapshot(store)).toEqual(before);
		store.letGo(id, "sp1/c@t1", "pausing", undefined, 3_000);
		store.claim(id, "sp1/d@t1", 4_000);
		expect(store.give(id, "sp1/b@t2", false, "go", 5_000, "sp1/c@t1").recorded).toBe(false);
		expect(lastLog(store, id)).toMatchObject({ kind: "claimed", author: "sp1/d@t1" });
	});

	test("does not take a flight whose name only starts like the holder's for the same flight", () => {
		const store = fresh();
		const id = ticketIn(store, "ready");
		store.claim(id, "sp1/ab@t1", NOW);
		expect(store.give(id, "sp1/a@t2", false, "go", 2_000, null).recorded).toBe(false);
		expect(lastLog(store, id)).toMatchObject({ kind: "claimed" });
	});

	test("refuses an unknown ticket", () => {
		const store = fresh();
		refused(store, "no ticket #9", () => store.give(9, "sp1/a@t1", false, "", NOW, null));
	});
});

describe("letGo", () => {
	test("puts a claimed ticket back in the queue in its place, keeping its branch and recording the reason with it", () => {
		const store = fresh();
		addMany(store, 3);
		store.ready(REPO, [1, 2, 3], CONTROLLER, NOW);
		store.claim(2, "sp1/a", NOW);
		store.note(2, "sp1/a", "started", NOW, "b1");
		const notes = store.get(2).notes;
		const ticket = store.letGo(2, "sp1/a", "  pausing  ", "elsewhere", 2_000);
		expect(ticket).toMatchObject({ id: 2, state: "ready", holder: null, claimedAt: null, rank: 2, branch: "b1", updated: 2_000 });
		expectCurrent(store, ticket);
		expect(store.get(2).notes).toEqual(notes);
		expect(lastLog(store, 2)).toEqual({ type: "log", ticket: 2, kind: "let go", author: "sp1/a", text: "pausing; branch b1", at: 2_000 });
		expect(queue(store)).toEqual([
			[1, 1],
			[2, 2],
			[3, 3],
		]);
	});

	test("records the branch it is given when the ticket names none, and none when it has none to give", () => {
		const store = fresh();
		const [first, second] = [ticketIn(store, "claimed"), ticketIn(store, "claimed")];
		expect(store.letGo(first, "sp1/a", "pausing", "b9", 2_000)).toMatchObject({ state: "ready", branch: "b9" });
		expect(lastLog(store, first)).toMatchObject({ kind: "let go", text: "pausing; branch b9" });
		expect(store.letGo(second, "sp1/a", "pausing", undefined, 2_000)).toMatchObject({ state: "ready", branch: null });
		expect(lastLog(store, second)).toMatchObject({ kind: "let go", text: "pausing" });
	});

	test("a branch the pilot named replaces the ticket's own at any later note and at a release, and an ordinary later note or release leaves it", () => {
		const store = fresh();
		const [noted, released] = [ticketIn(store, "claimed"), ticketIn(store, "claimed")];
		store.note(noted, "sp1/a", "first", 1_000, "folder");
		store.note(noted, "sp1/a", "later", 1_100, "other");
		expect(store.get(noted).branch).toBe("folder");
		store.note(noted, "sp1/a", "moved", 1_200, "second", true);
		expect(store.get(noted).branch).toBe("second");
		store.note(noted, "sp1/a", "again", 1_300, "folder");
		expect(store.get(noted).branch).toBe("second");
		store.note(released, "sp1/a", "first", 1_000, "folder");
		expect(store.letGo(released, "sp1/a", "pausing", "other", 2_000)).toMatchObject({ branch: "folder" });
		store.claim(released, "sp1/a", 2_100);
		expect(store.letGo(released, "sp1/a", "pausing", "second", 2_200, true)).toMatchObject({ branch: "second" });
		expect(lastLog(store, released)).toMatchObject({ kind: "let go", text: "pausing; branch second" });
	});

	test("puts a done ticket back in the queue, keeping its pull and branch", () => {
		const store = fresh();
		const id = ticketIn(store, "ready");
		store.claim(id, "sp1/a", NOW);
		store.done([id], "sp1/a", "finished", { pull: PULL, branch: "b1" }, NOW);
		const ticket = store.letGo(id, "sp1/a", "not mine to finish", "other", 2_000);
		expect(ticket).toMatchObject({ state: "ready", holder: null, claimedAt: null, rank: 1, pull: PULL, branch: "b1" });
		expectCurrent(store, ticket);
		expect(lastLog(store, id)).toMatchObject({ kind: "let go", author: "sp1/a", text: "not mine to finish; branch b1" });
	});

	test("ranks a ticket without a rank after the ready tickets of its place", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 3);
		store.ready(REPO, [1, 2], CONTROLLER, NOW);
		store.claim(1, "sp1/a", NOW);
		unrank(file, 1);
		expect(store.letGo(1, "sp1/a", "pausing", undefined, 2_000).rank).toBe(3);
	});

	test("lets the next session claim the ticket it let go", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.letGo(id, "sp1/a", "pausing", "b1", 2_000);
		expect(store.claim(id, "sp1/b", 3_000)).toMatchObject({ state: "claimed", holder: "sp1/b", branch: "b1" });
	});

	test("refuses a reason of no characters after trimming before anything else, even for a ticket it could not let go", () => {
		const store = fresh();
		const id = ticketIn(store, "ready");
		refused(store, ERROR.letGoReason, () => store.letGo(id, "sp1/a", "  \n", undefined, 2_000));
		refused(store, ERROR.letGoReason, () => store.letGo(9, "sp1/a", "", undefined, 2_000));
	});

	test("accepts a reason of 8000 characters after trimming and refuses one of 8001, before anything else", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		refused(store, ERROR.letGoReason, () => store.letGo(id, "sp1/a", "r".repeat(8001), undefined, 2_000));
		refused(store, ERROR.letGoReason, () => store.letGo(9, "sp1/a", ` ${"r".repeat(8001)} `, undefined, 2_000));
		expect(store.letGo(id, "sp1/a", `  ${"r".repeat(8000)}\n`, undefined, 2_000)).toMatchObject({ state: "ready", holder: null });
		expect(lastLog(store, id).text).toBe("r".repeat(8000));
	});

	test("refuses a ticket that is neither claimed nor done", () => {
		const store = fresh();
		for (const state of ["new", "ready", "closed"] as const) {
			const id = ticketIn(store, state);
			refused(store, `ticket #${id} is ${state}`, () => store.letGo(id, "sp1/a", "pausing", undefined, 2_000));
		}
	});

	test("refuses a claimed or done ticket a session of another flight holds, naming the holder", () => {
		const store = fresh();
		for (const state of ["claimed", "done"] as const) {
			const id = ticketIn(store, state);
			refused(store, `ticket #${id} is held by sp1/a`, () => store.letGo(id, "sp1/b@t1", "pausing", undefined, 2_000));
		}
	});

	for (const state of ["claimed", "done"] as const) {
		test(`lets any session of the holder's flight let go a ${state} ticket, naming itself, and no other flight`, () => {
			const store = fresh();
			const id = ticketIn(store, "ready");
			store.claim(id, "sp1/a@t1", NOW);
			if (state === "done") store.done([id], "sp1/a@t1", "finished", {}, NOW);
			for (const other of ["sp1/ab@t2", "sp1/b@t2", "sp2/a@t2"]) {
				refused(store, `ticket #${id} is held by sp1/a@t1`, () => store.letGo(id, other, "pausing", undefined, 2_000));
			}
			expect(store.letGo(id, "sp1/a@t2", "pausing", "b1", 3_000)).toMatchObject({ state: "ready", holder: null, branch: "b1" });
			expect(lastLog(store, id)).toEqual({ type: "log", ticket: id, kind: "let go", author: "sp1/a@t2", text: "pausing; branch b1", at: 3_000 });
		});
	}

	test("does not take a flight whose name starts like the holder's for the same flight", () => {
		const store = fresh();
		const id = ticketIn(store, "ready");
		store.claim(id, "sp1/ab@t1", NOW);
		refused(store, `ticket #${id} is held by sp1/ab@t1`, () => store.letGo(id, "sp1/a@t2", "pausing", undefined, 2_000));
	});

	test("refuses an unknown ticket", () => {
		const store = fresh();
		refused(store, "no ticket #9", () => store.letGo(9, "sp1/a", "pausing", undefined, NOW));
	});
});

describe("assigned", () => {
	test("lists the open tickets not claimed whose newest log entry gives them to the session, by ticket", () => {
		const store = fresh();
		const [first, , third, fourth] = [ticketIn(store, "ready"), ticketIn(store, "ready"), ticketIn(store, "ready"), ticketIn(store, "ready")];
		store.give(third, "sp1/a@t1", false, "", 2_000, null);
		store.give(first, "sp1/a@t1", true, "again", 3_000, null);
		store.give(fourth, "sp1/c@t3", false, "", 3_000, null);
		expect(store.assigned("sp1/a@t1")).toEqual([first, third]);
		expect(store.assigned("sp1/c@t3")).toEqual([fourth]);
		expect(store.assigned("sp1/a@t2")).toEqual([]);
		expect(store.assigned("sp1/b@t2")).toEqual([]);
	});

	test("lists tickets of every place", () => {
		const store = fresh();
		const mine = ticketIn(store, "ready");
		const theirs = add(store, OTHER).id;
		store.ready(OTHER.repo, [theirs], CONTROLLER, NOW);
		store.give(mine, "sp1/a@t1", false, "", 2_000, null);
		store.give(theirs, "sp1/a@t1", false, "", 2_000, null);
		expect(store.assigned("sp1/a@t1")).toEqual([mine, theirs]);
	});

	test("names only the session of the newest entry when a ticket was given twice", () => {
		const store = fresh();
		const id = ticketIn(store, "ready");
		store.give(id, "sp1/a@t1", false, "", 2_000, null);
		store.give(id, "sp1/b@t2", false, "", 3_000, null);
		expect(store.assigned("sp1/a@t1")).toEqual([]);
		expect(store.assigned("sp1/b@t2")).toEqual([id]);
	});

	test("drops a ticket once a later entry follows: a claim, a release, a let go, a done report or a close", () => {
		const later: Record<string, (store: Tickets, id: number) => unknown> = {
			claimed: (store, id) => store.claim(id, "sp1/a@t1", 3_000),
			released: (store, id) => {
				store.claim(id, "sp1/a@t1", 3_000);
				store.release(id, "sp1/a@t1", CONTROLLER, "stopped", 3_500);
			},
			"let go": (store, id) => {
				store.claim(id, "sp1/a@t1", 3_000);
				store.letGo(id, "sp1/a@t1", "pausing", undefined, 3_500);
			},
			done: (store, id) => {
				store.claim(id, "sp1/a@t1", 3_000);
				store.done([id], "sp1/a@t1", "finished", {}, 3_500);
			},
			closed: (store, id) => store.closeTicket(id, CONTROLLER, "dropped", 3_000),
		};
		for (const run of Object.values(later)) {
			const store = fresh();
			const id = ticketIn(store, "ready");
			store.give(id, "sp1/a@t1", false, "", 2_000, null);
			expect(store.assigned("sp1/a@t1")).toEqual([id]);
			run(store, id);
			expect(store.assigned("sp1/a@t1")).toEqual([]);
		}
	});

	test("drops a new ticket that was promoted after it was given", () => {
		const store = fresh();
		const id = ticketIn(store, "new");
		store.give(id, "sp1/a@t1", false, "", 2_000, null);
		expect(store.assigned("sp1/a@t1")).toEqual([id]);
		store.ready(REPO, [id], CONTROLLER, 3_000);
		expect(store.assigned("sp1/a@t1")).toEqual([]);
	});

	test("keeps a ticket assigned when only a note follows, and lists it again when given again", () => {
		const store = fresh();
		const id = ticketIn(store, "ready");
		store.give(id, "sp1/a@t1", false, "", 2_000, null);
		store.note(id, CONTROLLER, "a word for the pilot", 3_000);
		expect(store.assigned("sp1/a@t1")).toEqual([id]);
		store.claim(id, "sp1/a@t1", 4_000);
		store.letGo(id, "sp1/a@t1", "pausing", undefined, 5_000);
		expect(store.assigned("sp1/a@t1")).toEqual([]);
		store.give(id, "sp1/b@t2", false, "", 6_000, null);
		expect(store.assigned("sp1/b@t2")).toEqual([id]);
	});

	test("leaves out a ticket the session claimed, and lists a done ticket given to another session", () => {
		const store = fresh();
		const claimed = ticketIn(store, "ready");
		const finished = ticketIn(store, "done");
		store.give(claimed, "sp1/a@t1", false, "", 2_000, null);
		store.give(finished, "sp2/b@t1", false, "", 2_000, "sp1/a");
		store.claim(claimed, "sp1/a@t1", 3_000);
		expect(store.assigned("sp1/a@t1")).toEqual([]);
		expect(store.assigned("sp2/b@t1")).toEqual([finished]);
	});

	test("leaves out a closed ticket even when its newest entry gives it to a session", () => {
		const file = scratch();
		const store = open(file);
		const listed = ticketIn(store, "ready");
		const closed = ticketIn(store, "closed");
		store.give(listed, "sp1/a@t1", false, "", 2_000, null);
		failOn(file, `INSERT INTO log (ticket, kind, author, text, at) VALUES (${closed}, 'given', 'sp1/a@t1', '', 9000)`);
		expect(store.get(closed).log.at(-1)).toMatchObject({ kind: "given" });
		expect(store.assigned("sp1/a@t1")).toEqual([listed]);
	});

	test("takes the newest entry by write order, whatever the times, and list shows the same latest", () => {
		const store = fresh();
		const tied = ticketIn(store, "ready");
		const disagreeing = ticketIn(store, "ready");
		store.give(tied, "sp1/a@t1", false, "", 2_000, null);
		store.give(tied, "sp1/b@t2", false, "", 2_000, null);
		store.give(disagreeing, "sp1/b@t2", false, "", 3_000, null);
		store.give(disagreeing, "sp1/a@t1", false, "", 2_500, null);
		expect(store.assigned("sp1/a@t1")).toEqual([disagreeing]);
		expect(store.assigned("sp1/b@t2")).toEqual([tied]);
		expect([store.handedTo(tied), store.handedTo(disagreeing)]).toEqual(["sp1/b@t2", "sp1/a@t1"]);
		expect(
			store
				.list([REPO])
				.map(({ id, latest }) => [id, latest.author])
				.sort(([a], [b]) => (a as number) - (b as number)),
		).toEqual([
			[tied, "sp1/b@t2"],
			[disagreeing, "sp1/a@t1"],
		]);
	});

	test("drops a ticket claimed after it was given, though the claim has the earlier time", () => {
		const store = fresh();
		const id = ticketIn(store, "ready");
		store.give(id, "sp1/a@t1", false, "", 3_000, null);
		store.claim(id, "sp1/a@t1", 2_000);
		store.letGo(id, "sp1/a@t1", "pausing", undefined, 1_000);
		expect(store.assigned("sp1/a@t1")).toEqual([]);
		expect(store.handedTo(id)).toBeNull();
	});
});
