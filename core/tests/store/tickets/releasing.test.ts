import { describe, expect, test, afterEach } from "bun:test";
import { CLOSE_REASONS, type Tickets } from "../../../store/tickets/types.ts";
import { add, addMany, addReady, cleanup, CONTROLLER, ERROR, expectCurrent, fresh, lastLog, NOW, open, OTHER, queue, refused, REPO, scratch, ticketIn, unchanged, unrank } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

describe("releaseAll", () => {
	test("makes the claimed tickets of the holder ready and keeps the rank they had", () => {
		const store = fresh();
		addMany(store, 3);
		store.ready(REPO, [1, 2, 3], CONTROLLER, 1_000);
		store.claim(1, "sp1/a", 2_000);
		store.claim(3, "sp1/a", 2_000);
		const released = store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", 3_000);
		expect(released).toMatchObject([
			{ id: 1, state: "ready", holder: null, claimedAt: null, rank: 1, updated: 3_000 },
			{ id: 3, state: "ready", holder: null, claimedAt: null, rank: 3, updated: 3_000 },
		]);
		expectCurrent(store, ...released);
	});

	test("ranks a ticket that never had a rank after the ready tickets of its own repository", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 3, OTHER);
		store.ready(OTHER.repo, [1, 2, 3], CONTROLLER, NOW);
		addMany(store, 4);
		store.ready(REPO, [4, 5, 6, 7], CONTROLLER, NOW);
		store.claim(6, "sp1/b", NOW);
		store.claim(4, "sp1/a", NOW);
		store.claim(7, "sp1/a", NOW);
		unrank(file, 4, 7);
		store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", NOW);
		expect(queue(store).map(([id]) => id)).toEqual([5, 4, 7]);
		expect(store.get(4).rank).toBe(3);
		expect(store.get(6)).toMatchObject({ state: "claimed", rank: 3 });
	});

	test("ranks a ticket that never had a rank 1 when no ticket of its repository is ready", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 2, OTHER);
		store.ready(OTHER.repo, [1, 2], CONTROLLER, NOW);
		const id = ticketIn(store, "claimed");
		unrank(file, id);
		store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", NOW);
		expect(store.get(id)).toMatchObject({ state: "ready", rank: 1 });
	});

	test("gives several released tickets without a rank successive ranks in id order", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 4);
		store.ready(REPO, [4, 2, 3], CONTROLLER, NOW);
		store.claim(3, "sp1/a", NOW);
		store.claim(2, "sp1/a", NOW);
		unrank(file, 2, 3);
		store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", NOW);
		expect(queue(store)).toEqual([
			[4, 1],
			[2, 2],
			[3, 3],
		]);
	});

	test("counts a ticket released earlier in the same call when ranking one that never had a rank", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 5);
		store.ready(REPO, [1, 2, 3, 4, 5], CONTROLLER, NOW);
		store.claim(4, "sp1/a", NOW);
		store.claim(5, "sp1/a", NOW);
		unrank(file, 5);
		store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", NOW);
		expect(queue(store)).toEqual([
			[1, 1],
			[2, 2],
			[3, 3],
			[4, 4],
			[5, 5],
		]);
	});

	test("leaves the branch and pull of the tickets it releases alone", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW, "b1");
		store.done([1], "sp1/a", "finished", { pull: "https://example.test/pull/7" }, NOW);
		store.claim(1, "sp1/b", NOW, () => true);
		store.claim(2, "sp1/b", NOW);
		store.releaseAll("sp1/b", "controller:sp1", "the flight was closed", NOW);
		expect(store.get(1)).toMatchObject({ state: "ready", branch: "b1", pull: "https://example.test/pull/7" });
		expect(store.get(2)).toMatchObject({ state: "ready", branch: null, pull: null });
	});

	test("logs a released entry by the author with the reason, and the branch when the ticket names one", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW, "b1");
		store.claim(2, "sp1/a", NOW);
		store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", 5_000);
		expect(store.get(1).log.filter((entry) => entry.kind === "released")).toEqual([
			{ type: "log", ticket: 1, kind: "released", author: "controller:sp1", text: "the flight was closed; branch b1", at: 5_000 },
		]);
		expect(store.get(2).log.filter((entry) => entry.kind === "released")).toEqual([
			{ type: "log", ticket: 2, kind: "released", author: "controller:sp1", text: "the flight was closed", at: 5_000 },
		]);
		expect(store.get(1).notes.map((note) => note.type)).toEqual(["note"]);
		expect(store.get(2).notes).toEqual([]);
	});

	test("stores the reason trimmed", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW, "b1");
		store.releaseAll("sp1/a", "controller:sp1", "\n the flight was closed \t", NOW);
		expect(lastLog(store, 1).text).toBe("the flight was closed; branch b1");
	});

	test("accepts a reason of any length and stores it whole", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/a", NOW);
		store.claim(2, "sp1/a", NOW);
		const reason = "x".repeat(9000);
		store.release(1, "sp1/a", "controller:sp1", reason, NOW);
		store.releaseAll("sp1/a", "controller:sp1", reason, NOW);
		expect(lastLog(store, 1).text).toBe(reason);
		expect(lastLog(store, 2).text).toBe(reason);
	});

	test("leaves the done tickets of the holder and the tickets of other holders as they are", () => {
		const store = fresh();
		addReady(store, 4);
		store.claim(1, "sp1/a", NOW);
		store.claim(2, "sp1/a", NOW);
		store.done([2], "sp1/a", "finished", {}, NOW);
		store.claim(3, "sp1/b", NOW);
		const untouched = [2, 3, 4].map((id) => store.get(id));
		const released = store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", 2_000);
		expect(released.map((ticket) => ticket.id)).toEqual([1]);
		expect([2, 3, 4].map((id) => store.get(id))).toEqual(untouched);
	});

	test("returns the tickets it changed in id order and changes nothing the second time", () => {
		const store = fresh();
		addReady(store, 3);
		for (const id of [3, 1]) store.claim(id, "sp1/a", NOW);
		const released = store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", 2_000);
		expect(released.map((ticket) => ticket.id)).toEqual([1, 3]);
		unchanged(store, () => store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", 3_000));
	});

	test("leaves the closed tickets of the holder alone, through release and releaseAll", () => {
		const store = fresh();
		addReady(store, 2);
		for (const id of [1, 2]) {
			store.claim(id, "sp1/a", NOW);
			store.closeTicket(id, CONTROLLER, "dropped", NOW);
		}
		unchanged(store, () => store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", 2_000));
		unchanged(store, () => store.release(1, "sp1/a", "controller:sp1", "the flight was closed", 2_000));
		expect([1, 2].map((id) => store.get(id))).toMatchObject([
			{ state: "closed", holder: "sp1/a" },
			{ state: "closed", holder: "sp1/a" },
		]);
	});

	test("releases a ticket that never had a rank by id, before a higher id that keeps its rank", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 4);
		store.ready(REPO, [1, 2, 3, 4], CONTROLLER, NOW);
		store.claim(4, "sp1/a", NOW);
		store.claim(1, "sp1/a", NOW);
		unrank(file, 1);
		store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", NOW);
		expect(queue(store)).toEqual([
			[2, 2],
			[3, 3],
			[1, 4],
			[4, 4],
		]);
	});

	test("ranks a ticket that never had a rank one above the highest rank in the queue, not the queue's length plus one", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 4);
		store.ready(REPO, [1, 2, 3, 4], CONTROLLER, NOW);
		store.claim(2, "sp1/b", NOW);
		store.claim(4, "sp1/a", NOW);
		unrank(file, 4);
		store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", NOW);
		expect(queue(store)).toEqual([
			[1, 1],
			[3, 3],
			[4, 4],
		]);
	});

	test("returns an empty list for a holder with no claimed ticket", () => {
		const store = fresh();
		add(store);
		unchanged(store, () => store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", NOW));
	});

	test("refuses an empty reason, or one of only blanks, before anything else", () => {
		const store = fresh();
		ticketIn(store, "claimed");
		for (const reason of ["", " \n\t "]) {
			refused(store, ERROR.reason, () => store.releaseAll("sp1/a", "controller:sp1", reason, 2_000));
			refused(store, ERROR.reason, () => store.releaseAll("sp1/b", "controller:sp1", reason, 2_000));
		}
	});

	test("compares the holder as plain text: a name that only starts like it, differs in case or has a wildcard is another holder", () => {
		const store = fresh();
		const holders = ["sp1/a", "sp1/ab", "SP1/A", "sp_1/a", "spx1/a"];
		addReady(store, holders.length);
		holders.forEach((holder, place) => store.claim(place + 1, holder, NOW));
		expect(store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", 2_000).map((ticket) => ticket.id)).toEqual([1]);
		expect(store.releaseAll("sp_1/a", "controller:sp1", "the flight was closed", 2_000).map((ticket) => ticket.id)).toEqual([4]);
		unchanged(store, () => store.releaseAll("%", "controller:sp1", "the flight was closed", 2_000));
		unchanged(store, () => store.releaseAll("sp1/", "controller:sp1", "the flight was closed", 2_000));
		expect([2, 3, 5].map((id) => store.get(id).state)).toEqual(["claimed", "claimed", "claimed"]);
	});

	test("releases the tickets in id order, whatever the order and the times they were claimed in", () => {
		const store = fresh();
		addReady(store, 3);
		store.claim(3, "sp1/a", 1_000);
		store.claim(1, "sp1/a", 3_000);
		store.claim(2, "sp1/a", 2_000);
		const released = store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", 4_000);
		expect(released.map((ticket) => ticket.id)).toEqual([1, 2, 3]);
		expect(queue(store)).toEqual([
			[1, 1],
			[2, 2],
			[3, 3],
		]);
	});

	test("ranks a ticket that never had a rank after the ready tickets of exactly its own repository", () => {
		const file = scratch();
		const store = open(file);
		const own = { repo: "/a_b", repoLabel: "r" };
		addMany(store, 2, own);
		store.ready(own.repo, [1, 2], CONTROLLER, NOW);
		for (const repo of ["/axb", "/a_bc", "/A_B", "/a_b/"]) {
			const ids = addMany(store, 3, { repo, repoLabel: "r" }).map((ticket) => ticket.id);
			store.ready(repo, ids, CONTROLLER, NOW);
		}
		for (const id of [1, 2]) store.claim(id, "sp1/a", NOW);
		unrank(file, 1, 2);
		expect(store.release(1, "sp1/a", "controller:sp1", "the flight was closed", NOW)[0].rank).toBe(1);
		expect(store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", NOW)[0].rank).toBe(2);
	});

	test("trims every character that JavaScript trims in a reason, through release and releaseAll, and refuses a reason of them alone", () => {
		const store = fresh();
		ticketIn(store, "claimed");
		refused(store, ERROR.reason, () => store.releaseAll("sp1/a", "controller:sp1", "\u00a0\u2003", NOW));
		refused(store, ERROR.reason, () => store.release(1, "sp1/a", "controller:sp1", "\ufeff", NOW));
		store.releaseAll("sp1/a", "controller:sp1", "\u00a0stop\u2003", NOW);
		expect(lastLog(store, 1).text).toBe("stop");
	});

	test("accepts a reason of one character and keeps what is inside the reason as written", () => {
		const store = fresh();
		addReady(store, 3);
		for (const id of [1, 2, 3]) store.claim(id, "sp1/a", NOW);
		store.release(1, "sp1/a", "controller:sp1", "x", NOW);
		expect(lastLog(store, 1).text).toBe("x");
		const reason = "first line\r\n\r\n  second  line\n\tthird";
		store.release(2, "sp1/a", "controller:sp1", `\n ${reason} \n`, NOW);
		store.releaseAll("sp1/a", "controller:sp1", `\n ${reason} \n`, NOW);
		expect(lastLog(store, 2).text).toBe(reason);
		expect(lastLog(store, 3).text).toBe(reason);
	});

	test("ranks the tickets that never had a rank of each repository from 1 in one call", () => {
		const file = scratch();
		const store = open(file);
		add(store);
		add(store, OTHER);
		add(store);
		add(store, OTHER);
		store.ready(REPO, [1, 3], CONTROLLER, NOW);
		store.ready(OTHER.repo, [2, 4], CONTROLLER, NOW);
		for (const id of [1, 2, 3, 4]) store.claim(id, "sp1/a", NOW);
		unrank(file, 1, 2, 3, 4);
		store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", NOW);
		expect(queue(store, [REPO, OTHER.repo]).map(([id, rank]) => `${id}:${rank}`)).toEqual(["1:1", "2:1", "3:2", "4:2"]);
	});

	test("logs the released entries in id order, so the entry of a lower ticket comes first", () => {
		const store = fresh();
		addReady(store, 3);
		for (const id of [3, 1, 2]) store.claim(id, "sp1/a", NOW);
		store.news("sp1", []);
		store.releaseAll("sp1/a", "sp1/b", "the flight was closed", NOW);
		expect(store.news("sp1", []).entries.map((entry) => entry.ticket)).toEqual([1, 2, 3]);
	});

	test("writes the branch after the reason whoever the author is, a session releasing its own ticket included", () => {
		const store = fresh();
		addReady(store, 2);
		for (const id of [1, 2]) {
			store.claim(id, "sp1/a", NOW);
			store.note(id, "sp1/a", "started", NOW, "b1");
		}
		store.release(1, "sp1/a", "sp1/a", "the flight was closed", NOW);
		store.releaseAll("sp1/a", "sp1/b", "the flight was closed", NOW);
		expect(lastLog(store, 1)).toMatchObject({ author: "sp1/a", text: "the flight was closed; branch b1" });
		expect(lastLog(store, 2)).toMatchObject({ author: "sp1/b", text: "the flight was closed; branch b1" });
	});

	test("writes a branch of blanks after the reason as it is, without trimming the entry", () => {
		const store = fresh();
		addReady(store, 2);
		for (const [id, branch] of [
			[1, " b1 "],
			[2, "  "],
		] as const) {
			store.claim(id, "sp1/a", NOW);
			store.note(id, "sp1/a", "started", NOW, branch);
		}
		store.release(1, "sp1/a", "controller:sp1", "the flight was closed", NOW);
		store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", NOW);
		expect(lastLog(store, 1).text).toBe("the flight was closed; branch  b1 ");
		expect(lastLog(store, 2).text).toBe("the flight was closed; branch   ");
	});

	test("releases twelve tickets in the order of their numbers, not of their text", () => {
		const store = fresh();
		const ids = addReady(store, 12).map((ticket) => ticket.id);
		for (const id of ids) store.claim(id, "sp1/a", NOW);
		store.news("sp1", []);
		const released = store.releaseAll("sp1/a", "sp1/b", "stop", NOW);
		expect(released.map((ticket) => ticket.id)).toEqual(ids);
		expect(released.map((ticket) => ticket.rank)).toEqual(ids);
		expect(store.news("sp1", []).entries.map((entry) => entry.ticket)).toEqual(ids);
	});
});

describe("release", () => {
	test("releases a ticket claimed by the holder and returns it alone", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW, "b1");
		store.claim(2, "sp1/a", NOW);
		const released = store.release(1, "sp1/a", "controller:sp1", "the flight was closed", 5_000);
		expect(released).toMatchObject([
			{ id: 1, state: "ready", holder: null, claimedAt: null, rank: 1, branch: "b1", updated: 5_000 },
		]);
		expectCurrent(store, ...released);
		expect(lastLog(store, 1)).toEqual({ type: "log", ticket: 1, kind: "released", author: "controller:sp1", text: "the flight was closed; branch b1", at: 5_000 });
		expect(store.get(2).state).toBe("claimed");
	});

	test("writes the reason alone for a ticket with no branch", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		store.release(id, "sp1/a", "controller:sp1", "the flight was closed", NOW);
		expect(lastLog(store, id).text).toBe("the flight was closed");
	});

	for (const state of ["new", "ready", "done", "closed"] as const) {
		test(`changes nothing and returns an empty list for a ${state} ticket`, () => {
			const store = fresh();
			const id = ticketIn(store, state);
			unchanged(store, () => store.release(id, "sp1/a", "controller:sp1", "the flight was closed", 2_000));
		});
	}

	test("changes nothing and returns an empty list for a ticket held by another", () => {
		const store = fresh();
		const id = ticketIn(store, "claimed");
		unchanged(store, () => store.release(id, "sp1/b", "controller:sp1", "the flight was closed", 2_000));
	});

	test("refuses an unknown ticket", () => {
		const store = fresh();
		refused(store, "no ticket #9", () => store.release(9, "sp1/a", "controller:sp1", "the flight was closed", NOW));
	});

	test("refuses an empty reason, or one of only blanks, before anything else", () => {
		const store = fresh();
		const claimed = ticketIn(store, "claimed");
		const unclaimed = ticketIn(store, "new");
		for (const reason of ["", " \n\t "]) {
			refused(store, ERROR.reason, () => store.release(claimed, "sp1/a", "controller:sp1", reason, 2_000));
			refused(store, ERROR.reason, () => store.release(claimed, "sp1/b", "controller:sp1", reason, 2_000));
			refused(store, ERROR.reason, () => store.release(unclaimed, "sp1/a", "controller:sp1", reason, 2_000));
			refused(store, ERROR.reason, () => store.release(9, "sp1/a", "controller:sp1", reason, 2_000));
		}
	});

	test("releases a ticket only for the holder it names, taken as plain text", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/ab", NOW);
		store.claim(2, "sp1/a", NOW);
		for (const holder of ["sp1/a", "SP1/AB", "sp1/", "sp1"]) {
			unchanged(store, () => store.release(1, holder, "controller:sp1", "the flight was closed", 2_000));
		}
		for (const holder of ["sp1/ab", "SP1/A", "sp1/"]) {
			unchanged(store, () => store.release(2, holder, "controller:sp1", "the flight was closed", 2_000));
		}
	});

	for (const [how, release] of [
		["release", (store: Tickets) => store.release(5, "sp1/a", "controller:sp1", "the flight was closed", NOW)],
		["releaseAll", (store: Tickets) => store.releaseAll("sp1/a", "controller:sp1", "the flight was closed", NOW)],
	] as const) {
		test(`ranks a ticket that never had a rank one above the highest ready rank of its repository when ${how} releases it`, () => {
			const file = scratch();
			const store = open(file);
			addMany(store, 5);
			store.ready(REPO, [1, 2, 3, 4, 5], CONTROLLER, NOW);
			addMany(store, 6, OTHER);
			store.ready(OTHER.repo, [6, 7, 8, 9, 10, 11], CONTROLLER, NOW);
			for (const id of [2, 4]) store.claim(id, "sp1/b", NOW);
			store.claim(5, "sp1/a", NOW);
			unrank(file, 5);
			release(store);
			expect(queue(store)).toEqual([
				[1, 1],
				[3, 3],
				[5, 4],
			]);
		});
	}

	test("leaves every other ticket as it was when it releases one", () => {
		const store = fresh();
		addMany(store, 5);
		store.ready(REPO, [1, 2, 3, 4, 5], CONTROLLER, NOW);
		store.claim(3, "sp1/a", NOW);
		store.claim(4, "sp1/a", NOW);
		store.claim(5, "sp1/b", NOW);
		const others = [1, 2, 4, 5].map((id) => store.get(id));
		store.release(3, "sp1/a", "controller:sp1", "the flight was closed", 2_000);
		expect([1, 2, 4, 5].map((id) => store.get(id))).toEqual(others);
	});
});

