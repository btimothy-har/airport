import { Database } from "bun:sqlite";
import { describe, expect, test, afterEach } from "bun:test";
import { type Label, type LabelColour, TicketError, type Tickets } from "../../../store/tickets/types.ts";
import { add, addMany, cleanup, CONTROLLER, ERROR, fresh, NOW, open, OTHER, refused, REPO, scratch, STATES, ticketIn } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

describe("parent and child tickets", () => {
	// #1 has #2 under it and #4 has #5; #6 is in another repository; #7 and #8 are closed.
	const world = (): Tickets => {
		const store = fresh();
		addMany(store, 5);
		add(store, OTHER);
		addMany(store, 2);
		store.under([2], 1, NOW);
		store.under([5], 4, NOW);
		store.closeTicket(7, CONTROLLER, "dropped", NOW);
		store.closeTicket(8, CONTROLLER, "dropped", NOW);
		return store;
	};

	test("files a ticket under a parent, and a top ticket has no parent property", () => {
		const store = fresh();
		const top = add(store);
		const child = add(store, { parent: 1 });
		expect(top).not.toHaveProperty("parent");
		expect(child.parent).toBe(1);
		expect(store.get(1)).not.toHaveProperty("parent");
		expect(store.get(2).parent).toBe(1);
		expect(store.get(2).log.map((entry) => entry.kind)).toEqual(["filed"]);
		expect(store.get(2).notes).toEqual([]);
	});

	test("files a ticket under the parent of the ticket it names when that ticket is itself under one", () => {
		const store = fresh();
		addMany(store, 1);
		add(store, { parent: 1 });
		const beside = add(store, { parent: 2 });
		expect(beside.parent).toBe(1);
		expect(store.get(1).children.map((child) => child.id)).toEqual([2, 3]);
		expect(store.get(2).children).toEqual([]);
	});

	test("refuses a parent that does not exist, is in another repository or is closed, and files nothing", () => {
		const store = world();
		refused(store, "no ticket #9", () => add(store, { parent: 9 }));
		refused(store, "no ticket #0", () => add(store, { parent: 0 }));
		refused(store, "ticket #1 is in another place", () => add(store, { ...OTHER, parent: 1 }));
		refused(store, "ticket #6 is in another place", () => add(store, { parent: 6 }));
		refused(store, "ticket #7 is closed", () => add(store, { parent: 7 }));
		refused(store, ERROR.title, () => add(store, { title: "", parent: 9 }));
		refused(store, ERROR.body, () => add(store, { body: " ", parent: 9 }));
		expect(store.list([REPO, OTHER.repo])).toHaveLength(8);
	});

	test("files a follow-up of a closed ticket that is under an open parent under that parent", () => {
		const store = fresh();
		addMany(store, 2);
		store.under([2], 1, NOW);
		store.closeTicket(2, CONTROLLER, "dropped", NOW);
		expect(add(store, { parent: 2 }).parent).toBe(1);
	});

	test("refuses a follow-up of a ticket whose parent was closed meanwhile, and files nothing", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 2);
		store.under([2], 1, NOW);
		const old = new Database(file);
		old.exec("UPDATE tickets SET state = 'closed', closedAs = 'dropped' WHERE id = 1");
		old.close();
		refused(store, "ticket #1 is closed", () => add(store, { parent: 2 }));
		refused(store, "ticket #1 is closed", () => add(store, { parent: 1 }));
		expect(store.list([REPO])).toHaveLength(2);
	});

	test("puts tickets under a parent, returns them in the order given as they are afterwards, and writes no note", () => {
		const store = fresh();
		addMany(store, 4);
		const moved = store.under([3, 2], 1, 2_000);
		expect(moved.map((ticket) => [ticket.id, ticket.parent, ticket.updated])).toEqual([
			[3, 1, 2_000],
			[2, 1, 2_000],
		]);
		expect([1, 4].map((id) => store.get(id).updated)).toEqual([NOW, NOW]);
		expect(store.get(1).children.map((child) => child.id)).toEqual([2, 3]);
		expect([2, 3].map((id) => store.get(id).log.map((entry) => entry.kind))).toEqual([["filed"], ["filed"]]);
		expect([2, 3].map((id) => store.get(id).notes)).toEqual([[], []]);
	});

	test("leaves a ticket that already has the parent as it is, and takes a ticket given twice once", () => {
		const store = fresh();
		addMany(store, 3);
		store.under([2], 1, 2_000);
		const moved = store.under([2, 3, 2], 1, 5_000);
		expect(moved.map((ticket) => ticket.id)).toEqual([2, 3]);
		expect([2, 3].map((id) => store.get(id).updated)).toEqual([2_000, 5_000]);
	});

	test("moves a ticket from one parent to another", () => {
		const store = fresh();
		addMany(store, 3);
		store.under([3], 1, NOW);
		store.under([3], 2, 2_000);
		expect(store.get(3)).toMatchObject({ parent: 2, updated: 2_000 });
		expect([1, 2].map((id) => store.get(id).children.map((child) => child.id))).toEqual([[], [3]]);
	});

	test("takes tickets out from under their parent with null, a top ticket as it is, and a parent that has none itself too", () => {
		const store = fresh();
		addMany(store, 3);
		store.under([2], 1, 2_000);
		const freed = store.under([2, 3, 1], null, 5_000);
		expect(freed.map((ticket) => [ticket.id, ticket.updated])).toEqual([
			[2, 5_000],
			[3, NOW],
			[1, NOW],
		]);
		for (const ticket of freed) expect(ticket).not.toHaveProperty("parent");
		expect(store.get(1).children).toEqual([]);
		store.under([2], 1, 6_000);
		store.under([1], null, 7_000);
		expect(store.get(2).parent).toBe(1);
	});

	test("refuses, in this order, an unknown ticket, an unknown parent, a ticket under itself, a parent that has a parent, a ticket of another repository, a ticket with tickets under it and a closed parent, and changes nothing", () => {
		const store = world();
		const cases: [number[], number, string][] = [
			[[9], 1, "no ticket #9"],
			[[9], 99, "no ticket #9"],
			[[3], 99, "no ticket #99"],
			[[1, 3], 1, "ticket #1 cannot be under itself"],
			[[3], 2, "ticket #2 is under #1: a ticket under a parent has none under itself"],
			[[6], 2, "ticket #2 is under #1: a ticket under a parent has none under itself"],
			[[3, 6], 1, "ticket #6 is in another place"],
			[[4, 6], 1, "ticket #6 is in another place"],
			[[3, 4], 1, "ticket #4 has tickets under it"],
			[[4], 7, "ticket #4 has tickets under it"],
			[[3], 7, "ticket #7 is closed"],
			[[8, 3], 7, "ticket #7 is closed"],
		];
		for (const [ids, parent, message] of cases) refused(store, message, () => store.under(ids, parent, 2_000));
	});

	test("refuses an unknown ticket when it clears, and changes nothing", () => {
		const store = world();
		refused(store, "no ticket #9", () => store.under([2, 9], null, 2_000));
		expect(store.get(2).parent).toBe(1);
	});

	test("puts a closed ticket under a closed parent, and refuses a ticket that is not closed there", () => {
		const store = fresh();
		addMany(store, 5);
		for (const id of [2, 3, 4]) store.closeTicket(id, CONTROLLER, "dropped", NOW);
		expect(store.under([3], 2, 2_000)[0].parent).toBe(2);
		refused(store, "ticket #2 is closed", () => store.under([5], 2, 3_000));
		refused(store, "ticket #2 is closed", () => store.under([4, 5], 2, 3_000));
	});

	test("refuses to close a ticket while a ticket under it is not closed, naming them in ascending order, and closes it once they all are", () => {
		const store = fresh();
		addMany(store, 4);
		store.under([4, 2, 3], 1, NOW);
		store.ready(REPO, [4, 3], CONTROLLER, NOW);
		store.claim(4, "sp1/a", NOW);
		store.claim(3, "sp1/a", NOW);
		store.done([3], "sp1/a", "finished", {}, NOW);
		refused(store, "ticket #1 has open tickets under it: #2, #3, #4", () => store.closeTicket(1, CONTROLLER, "merged", 2_000));
		store.closeTicket(3, CONTROLLER, "dropped", NOW);
		store.closeTicket(2, CONTROLLER, "dropped", NOW);
		refused(store, "ticket #1 has open tickets under it: #4", () => store.closeTicket(1, CONTROLLER, "merged", 2_000));
		store.closeTicket(4, CONTROLLER, "dropped", NOW);
		expect(store.closeTicket(1, CONTROLLER, "merged", 3_000)).toMatchObject({ state: "closed", closedAs: "merged", updated: 3_000 });
	});

	test("returns the tickets under a ticket in ascending id order with their id, state and title, and none for a ticket without any", () => {
		const store = fresh();
		for (const title of ["top", "two", "three", "four"]) add(store, { title });
		store.under([4, 2], 1, NOW);
		store.under([3], 1, NOW);
		store.ready(REPO, [3], CONTROLLER, NOW);
		store.claim(3, "sp1/a", NOW);
		store.closeTicket(2, CONTROLLER, "dropped", NOW);
		expect(store.get(1).children).toEqual([
			{ id: 2, state: "closed", title: "two" },
			{ id: 3, state: "claimed", title: "three" },
			{ id: 4, state: "new", title: "four" },
		]);
		expect(store.get(2).children).toEqual([]);
	});

	test("carries the parent in every row of a list, and lists in the order it lists without parents", () => {
		const store = fresh();
		addMany(store, 4);
		store.under([2, 3], 1, NOW);
		store.ready(REPO, [3, 4], CONTROLLER, NOW);
		const rows = store.list([REPO]);
		expect(rows.map((ticket) => [ticket.id, ticket.parent])).toEqual([
			[3, 1],
			[4, undefined],
			[1, undefined],
			[2, 1],
		]);
		expect(rows.find((ticket) => ticket.id === 4)).not.toHaveProperty("parent");
	});

	test("treats a parent and a ticket under it like any ticket: it is put in the queue, claimed, noted on, reported done and released", () => {
		const store = fresh();
		addMany(store, 2);
		store.under([2], 1, NOW);
		store.ready(REPO, [1], CONTROLLER, NOW);
		store.claim(1, "sp1/a", NOW);
		store.note(1, "sp1/a", "x", NOW);
		store.done([1], "sp1/a", "y", {}, NOW);
		expect(store.get(1)).toMatchObject({ state: "done" });
		store.ready(REPO, [2], CONTROLLER, NOW);
		store.claim(2, "sp1/a", NOW);
		store.release(2, "sp1/a", "controller:sp1", "stop", NOW);
		expect(store.get(2)).toMatchObject({ state: "ready", parent: 1 });
	});

	test("returns a ticket under a parent with exactly the fields of a top ticket and its parent, whatever call returns it", () => {
		const store = fresh();
		const top = add(store);
		const child = add(store, { parent: 1 });
		const returned = [child, ...store.ready(REPO, [2], CONTROLLER, NOW), store.claim(2, "sp1/a", NOW), ...store.done([2], "sp1/a", "x", {}, NOW), ...store.under([2], 1, NOW)];
		store.claim(2, "sp1/a", NOW);
		returned.push(...store.releaseAll("sp1/a", "controller:sp1", "stop", NOW), store.closeTicket(2, CONTROLLER, "dropped", NOW));
		const expected = [...Object.keys(top), "parent"].sort();
		for (const ticket of returned) {
			expect(Object.keys(ticket).sort()).toEqual(expected);
			expect(Object.values(ticket)).not.toContain(undefined);
		}
	});

	test("refuses an empty list of tickets, whether it puts under a parent or clears", () => {
		const store = world();
		refused(store, ERROR.underEmpty, () => store.under([], 1, 2_000));
		refused(store, ERROR.underEmpty, () => store.under([], null, 2_000));
		refused(store, ERROR.underEmpty, () => store.under([], 99, 2_000));
	});

	test("refuses a parent to a ticket whose tickets under it are all closed", () => {
		const store = fresh();
		addMany(store, 3);
		store.under([2], 1, NOW);
		store.closeTicket(2, CONTROLLER, "dropped", NOW);
		refused(store, "ticket #1 has tickets under it", () => store.under([1], 3, 2_000));
	});

	test("counts the tickets under a ticket in its row of a list, closed ones too, whatever states the list asks for, and a ticket with none under it has no count", () => {
		const store = fresh();
		addMany(store, 4);
		store.under([2, 3, 4], 1, NOW);
		store.closeTicket(3, CONTROLLER, "dropped", NOW);
		store.closeTicket(4, CONTROLLER, "merged", NOW);
		expect(store.list([REPO], ["new"]).map((ticket) => [ticket.id, ticket.under])).toEqual([
			[1, { all: 3, closed: 2 }],
			[2, undefined],
		]);
		for (const ticket of store.list([REPO], ["closed"])) expect(ticket).not.toHaveProperty("under");
		expect(store.list([REPO], ["new"])[1]).not.toHaveProperty("under");
		store.under([2], null, NOW);
		expect(store.list([REPO], ["new"])[0].under).toEqual({ all: 2, closed: 2 });
	});

	test("returns the ticket above a ticket under a parent with its id, state and title, and none for a top ticket", () => {
		const store = fresh();
		add(store, { title: "top" });
		add(store, { title: "child", parent: 1 });
		store.ready(REPO, [1], CONTROLLER, NOW);
		store.claim(1, "sp1/a", NOW);
		expect(store.get(2).above).toEqual({ id: 1, state: "claimed", title: "top" });
		expect(store.get(1)).not.toHaveProperty("above");
	});
});

