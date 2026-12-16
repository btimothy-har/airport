import { describe, expect, test, afterEach } from "bun:test";
import { TicketError, type Tickets } from "../../../store/tickets/types.ts";
import { add, addMany, cleanup, CONTROLLER, failOn, LOG_FAILS, NOTE_FAILS, NOW, open, REPO, scratch, snapshot, TAGGED_FAILS, TICKET_FAILS, WAITS_FAILS } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

describe("an operation that fails half way", () => {
	function claimed(count: number): { file: string; store: Tickets } {
		const file = scratch();
		const store = open(file);
		for (let id = 1; id <= count; id++) {
			add(store);
			store.ready(REPO, [id], CONTROLLER, NOW);
			store.claim(id, "sp1/a", NOW);
		}
		return { file, store };
	}

	test("leaves nothing of releaseAll", () => {
		const { file, store } = claimed(3);
		const before = snapshot(store);
		failOn(file, LOG_FAILS("released", 3));
		expect(() => store.releaseAll("sp1/a", "controller:sp1", "stop", NOW)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of release", () => {
		const { file, store } = claimed(1);
		const before = snapshot(store);
		failOn(file, LOG_FAILS("released", 1));
		expect(() => store.release(1, "sp1/a", "controller:sp1", "stop", NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of done", () => {
		const { file, store } = claimed(3);
		const before = snapshot(store);
		failOn(file, LOG_FAILS("done", 3));
		expect(() => store.done([1, 2, 3], "sp1/a", "finished", { branch: "b" }, NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of claim", () => {
		const file = scratch();
		const store = open(file);
		add(store);
		store.ready(REPO, [1], CONTROLLER, NOW);
		const before = snapshot(store);
		failOn(file, LOG_FAILS("claimed", 1));
		expect(() => store.claim(1, "sp1/a", NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of claim when it claims a done ticket again", () => {
		const { file, store } = claimed(1);
		store.done([1], "sp1/a", "finished", {}, NOW);
		const before = snapshot(store);
		failOn(file, LOG_FAILS("claimed", 1));
		expect(() => store.claim(1, "sp1/a", NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of closeTicket", () => {
		const file = scratch();
		const store = open(file);
		add(store);
		const before = snapshot(store);
		failOn(file, LOG_FAILS("closed", 1));
		expect(() => store.closeTicket(1, CONTROLLER, "dropped", NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of closeTicket when the write of the ticket fails", () => {
		const file = scratch();
		const store = open(file);
		add(store);
		const before = snapshot(store);
		failOn(file, TICKET_FAILS(1));
		expect(() => store.closeTicket(1, CONTROLLER, "dropped", NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of claim when the write of the ticket fails", () => {
		const file = scratch();
		const store = open(file);
		add(store);
		store.ready(REPO, [1], CONTROLLER, NOW);
		const before = snapshot(store);
		failOn(file, TICKET_FAILS(1));
		expect(() => store.claim(1, "sp1/a", NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of ready when the promoted entry of a new ticket fails", () => {
		const file = scratch();
		const store = open(file);
		add(store);
		const before = snapshot(store);
		failOn(file, LOG_FAILS("promoted", 1));
		expect(() => store.ready(REPO, [1], CONTROLLER, NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of letGo when the entry fails", () => {
		const { file, store } = claimed(1);
		const before = snapshot(store);
		failOn(file, LOG_FAILS("let go", 1));
		expect(() => store.letGo(1, "sp1/a", "pausing", "b1", NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of ready", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 3);
		const before = snapshot(store);
		failOn(file, TICKET_FAILS(3));
		expect(() => store.ready(REPO, [1, 2, 3], CONTROLLER, NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of ready when the write that fails is of a ticket the call did not name", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 3);
		store.ready(REPO, [1, 2, 3], CONTROLLER, NOW);
		const before = snapshot(store);
		failOn(file, TICKET_FAILS(2));
		expect(() => store.ready(REPO, [3], CONTROLLER, NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of under when the write on its second ticket fails", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 3);
		const before = snapshot(store);
		failOn(file, TICKET_FAILS(3));
		expect(() => store.under([2, 3], 1, NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of under when it clears and the write on its second ticket fails", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 3);
		store.under([2, 3], 1, NOW);
		const before = snapshot(store);
		failOn(file, TICKET_FAILS(3));
		expect(() => store.under([2, 3], null, NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of file", () => {
		const file = scratch();
		const store = open(file);
		failOn(file, LOG_FAILS("filed", 1));
		expect(() => add(store)).toThrow();
		expect(store.list([REPO])).toEqual([]);
	});

	test("leaves nothing of after when the write of its second ticket waited for fails, or the ticket's own write after it", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 4);
		store.after(1, [4], NOW);
		const before = snapshot(store);
		failOn(file, WAITS_FAILS(3));
		expect(() => store.after(1, [2, 3], NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
		failOn(file, "DROP TRIGGER fail");
		failOn(file, TICKET_FAILS(1));
		expect(() => store.after(1, [2, 3], NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of file with after, so the next ticket given the same number waits for nothing", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 2);
		failOn(file, LOG_FAILS("filed", 3));
		expect(() => add(store, { after: [1, 2] })).toThrow();
		expect(store.list([REPO])).toHaveLength(2);
		failOn(file, "DROP TRIGGER fail");
		expect(add(store).id).toBe(3);
		expect(store.get(3).after).toEqual([]);
	});

	test("leaves nothing of label when the insert of its second tagged row fails, or the ticket's own write after them", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 2);
		store.label(1, ["discuss"], NOW);
		const before = snapshot(store);
		failOn(file, TAGGED_FAILS("idea"));
		expect(() => store.label(1, ["bug", "idea"], NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
		// The colour a failed call gave a name is rolled back too.
		expect(() => store.colour("bug", "red")).toThrow(new TicketError("no label by that name"));
		failOn(file, "DROP TRIGGER fail");
		failOn(file, TICKET_FAILS(1));
		expect(() => store.label(1, ["bug", "idea"], NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
		expect(() => store.colour("bug", "red")).toThrow(new TicketError("no label by that name"));
	});

	test("leaves nothing of file with labels when the insert of its second tagged row fails, so the next ticket given the same number has none", () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 2);
		failOn(file, TAGGED_FAILS("idea"));
		expect(() => add(store, { labels: ["bug", "idea"] })).toThrow();
		expect(store.list([REPO])).toHaveLength(2);
		expect(() => store.colour("bug", "red")).toThrow(new TicketError("no label by that name"));
		failOn(file, "DROP TRIGGER fail");
		expect(add(store).id).toBe(3);
		expect(store.get(3).labels).toEqual([]);
	});

	test("leaves nothing of a holder's note, the first note of the claim still due", () => {
		const { file, store } = claimed(1);
		const before = snapshot(store);
		failOn(file, NOTE_FAILS(1));
		expect(() => store.note(1, "sp1/a", "started", NOW + 1, "b1")).toThrow();
		expect(snapshot(store)).toEqual(before);
		failOn(file, "DROP TRIGGER fail");
		store.note(1, "sp1/a", "started", NOW + 2, "b1");
		expect(store.get(1).branch).toBe("b1");
	});

	test("leaves nothing of a controller's plain note", () => {
		const { file, store } = claimed(1);
		const before = snapshot(store);
		failOn(file, NOTE_FAILS(1));
		expect(() => store.note(1, "controller:sp1", "a hint", NOW + 1)).toThrow();
		expect(snapshot(store)).toEqual(before);
	});

	test("leaves nothing of file when the write that fails is the ticket's", () => {
		const file = scratch();
		const store = open(file);
		failOn(file, "CREATE TRIGGER fail BEFORE INSERT ON tickets BEGIN SELECT RAISE(ABORT, 'disk full'); END");
		expect(() => add(store)).toThrow();
		failOn(file, "DROP TRIGGER fail");
		expect(add(store).id).toBe(1);
		expect(store.get(1).log.map((entry) => entry.kind)).toEqual(["filed"]);
	});

	// The tests above stop the log entry or the note. A build that writes it first passes them without a transaction, so
	// these stop the ticket's row.
	const TICKET_WRITES: [string, number, (store: Tickets) => unknown][] = [
		["releaseAll", 3, (store) => store.releaseAll("sp1/a", "controller:sp1", "stop", NOW + 1)],
		["release", 1, (store) => store.release(1, "sp1/a", "controller:sp1", "stop", NOW + 1)],
		["done", 3, (store) => store.done([1, 2, 3], "sp1/a", "finished", { branch: "b" }, NOW + 1)],
		["a holder's note", 1, (store) => store.note(1, "sp1/a", "started", NOW + 1, "b1")],
		["a controller's note", 1, (store) => store.note(1, "controller:sp1", "a hint", NOW + 1)],
	];
	for (const [what, ticket, run] of TICKET_WRITES) {
		test(`leaves nothing of ${what} when the write that fails is the ticket's`, () => {
			const { file, store } = claimed(3);
			const before = snapshot(store);
			failOn(file, TICKET_FAILS(ticket));
			expect(() => run(store)).toThrow();
			expect(snapshot(store)).toEqual(before);
		});
	}
});