describe("closeTicket", () => {
	for (const state of ["new", "ready", "claimed", "done"] as const) {
		test(`closes a ${state} ticket, keeps its record, writes no note and logs it closed by the author`, () => {
			const store = fresh();
			const id = ticketIn(store, state);
			const before = store.get(id);
			const ticket = store.closeTicket(id, CONTROLLER, "merged", 6_000);
			expect(ticket).toMatchObject({
				id,
				state: "closed",
				closedAs: "merged",
				holder: before.holder,
				claimedAt: before.claimedAt,
				branch: before.branch,
				pull: before.pull,
				rank: before.rank,
				updated: 6_000,
			});
			expectCurrent(store, ticket);
			expect(store.get(id).notes).toEqual(before.notes);
			expect(store.get(id).log).toEqual([...before.log, { type: "log", ticket: id, kind: "closed", author: CONTROLLER, text: "merged", at: 6_000 }]);
		});
	}

	test("keeps the holder, claim time, branch, pull and rank of a ticket that has them all, and changes no other ticket", () => {
		const store = fresh();
		addMany(store, 3);
		store.ready(REPO, [1, 2], CONTROLLER, NOW);
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "started", NOW, "b1");
		store.done([1], "sp1/a", "finished", { pull: "https://example.test/pull/7" }, NOW);
		const before = store.get(1);
		expect(before.claimedAt).toEqual(expect.any(Number));
		const others = [2, 3].map((id) => store.get(id));
		const ticket = store.closeTicket(1, CONTROLLER, "dropped", 9_000);
		expect(ticket).toMatchObject({
			state: "closed",
			closedAs: "dropped",
			holder: "sp1/a",
			claimedAt: before.claimedAt,
			branch: "b1",
			pull: "https://example.test/pull/7",
			rank: 1,
		});
		expect([2, 3].map((id) => store.get(id))).toEqual(others);
	});

	test("refuses a closed ticket and changes nothing", () => {
		const store = fresh();
		const id = ticketIn(store, "closed");
		refused(store, `ticket #${id} is closed`, () => store.closeTicket(id, CONTROLLER, "merged", 2_000));
	});

	test("refuses an unknown ticket", () => {
		const store = fresh();
		refused(store, "no ticket #9", () => store.closeTicket(9, CONTROLLER, "merged", NOW));
	});

	test("leaves the other ready tickets of the queue as they were when it closes a ready ticket", () => {
		const store = fresh();
		addMany(store, 3);
		store.ready(REPO, [1, 2, 3], CONTROLLER, NOW);
		const others = [2, 3].map((id) => store.get(id));
		store.closeTicket(1, CONTROLLER, "dropped", 9_000);
		expect([2, 3].map((id) => store.get(id))).toEqual(others);
		expect(queue(store)).toEqual([
			[2, 2],
			[3, 3],
		]);
	});

	test("leaves the other tickets of its holder as they were when it closes a claimed ticket", () => {
		const store = fresh();
		addReady(store, 2);
		store.claim(1, "sp1/a", NOW);
		store.claim(2, "sp1/a", NOW);
		const other = store.get(2);
		store.closeTicket(1, CONTROLLER, "merged", 9_000);
		expect(store.get(2)).toEqual(other);
	});

	test("closes as each reason, keeping it as given, and as completed a done ticket with no pull request only once every ticket under it is closed", () => {
		const store = fresh();
		addMany(store, CLOSE_REASONS.length);
		CLOSE_REASONS.forEach((as, index) => expect(store.closeTicket(index + 1, CONTROLLER, as, 2_000)).toMatchObject({ state: "closed", closedAs: as }));
		const [top, under] = [add(store, { title: "An exploration" }).id, add(store).id];
		store.under([under], top, NOW);
		store.ready(REPO, [top], CONTROLLER, NOW);
		store.claim(top, "sp1/a", NOW);
		store.done([top], "sp1/a", "reported", {}, NOW);
		refused(store, `ticket #${top} has open tickets under it: #${under}`, () => store.closeTicket(top, CONTROLLER, "completed", 3_000));
		store.closeTicket(under, CONTROLLER, "completed", NOW);
		expect(store.closeTicket(top, CONTROLLER, "completed", 3_000)).toMatchObject({ state: "closed", closedAs: "completed", pull: null, holder: "sp1/a", updated: 3_000 });
		refused(store, `ticket #${top} is closed`, () => store.closeTicket(top, CONTROLLER, "completed", 4_000));
	});
});