describe("tickets a ticket waits for", () => {
	test("files a ticket that waits for tickets in any place, once each and ascending, and writes no log entry for it", () => {
		const store = fresh();
		addMany(store, 2);
		add(store, { repo: OTHER.repo });
		const filed = add(store, { after: [3, 1, 3] });
		expect(store.get(filed.id).after).toEqual([
			{ id: 1, state: "new", title: "a title", closedAs: null },
			{ id: 3, state: "new", title: "a title", closedAs: null },
		]);
		expect(store.get(filed.id).log.map((entry) => entry.kind)).toEqual(["filed"]);
		expect(store.get(1).after).toEqual([]);
	});

	test("refuses to file a ticket that waits for one that does not exist, and files nothing", () => {
		const store = fresh();
		add(store);
		refused(store, "no ticket #9", () => add(store, { after: [1, 9] }));
		expect(store.list([REPO])).toHaveLength(1);
	});

	test("after replaces what a ticket waits for, clears it with none, and touches updated only when the set changes", () => {
		const store = fresh();
		addMany(store, 4);
		expect(store.after(1, [3, 2], 2_000).map((ref) => ref.id)).toEqual([2, 3]);
		expect(store.get(1).updated).toBe(2_000);
		expect(store.after(1, [2, 3, 2], 3_000).map((ref) => ref.id)).toEqual([2, 3]);
		expect(store.get(1).updated).toBe(2_000);
		expect(store.after(1, [4], 4_000).map((ref) => ref.id)).toEqual([4]);
		expect(store.after(1, [], 5_000)).toEqual([]);
		expect(store.get(1)).toMatchObject({ after: [], updated: 5_000 });
		expect(store.get(1).log.map((entry) => entry.kind)).toEqual(["filed"]);
		expect(store.get(1).notes).toEqual([]);
	});

	test("after refuses only what is not a ticket and the ticket itself, and changes nothing then", () => {
		const store = fresh();
		addMany(store, 2);
		store.after(1, [2], NOW);
		refused(store, "no ticket #9", () => store.after(9, [1], 2_000));
		refused(store, "no ticket #9", () => store.after(1, [2, 9], 2_000));
		refused(store, "ticket #1 cannot wait for itself", () => store.after(1, [1, 2], 2_000));
		// A cycle is not refused: it is a record, not a rule.
		expect(store.after(2, [1], 2_000).map((ref) => ref.id)).toEqual([1]);
	});

	test("is metadata only: a ticket that waits for an open one is promoted, claimed, done and closed as any other", () => {
		const store = fresh();
		addMany(store, 2);
		store.after(1, [2], NOW);
		store.ready(REPO, [1], CONTROLLER, NOW);
		store.claim(1, "sp1/a", NOW);
		store.done([1], "sp1/a", "finished", {}, NOW);
		expect(store.closeTicket(1, CONTROLLER, "merged", NOW).state).toBe("closed");
	});

	test("get shows each ticket waited for with its state, closed ones too; a list row carries only those not closed, and none when there are none", () => {
		const store = fresh();
		addMany(store, 4);
		store.after(1, [2, 3, 4], NOW);
		store.ready(REPO, [3], CONTROLLER, NOW);
		store.claim(3, "sp1/a", NOW);
		store.closeTicket(4, CONTROLLER, "dropped", NOW);
		expect(store.get(1).after.map((ref) => [ref.id, ref.state])).toEqual([
			[2, "new"],
			[3, "claimed"],
			[4, "closed"],
		]);
		const rows = store.list([REPO]);
		expect(rows.find((row) => row.id === 1)?.openAfter).toEqual([2, 3]);
		expect(rows.find((row) => row.id === 2)).not.toHaveProperty("openAfter");
		store.closeTicket(2, CONTROLLER, "dropped", NOW);
		store.closeTicket(3, CONTROLLER, "dropped", NOW);
		expect(store.list([REPO]).find((row) => row.id === 1)).not.toHaveProperty("openAfter");
	});
});

