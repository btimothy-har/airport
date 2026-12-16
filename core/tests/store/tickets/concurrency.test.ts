import { describe, expect, test, afterEach } from "bun:test";
import { openTickets } from "../../../store/tickets/open.ts";
import { type LabelColour, TicketError, type Tickets } from "../../../store/tickets/types.ts";
import { add, addMany, addReady, cleanup, CONTROLLER, lastLog, NOW, open, queue, race, REPO, scratch, ticketIn, unrank, whileLocked } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

describe("two processes at once", () => {
	const TICKETS = 30;
	const ids = Array.from({ length: TICKETS }, (_, place) => place + 1);

	test("leaves each ticket either done or released, never both, when one process reports done and another releases all", async () => {
		const body = `
const ids = Array.from({ length: ${TICKETS} }, (_, place) => place + 1);
const store = openTickets(file);
start();
if (args[0] === "done") {
	store.done(ids, "sp1/a", "finished", {}, Date.now());
	console.log("done");
} else {
	console.log("released " + store.releaseAll("sp1/a", "controller:sp1", "stop", Date.now()).length);
}`;
		for (let round = 0; round < 10; round++) {
			const file = scratch();
			const seed = openTickets(file);
			addReady(seed, TICKETS);
			for (const id of ids) seed.claim(id, "sp1/a", NOW);
			seed.dispose();

			const [doneOut, releaseOut] = await race(file, body, [["done"], ["release"]]);
			const check = openTickets(file);
			const tickets = ids.map((id) => check.get(id));
			check.dispose();
			for (const ticket of tickets) {
				const kinds = ticket.log.map((entry) => entry.kind);
				if (ticket.state === "done") {
					expect({ holder: ticket.holder, kinds, notes: ticket.notes.length }).toEqual({ holder: "sp1/a", kinds: ["filed", "promoted", "claimed", "done"], notes: 1 });
				} else {
					expect({ state: ticket.state, holder: ticket.holder, kinds, notes: ticket.notes.length }).toEqual({
						state: "ready",
						holder: null,
						kinds: ["filed", "promoted", "claimed", "released"],
						notes: 0,
					});
				}
			}
			const done = tickets.filter((ticket) => ticket.state === "done").length;
			expect([doneOut, done]).toEqual(done === TICKETS ? ["done", TICKETS] : ["ticket #1 is ready", 0]);
			expect(releaseOut).toBe(`released ${TICKETS - done}`);
		}
	}, 30_000);

	test("ranks the ready tickets 1 to n once each when two processes put them in different orders", async () => {
		const body = `
const store = openTickets(file);
start();
store.ready("/r", JSON.parse(args[0]), "controller:sp1", Date.now());
console.log("ok");`;
		const descending = [...ids].reverse();
		for (let round = 0; round < 10; round++) {
			const file = scratch();
			const seed = openTickets(file);
			addMany(seed, TICKETS);
			seed.ready(REPO, ids, CONTROLLER, NOW);
			seed.dispose();

			expect(await race(file, body, [[JSON.stringify(ids)], [JSON.stringify(descending)]])).toEqual(["ok", "ok"]);
			const check = openTickets(file);
			const queued = queue(check);
			check.dispose();
			expect(queued.map(([, rank]) => rank)).toEqual(ids);
			expect([ids, descending]).toContainEqual(queued.map(([id]) => id));
		}
	}, 30_000);

	test("lets exactly one of two processes close the same ticket and refuses the other", async () => {
		const body = `
const store = openTickets(file);
start();
store.closeTicket(1, "controller:sp1", args[0], Date.now());
console.log("closed");`;
		const outcomes = ["merged", "dropped"] as const;
		for (let round = 0; round < 10; round++) {
			const file = scratch();
			const seed = openTickets(file);
			add(seed);
			seed.dispose();

			const outs = await race(
				file,
				body,
				outcomes.map((closedAs) => [closedAs]),
			);
			const winners = outcomes.filter((_, place) => outs[place] === "closed");
			expect(winners).toHaveLength(1);
			expect(outs.filter((out) => out !== "closed")).toEqual(["ticket #1 is closed"]);
			const check = openTickets(file);
			expect(check.get(1)).toMatchObject({ state: "closed", closedAs: winners[0] });
			check.dispose();
		}
	}, 30_000);

	test("gives a name two processes first use at once one colour, refusing neither, whatever each one draws", async () => {
		const body = `
const [ticket, draw] = args.map(Number);
const store = openTickets(file, () => draw);
start();
console.log(store.label(ticket, ["bug"], Date.now())[0].colour);`;
		for (let round = 0; round < 10; round++) {
			const file = scratch();
			const seed = openTickets(file);
			addMany(seed, 2);
			seed.dispose();

			const colours = await race(file, body, [["1", "0"], ["2", "0.99"]]);
			const check = openTickets(file);
			const stored = [1, 2].map((id) => check.get(id).labels);
			check.dispose();
			const colour = colours[0] as LabelColour;
			expect(["red", "cyan"]).toContain(colour);
			expect(colours[1]).toBe(colour);
			expect(stored).toEqual([[{ name: "bug", colour }], [{ name: "bug", colour }]]);
		}
	}, 30_000);
});

describe("a second process holding the write lock", () => {
	const HELD_BY_B = "UPDATE tickets SET state = 'claimed', holder = 'sp1/b', claimedAt = 5, noted = 0 WHERE id = 1";
	const BACK_TO_READY = "UPDATE tickets SET state = 'ready', holder = NULL, claimedAt = NULL, rank = 1 WHERE id = 1";
	const CLOSED = "UPDATE tickets SET state = 'closed', closedAs = 'merged' WHERE id = 1";
	const DONE = "UPDATE tickets SET state = 'done' WHERE id = 1";

	const RELEASES = [
		["release", (store: Tickets) => store.release(1, "sp1/a", "controller:sp1", "stop", NOW)],
		["releaseAll", (store: Tickets) => store.releaseAll("sp1/a", "controller:sp1", "stop", NOW)],
	] as const;

	test("makes claim wait and then see what was committed", async () => {
		const file = scratch();
		const store = open(file);
		add(store);
		store.ready(REPO, [1], CONTROLLER, NOW);
		expect(await whileLocked(file, HELD_BY_B, () => store.claim(1, "sp1/a", NOW))).toEqual(new TicketError("ticket #1 is held by sp1/b"));
		expect(store.get(1)).toMatchObject({ state: "claimed", holder: "sp1/b" });
	});

	test("makes letGo wait and then refuse a ticket another flight holds by then, writing no let go", async () => {
		const file = scratch();
		const store = open(file);
		ticketIn(store, "ready");
		store.claim(1, "sp1/a@t1", NOW);
		expect(await whileLocked(file, HELD_BY_B, () => store.letGo(1, "sp1/a@t1", "pausing", undefined, NOW))).toEqual(new TicketError("ticket #1 is held by sp1/b"));
		expect(store.get(1)).toMatchObject({ state: "claimed", holder: "sp1/b" });
		expect(store.get(1).log.map((entry) => entry.kind)).toEqual(["filed", "promoted", "claimed"]);
	});

	test("makes give wait and then record nothing for a ticket claimed meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		ticketIn(store, "ready");
		expect(await whileLocked(file, HELD_BY_B, () => store.give(1, "sp1/a@t1", false, "go", NOW, null))).toMatchObject({ recorded: false });
		expect(store.get(1)).toMatchObject({ state: "claimed", holder: "sp1/b" });
		expect(store.get(1).log.map((entry) => entry.kind)).toEqual(["filed", "promoted"]);
	});

	test("makes ready wait and then refuse a ticket claimed meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		add(store);
		expect(await whileLocked(file, HELD_BY_B, () => store.ready(REPO, [1], CONTROLLER, NOW))).toEqual(new TicketError("ticket #1 is claimed"));
		expect(store.get(1)).toMatchObject({ state: "claimed", holder: "sp1/b" });
	});

	test("makes ready queue behind a ticket that was claimed meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 3);
		store.ready(REPO, [1, 2], CONTROLLER, NOW);
		await whileLocked(file, HELD_BY_B, () => store.ready(REPO, [3], CONTROLLER, NOW));
		expect(store.list([REPO]).map(({ id, state, rank }) => [id, state, rank])).toEqual([
			[3, "ready", 1],
			[2, "ready", 2],
			[1, "claimed", 1],
		]);
	});

	test("makes done wait and then refuse a ticket released meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		expect(await whileLocked(file, BACK_TO_READY, () => store.done([1], "sp1/a", "finished", {}, NOW))).toEqual(
			new TicketError("ticket #1 is ready"),
		);
		expect(store.get(1)).toMatchObject({ state: "ready", holder: null });
		expect(store.get(1).log.map((entry) => entry.kind)).toEqual(["filed", "promoted", "claimed"]);
		expect(store.get(1).notes).toEqual([]);
	});

	test("makes releaseAll wait and then leave a ticket finished meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		expect(await whileLocked(file, DONE, () => store.releaseAll("sp1/a", "controller:sp1", "stop", NOW))).toEqual([]);
		expect(store.get(1)).toMatchObject({ state: "done", holder: "sp1/a" });
		expect(store.get(1).log.map((entry) => entry.kind)).toEqual(["filed", "promoted", "claimed"]);
	});

	test("makes release wait and then leave a ticket finished meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		expect(await whileLocked(file, DONE, () => store.release(1, "sp1/a", "controller:sp1", "stop", NOW))).toEqual([]);
		expect(store.get(1)).toMatchObject({ state: "done", holder: "sp1/a" });
	});

	test("makes closeTicket wait and then refuse a ticket closed meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		add(store);
		expect(await whileLocked(file, CLOSED, () => store.closeTicket(1, CONTROLLER, "dropped", NOW))).toEqual(new TicketError("ticket #1 is closed"));
		expect(store.get(1)).toMatchObject({ state: "closed", closedAs: "merged" });
	});

	test("makes file wait and then refuse a parent closed meanwhile, and file nothing", async () => {
		const file = scratch();
		const store = open(file);
		add(store);
		expect(await whileLocked(file, CLOSED, () => add(store, { parent: 1 }))).toEqual(new TicketError("ticket #1 is closed"));
		expect(store.list([REPO])).toHaveLength(1);
	});

	test("makes under wait and then refuse a parent that was put under a ticket meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 3);
		const result = await whileLocked(file, "UPDATE tickets SET parent = 3 WHERE id = 1", () => store.under([2], 1, NOW));
		expect(result).toEqual(new TicketError("ticket #1 is under #3: a ticket under a parent has none under itself"));
		expect(store.get(2)).not.toHaveProperty("parent");
	});

	test("makes closeTicket wait and then refuse a ticket that got an open ticket under it meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		add(store);
		const filedUnder = "INSERT INTO tickets (repo, repoLabel, title, body, filedBy, parent, created, updated) VALUES ('/r', 'r', 't', 'b', 'x', 1, 1, 1)";
		expect(await whileLocked(file, filedUnder, () => store.closeTicket(1, CONTROLLER, "dropped", NOW))).toEqual(new TicketError("ticket #1 has open tickets under it: #2"));
		expect(store.get(1).state).toBe("new");
	});

	test("makes note wait and then refuse a ticket released meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		expect(await whileLocked(file, BACK_TO_READY, () => store.note(1, "sp1/a", "started", NOW, "b1"))).toEqual(
			new TicketError("ticket #1 is ready"),
		);
		expect(store.get(1)).toMatchObject({ state: "ready", branch: null });
		expect(store.get(1).log.map((entry) => entry.kind)).toEqual(["filed", "promoted", "claimed"]);
		expect(store.get(1).notes).toEqual([]);
	});

	test("makes a controller note wait and then refuse a ticket closed meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		add(store);
		expect(await whileLocked(file, CLOSED, () => store.note(1, "controller:sp1", "a hint", NOW))).toEqual(new TicketError("ticket #1 is closed"));
		expect(store.get(1).log.map((entry) => entry.kind)).toEqual(["filed"]);
		expect(store.get(1).notes).toEqual([]);
	});

	test("makes news wait and then answer a message written meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		const written = "INSERT INTO messages (author, text, at) VALUES ('sp1/a@t1', 'a question', 5)";
		const answer = await whileLocked(file, written, () => store.news("sp1", [REPO]));
		expect(answer).toEqual({ entries: [], messages: [{ id: 1, author: "sp1/a@t1", text: "a question", at: 5 }], cursor: { log: 0, messages: 1 } });
	});

	test("makes markRead wait and then leave a higher cursor that was set meanwhile where it is", async () => {
		const file = scratch();
		const store = open(file);
		for (let place = 0; place < 8; place++) add(store, { by: "sp1/a" });
		store.markRead("sp1", { log: 0, messages: 0 }, new Map());
		await whileLocked(file, "UPDATE controllers SET logCursor = 6 WHERE space = 'sp1'", () => store.markRead("sp1", { log: 3, messages: 0 }, new Map()));
		expect(store.news("sp1", [REPO]).entries.map((entry) => entry.ticket)).toEqual([7, 8]);
	});

	test("makes file wait and then number the ticket after one filed meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		const filed =
			"INSERT INTO tickets (repo, repoLabel, title, body, state, rank, filedBy, holder, claimedAt, branch, pull, closedAs, noted, created, updated) " +
			"VALUES ('/r', 'r', 't', 'b', 'new', NULL, 'x', NULL, NULL, NULL, NULL, NULL, 0, 1, 1)";
		expect(await whileLocked(file, filed, () => add(store))).toMatchObject({ id: 2 });
		expect(store.get(2).log.map((entry) => entry.kind)).toEqual(["filed"]);
	});

	// Ticket 1 holds `bug` in red, committed by the other process.
	const BUG_ON_ONE = "INSERT INTO labels (name, colour) VALUES ('bug', 'red'); INSERT INTO tagged (ticket, label) VALUES (1, 'bug')";

	test("makes label wait and then see a name committed meanwhile, and keep its colour", async () => {
		const file = scratch();
		const store = open(file, () => 0);
		addMany(store, 2);
		expect(await whileLocked(file, BUG_ON_ONE, () => store.label(2, ["bug"], NOW))).toEqual([{ name: "bug", colour: "red" }]);
	});

	test("makes file with labels wait and then see a name committed meanwhile, and keep its colour", async () => {
		const file = scratch();
		const store = open(file, () => 0);
		add(store);
		expect(await whileLocked(file, BUG_ON_ONE, () => add(store, { labels: ["bug"] }))).toMatchObject({ id: 2 });
		expect(store.get(2).labels).toEqual([{ name: "bug", colour: "red" }]);
	});

	test("makes openTickets wait for the lock too", async () => {
		const file = scratch();
		add(open(file));
		let second: Tickets | undefined;
		await whileLocked(file, "UPDATE tickets SET updated = 7 WHERE id = 1", () => {
			second = open(file);
		});
		expect(second?.get(1).title).toBe("a title");
	});

	for (const [how, release] of RELEASES) {
		test(`makes ${how} rank its ticket after a queue that another process changed meanwhile`, async () => {
			const file = scratch();
			const store = open(file);
			addMany(store, 2);
			store.ready(REPO, [1], CONTROLLER, NOW);
			store.claim(1, "sp1/a", NOW);
			unrank(file, 1);
			await whileLocked(file, "UPDATE tickets SET state = 'ready', rank = 7 WHERE id = 2", () => release(store));
			expect(store.get(1)).toMatchObject({ state: "ready", rank: 8 });
		});
	}

	test("makes register wait and then leave the row another process wrote meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		const written = "INSERT INTO sessions (key, terminal, worktree) VALUES ('sp1/b', 't2', '/wt/b')";
		await whileLocked(file, written, () => store.register({ key: "sp1/a", terminal: "t1" }));
		expect([store.sessionRow("sp1/a"), store.sessionRow("sp1/b")]).toEqual([
			{ key: "sp1/a", terminal: "t1", worktree: null },
			{ key: "sp1/b", terminal: "t2", worktree: "/wt/b" },
		]);
	});

	test("makes place wait and then act on the terminal another process set meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		store.register({ key: "sp1/a", terminal: "t1" });
		await whileLocked(file, "UPDATE sessions SET terminal = 't9' WHERE key = 'sp1/a'", () => store.place("sp1/a", "t1", "/wt/a"));
		expect(store.sessionRow("sp1/a")).toEqual({ key: "sp1/a", terminal: "t9", worktree: null });
	});

	test("makes setWatch wait and then keep the cursor another process gave the space meanwhile", async () => {
		const file = scratch();
		const store = open(file);
		addMany(store, 5, { by: "sp1/a" });
		await whileLocked(file, "INSERT INTO controllers (space, watch, logCursor) VALUES ('sp1', 120, 4)", () => store.setWatch("sp1", 30));
		expect(store.watch("sp1")).toBe(30);
		expect(store.news("sp1", [REPO]).entries.map((entry) => entry.ticket)).toEqual([5]);
	});

	for (const [how, release] of RELEASES) {
		test(`makes ${how} wait and then release a ticket another process claimed meanwhile`, async () => {
			const file = scratch();
			const store = open(file);
			add(store);
			store.ready(REPO, [1], CONTROLLER, NOW);
			const claimed = "UPDATE tickets SET state = 'claimed', holder = 'sp1/a', claimedAt = 5, noted = 0 WHERE id = 1";
			expect(await whileLocked(file, claimed, () => release(store))).toMatchObject([{ id: 1, state: "ready", holder: null }]);
			expect(lastLog(store, 1)).toMatchObject({ kind: "released", author: "controller:sp1" });
		});
	}
});