describe("labels", () => {
	// Names a label may not have: a space, a hyphen at either end or doubled, a character that is no ASCII letter or digit (an underscore, `café`, the Kelvin sign, whose lower case is an ASCII `k`), and one character too many.
	const REFUSED_NAMES = ["two words", "-bug", "bug-", "big--bug", "x".repeat(25), "bad_name", "café", "\u212Aelvin", "", "  "];
	const NINE = Array.from({ length: 9 }, (_, n) => `l${n}`);
	// Ten and more entries that fold to eight names: `Bug` and `bug` are one, as are duplicates and a name with blanks around it.
	const FOLDS_TO_EIGHT = ["Bug", "bug", " BUG ", ...NINE.slice(2), "L2", "l2"];
	// `random() = 0` picks the first colour, red, for every new name.
	const FIRST = () => 0;

	test("files a ticket with labels, trimmed and in lower case, once each and ascending, and writes no log entry for them", () => {
		const store = fresh(FIRST);
		const filed = add(store, { labels: [" idea", "BUG", "idea", "bug "] });
		expect(store.get(filed.id).labels).toEqual([{ name: "bug", colour: "red" }, { name: "idea", colour: "red" }]);
		expect(store.get(filed.id).log.map((entry) => entry.kind)).toEqual(["filed"]);
		expect(store.get(filed.id).notes).toEqual([]);
		expect(store.get(add(store).id).labels).toEqual([]);
	});

	test("refuses to file a name a label may not be, one of 25 characters and a ninth label, and files nothing", () => {
		const store = fresh();
		for (const name of REFUSED_NAMES) refused(store, ERROR.label, () => add(store, { labels: ["idea", name] }));
		refused(store, ERROR.labelMax, () => add(store, { labels: NINE }));
		refused(store, "no ticket #9", () => add(store, { parent: 9, labels: ["fresh"] }));
		expect(store.list([REPO])).toEqual([]);
		expect(() => store.colour("idea", "red")).toThrow(new TicketError("no label by that name"));
		expect(() => store.colour("fresh", "red")).toThrow(new TicketError("no label by that name"));
		expect(add(store, { labels: [...NINE.slice(2), "x".repeat(24)] }).id).toBe(1);
	});

	test("the cap of eight counts the names once folded: duplicates and Bug against bug are one, and nine names are still refused", () => {
		const store = fresh(FIRST);
		const filed = add(store, { labels: FOLDS_TO_EIGHT });
		expect(store.get(filed.id).labels.map((found) => found.name)).toEqual(["bug", ...NINE.slice(2)]);
		expect(store.label(filed.id, [...NINE.slice(1), "L1", " l2 "], NOW)).toHaveLength(8);
		refused(store, ERROR.labelMax, () => store.label(filed.id, [...FOLDS_TO_EIGHT, "extra"], NOW));
		refused(store, ERROR.labelMax, () => add(store, { labels: [...FOLDS_TO_EIGHT, "extra"] }));
	});

	test("label replaces the labels, clears them with none, and touches updated only when the set changes", () => {
		const store = fresh(FIRST);
		add(store);
		const both: Label[] = [{ name: "bug", colour: "red" }, { name: "idea", colour: "red" }];
		expect(store.label(1, ["idea", "bug"], 2_000)).toEqual(both);
		expect(store.get(1).updated).toBe(2_000);
		expect(store.label(1, [" idea", "BUG", "idea"], 3_000)).toEqual(both);
		expect(store.get(1).updated).toBe(2_000);
		expect(store.label(1, ["discuss"], 4_000)).toEqual([{ name: "discuss", colour: "red" }]);
		expect(store.label(1, [], 5_000)).toEqual([]);
		expect(store.get(1)).toMatchObject({ labels: [], updated: 5_000 });
		expect(store.label(1, [], 6_000)).toEqual([]);
		expect(store.get(1).updated).toBe(5_000);
		expect(store.get(1).log.map((entry) => entry.kind)).toEqual(["filed"]);
		expect(store.get(1).notes).toEqual([]);
	});

	test("label works on a ticket in any state, closed too", () => {
		const store = fresh(FIRST);
		for (const state of STATES) store.label(ticketIn(store, state), ["idea"], 2_000);
		expect(store.list([REPO]).map((row) => row.labels)).toEqual(STATES.map(() => [{ name: "idea", colour: "red" }]));
	});

	test("label refuses what is not a ticket, a name a label may not be and a ninth label, and changes nothing then", () => {
		const store = fresh();
		add(store);
		store.label(1, ["idea"], NOW);
		refused(store, "no ticket #9", () => store.label(9, ["fresh"], 2_000));
		for (const name of REFUSED_NAMES) refused(store, ERROR.label, () => store.label(1, ["bug", name], 2_000));
		refused(store, ERROR.labelMax, () => store.label(1, NINE, 2_000));
		for (const name of ["bug", "fresh"]) expect(() => store.colour(name, "red")).toThrow(new TicketError("no label by that name"));
		expect(store.label(1, NINE.slice(1), 2_000)).toHaveLength(8);
	});

	test("a new name takes the colour random gives from all six, whatever colours are in use, in the order of the names", () => {
		const same = fresh(() => 1);
		add(same);
		same.label(1, ["a"], NOW);
		expect(same.label(1, ["a", "b"], NOW)).toEqual([{ name: "a", colour: "cyan" }, { name: "b", colour: "cyan" }]);
		const values = [0.5, 0, 0.99];
		const drawn = fresh(() => values.shift()!);
		add(drawn);
		expect(drawn.label(1, ["c", "a", "b"], NOW)).toEqual([{ name: "a", colour: "blue" }, { name: "b", colour: "red" }, { name: "c", colour: "cyan" }]);
	});

	test("a name already stored draws no colour and keeps its own, on another ticket or used again after no ticket has it", () => {
		let draws = 0;
		const store = fresh(() => {
			draws += 1;
			return 0;
		});
		addMany(store, 2);
		store.label(1, ["bug"], NOW);
		store.label(2, ["bug"], NOW);
		store.label(1, [], NOW);
		store.label(2, [], NOW);
		store.label(2, ["bug"], NOW);
		expect([draws, store.get(2).labels]).toEqual([1, [{ name: "bug", colour: "red" }]]);
		store.label(2, ["bug", "idea"], NOW);
		expect([draws, store.get(2).labels]).toEqual([2, [{ name: "bug", colour: "red" }, { name: "idea", colour: "red" }]]);
	});

	test("colour recolours a label on every ticket that has it, keeps it when no ticket has it, and moves no ticket's updated", () => {
		const store = fresh(FIRST);
		addMany(store, 3);
		store.label(1, ["bug", "idea"], NOW);
		store.label(2, ["bug"], NOW);
		expect(store.colour(" BUG ", "blue")).toEqual({ name: "bug", colour: "blue" });
		expect(store.get(1).labels).toEqual([{ name: "bug", colour: "blue" }, { name: "idea", colour: "red" }]);
		expect(store.get(2).labels).toEqual([{ name: "bug", colour: "blue" }]);
		expect(store.list([REPO]).map((row) => row.updated)).toEqual([NOW, NOW, NOW]);
		store.label(1, [], 2_000);
		store.label(2, [], 2_000);
		store.label(3, ["bug"], 3_000);
		expect(store.get(3).labels).toEqual([{ name: "bug", colour: "blue" }]);
		expect(store.get(3).log.map((entry) => entry.kind)).toEqual(["filed"]);
		expect(store.get(3).notes).toEqual([]);
	});

	test("colour refuses a label no ticket ever had, a colour that is not one of the list and a name a label may not be, and changes nothing then", () => {
		const store = fresh(FIRST);
		add(store);
		store.label(1, ["bug"], NOW);
		refused(store, "no label by that name", () => store.colour("x", "red"));
		refused(store, ERROR.colour, () => store.colour("bug", "purple" as LabelColour));
		refused(store, ERROR.colour, () => store.colour("bug", "RED" as LabelColour));
		refused(store, ERROR.label, () => store.colour("two words", "blue"));
		refused(store, ERROR.label, () => store.colour("", "blue"));
		expect(store.get(1).labels).toEqual([{ name: "bug", colour: "red" }]);
	});

	test("a list row carries labels by name only when the ticket has some", () => {
		const store = fresh(FIRST);
		addMany(store, 2);
		store.label(1, ["idea", "bug"], NOW);
		const rows = store.list([REPO]);
		expect(rows.find((row) => row.id === 1)?.labels).toEqual([{ name: "bug", colour: "red" }, { name: "idea", colour: "red" }]);
		expect(rows.find((row) => row.id === 2)).not.toHaveProperty("labels");
		store.label(1, [], NOW);
		expect(store.list([REPO]).find((row) => row.id === 1)).not.toHaveProperty("labels");
	});

	test("labelsInUse names each label a ticket that is not closed has in the places asked for, by name, with its colour and how many such tickets have it, and leaves out one only closed tickets have", () => {
		const store = fresh(FIRST);
		expect(store.labelsInUse([REPO, OTHER.repo])).toEqual([]);
		addMany(store, 3);
		add(store, OTHER);
		store.label(1, ["idea", "bug"], NOW);
		store.label(2, ["bug"], NOW);
		store.label(3, ["done-one"], NOW);
		store.label(4, ["bug", "other-place"], NOW);
		store.closeTicket(2, CONTROLLER, "dropped", NOW);
		store.closeTicket(3, CONTROLLER, "dropped", NOW);
		expect(store.labelsInUse([REPO, OTHER.repo])).toEqual([
			{ name: "bug", colour: "red", open: 2 },
			{ name: "idea", colour: "red", open: 1 },
			{ name: "other-place", colour: "red", open: 1 },
		]);
		expect(store.labelsInUse([REPO])).toEqual([
			{ name: "bug", colour: "red", open: 1 },
			{ name: "idea", colour: "red", open: 1 },
		]);
		expect(store.labelsInUse([OTHER.repo])).toEqual([
			{ name: "bug", colour: "red", open: 1 },
			{ name: "other-place", colour: "red", open: 1 },
		]);
		expect(store.labelsInUse([])).toEqual([]);
		expect(store.labelsInUse(["/nowhere"])).toEqual([]);
		expect(store.get(3).labels).toEqual([{ name: "done-one", colour: "red" }]);
		store.label(1, [], NOW);
		store.colour("bug", "cyan");
		expect(store.labelsInUse([REPO, OTHER.repo])).toEqual([
			{ name: "bug", colour: "cyan", open: 1 },
			{ name: "other-place", colour: "red", open: 1 },
		]);
	});
});
