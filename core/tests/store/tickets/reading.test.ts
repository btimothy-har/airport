import { describe, expect, test, afterEach } from "bun:test";
import { timeline } from "../../../store/tickets/entries.ts";
import { TicketError } from "../../../store/tickets/types.ts";
import { add, addMany, cleanup, CONTROLLER, fresh, MOVE, NOW, OTHER, REPO, STATES, ticketIn } from "../../../../testing/ticket-store.ts";

afterEach(cleanup);

describe("get", () => {
	test("returns the ticket with its notes and its log in the order they were written", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", 2_000);
		store.note(1, "sp1/a", "started", 3_000, "b1");
		store.note(1, "controller:sp1", "a hint", 4_000);
		store.note(1, "sp1/a", "chose", 5_000);
		store.done([1], "sp1/a", "finished", {}, 6_000);
		const ticket = store.get(1);
		expect(ticket).toMatchObject({ id: 1, title: "a title", state: "done", branch: "b1" });
		expect(ticket.notes.map(({ author, body, at }) => ({ author, body, at }))).toEqual([
			{ author: "sp1/a", body: "started", at: 3_000 },
			{ author: "controller:sp1", body: "a hint", at: 4_000 },
			{ author: "sp1/a", body: "chose", at: 5_000 },
			{ author: "sp1/a", body: "finished", at: 6_000 },
		]);
		expect(ticket.log).toEqual([
			{ type: "log", ticket: 1, kind: "filed", author: "controller:sp1", text: "", at: NOW },
			{ type: "log", ticket: 1, kind: "promoted", author: "controller:sp1", text: "", at: NOW },
			{ type: "log", ticket: 1, kind: "claimed", author: "sp1/a", text: "", at: 2_000 },
			{ type: "log", ticket: 1, kind: "done", author: "sp1/a", text: "", at: 6_000 },
		]);
	});

	test("keeps the notes in the order they were written, whatever times the callers gave", () => {
		const store = fresh();
		add(store, {}, 100);
		store.ready(REPO, [1], CONTROLLER, 100);
		store.claim(1, "sp1/a", 200);
		store.note(1, "sp1/a", "written first", 2_000);
		store.note(1, "sp1/a", "written second", 1_000);
		expect(store.get(1).notes.map((note) => note.body)).toEqual(["written first", "written second"]);
		expect(store.list([REPO])[0].latest).toEqual({ type: "note", author: "sp1/a", at: 2_000 });
	});

	test("returns the log in the order it was written, whatever the times, so a hand-over written later but stamped earlier shows last", () => {
		const store = fresh();
		add(store, {}, 5_000);
		store.ready(REPO, [1], CONTROLLER, 1_000);
		store.claim(1, "sp1/a", 3_000);
		store.give(1, "sp1/b@t1", false, "", 2_000, "sp1/a");
		expect(store.get(1).log.map(({ kind, at }) => [kind, at])).toEqual([
			["filed", 5_000],
			["promoted", 1_000],
			["claimed", 3_000],
			["given", 2_000],
		]);
		expect(timeline(store.get(1)).at(-1)).toMatchObject({ kind: "given" });
	});

	test("never reorders log entries in the timeline, and puts a note before the first log entry stamped no earlier than it, or last", () => {
		const store = fresh();
		add(store, {}, 1_000);
		store.ready(REPO, [1], CONTROLLER, 4_000);
		store.claim(1, "sp1/a", 2_000);
		store.note(1, "sp1/a", "midway", 3_000);
		store.note(1, "sp1/a", "at the end", 9_000);
		expect(timeline(store.get(1)).map((item) => (item.type === "note" ? item.body : item.kind))).toEqual(["filed", "midway", "promoted", "claimed", "at the end"]);
	});

	test("puts a note before a log entry of the same time in the timeline, so a done report comes before its done entry", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		store.done([1], "sp1/a", "finished", {}, 4_000);
		store.note(1, "controller:sp1", "noted", 4_000);
		expect(timeline(store.get(1)).map((item) => (item.type === "note" ? item.body : item.kind))).toEqual(["filed", "promoted", "claimed", "finished", "noted", "done"]);
	});

	test("refuses an unknown ticket", () => {
		const store = fresh();
		expect(() => store.get(9)).toThrow(new TicketError("no ticket #9"));
		expect(() => store.get(9)).toThrow(TicketError);
	});

	test("returns every note of a ticket in the order written, however many there are", () => {
		const store = fresh();
		ticketIn(store, "ready");
		store.claim(1, "sp1/a", NOW);
		const bodies = Array.from({ length: 25 }, (_, place) => `note ${place + 1}`);
		for (const body of bodies) store.note(1, "sp1/a", body, NOW);
		expect(store.get(1).notes.map((note) => note.body)).toEqual(bodies);
	});
});

describe("list", () => {
	test("lists the tickets of the given repositories only, and none for no repositories", () => {
		const store = fresh();
		add(store);
		add(store, OTHER);
		add(store, { repo: "/t", repoLabel: "t" });
		expect(store.list([REPO, "/t"]).map((ticket) => ticket.id)).toEqual([1, 3]);
		expect(store.list([])).toEqual([]);
	});

	test("limits the list to the states given", () => {
		const store = fresh();
		for (const state of STATES) ticketIn(store, state);
		expect(store.list([REPO], ["done", "closed"]).map((ticket) => ticket.id)).toEqual([4, 5]);
		expect(store.list([REPO], ["new", "ready"]).map((ticket) => ticket.state)).toEqual(["ready", "new"]);
		expect(store.list([REPO]).map((ticket) => ticket.state)).toEqual(["ready", "new", "claimed", "done", "closed"]);
	});

	test("lists nothing for an empty list of states", () => {
		const store = fresh();
		addMany(store, 2);
		expect(store.list([REPO], [])).toEqual([]);
	});

	test("lists ready tickets first in queue order, then the other tickets by id", () => {
		const store = fresh();
		addMany(store, 5);
		store.ready(REPO, [4, 2, 3], CONTROLLER, NOW);
		store.claim(3, "sp1/a", NOW);
		expect(store.list([REPO]).map((ticket) => ticket.id)).toEqual([4, 2, 1, 3, 5]);
	});

	test("orders ready tickets of equal rank by id", () => {
		const store = fresh();
		add(store, OTHER);
		addMany(store, 2);
		store.ready(OTHER.repo, [1], CONTROLLER, NOW);
		store.ready(REPO, [3, 2], CONTROLLER, NOW);
		expect(store.list([REPO, OTHER.repo]).map((ticket) => [ticket.id, ticket.rank])).toEqual([
			[1, 1],
			[3, 1],
			[2, 2],
		]);
	});

	test("gives each ticket its newest log entry or note as latest, a note winning only when it is strictly later and the later id winning a tie", () => {
		const store = fresh();
		addMany(store, 6);
		store.ready(REPO, [2, 3, 4, 5, 6], CONTROLLER, 2_000);
		store.claim(2, "sp1/a", 2_000);
		store.note(2, "sp1/a", "started", 3_000);
		store.note(2, "sp1/a", "chose", 4_000);
		store.claim(3, "sp1/a", 2_000);
		store.done([3], "sp1/a", "finished", {}, 3_000);
		store.note(3, "controller:sp1", "well done", 4_000);
		store.claim(4, "sp1/a", 2_000);
		store.note(4, "sp1/a", "help", 3_000);
		store.release(4, "sp1/a", "controller:sp1", "stop", 3_000);
		store.claim(5, "sp1/a", 2_000);
		store.claim(6, "sp1/a", 2_000);
		store.note(6, "sp1/a", "started", 3_000);
		store.note(6, "sp1/a", "chose", 3_000);
		const listed = store.list([REPO]);
		const latest = (id: number) => listed.find((ticket) => ticket.id === id)?.latest;
		expect(latest(1)).toEqual({ type: "log", kind: "filed", author: "controller:sp1", text: "", at: NOW });
		expect(latest(2)).toEqual({ type: "note", author: "sp1/a", at: 4_000 });
		expect(latest(3)).toEqual({ type: "note", author: "controller:sp1", at: 4_000 });
		expect(latest(4)).toEqual({ type: "log", kind: "released", author: "controller:sp1", text: "stop", at: 3_000 });
		expect(latest(5)).toEqual({ type: "log", kind: "claimed", author: "sp1/a", text: "", at: 2_000 });
		expect(latest(6)).toEqual({ type: "note", author: "sp1/a", at: 3_000 });
		expect(listed.find((ticket) => ticket.id === 2)).toMatchObject({ state: "claimed", holder: "sp1/a" });
	});

	test("takes the newest log entry by write order as latest even when a note is stamped later than that entry, so long as an earlier-written entry is stamped later still", () => {
		const store = fresh();
		add(store, {}, 5_000);
		store.ready(REPO, [1], CONTROLLER, 1_000);
		store.claim(1, "sp1/a", 1_000);
		store.note(1, "sp1/a", "between", 3_000);
		expect(store.list([REPO])[0].latest).toEqual({ type: "log", kind: "claimed", author: "sp1/a", text: "", at: 1_000 });
		store.note(1, "sp1/a", "after every entry", 6_000);
		expect(store.list([REPO])[0].latest).toEqual({ type: "note", author: "sp1/a", at: 6_000 });
	});

	test("lists tickets that are not ready by id, whatever rank they keep", () => {
		const store = fresh();
		addMany(store, 2);
		store.ready(REPO, [2, 1], CONTROLLER, NOW);
		store.claim(1, "sp1/a", NOW);
		store.claim(2, "sp1/a", NOW);
		expect(store.list([REPO]).map((ticket) => [ticket.id, ticket.rank])).toEqual([
			[1, 2],
			[2, 1],
		]);
	});

	test("lists tickets that are not ready by id, whatever times they were filed and last changed", () => {
		const store = fresh();
		add(store, {}, 300);
		add(store, {}, 100);
		add(store, {}, 200);
		store.ready(REPO, [2], CONTROLLER, 900);
		store.claim(2, "sp1/a", 900);
		expect(store.list([REPO]).map((ticket) => ticket.id)).toEqual([1, 2, 3]);
	});

	test("orders ready tickets of equal rank by id, whatever times they were queued", () => {
		const store = fresh();
		add(store, OTHER);
		addMany(store, 1);
		add(store, { repo: "/t", repoLabel: "t" });
		store.ready(OTHER.repo, [1], CONTROLLER, 700);
		store.ready(REPO, [2], CONTROLLER, 800);
		store.ready("/t", [3], CONTROLLER, 900);
		expect(store.list([REPO, OTHER.repo, "/t"]).map((ticket) => ticket.id)).toEqual([1, 2, 3]);
	});

	test("takes a repository as a plain string, case and trailing slash included", () => {
		const store = fresh();
		add(store);
		add(store, { repo: "/r2", repoLabel: "r2" });
		add(store, { repo: "/R", repoLabel: "R" });
		add(store, { repo: "/r/", repoLabel: "r" });
		expect(store.list([REPO]).map((ticket) => ticket.id)).toEqual([1]);
		expect(store.list(["/R"]).map((ticket) => ticket.id)).toEqual([3]);
		expect(store.list(["/r/"]).map((ticket) => ticket.id)).toEqual([4]);
	});

	test("limits the states within the repositories given only", () => {
		const store = fresh();
		add(store);
		add(store, OTHER);
		store.ready(REPO, [1], CONTROLLER, NOW);
		store.ready(OTHER.repo, [2], CONTROLLER, NOW);
		store.claim(1, "sp1/a", NOW);
		store.claim(2, "sp1/a", NOW);
		expect(store.list([REPO], ["claimed"]).map((ticket) => ticket.id)).toEqual([1]);
		expect(store.list([], ["claimed"])).toEqual([]);
	});

	test("lists ready tickets by rank and then by number, and the other tickets by number, as numbers and not as text", () => {
		const store = fresh();
		addMany(store, 12);
		store.ready(REPO, [2, 11], CONTROLLER, NOW);
		store.claim(2, "sp1/a", NOW);
		store.ready(REPO, [10], CONTROLLER, NOW);
		store.release(2, "sp1/a", "controller:sp1", "stop", NOW);
		store.claim(11, "sp1/a", NOW);
		store.closeTicket(12, CONTROLLER, "dropped", NOW);
		const listed = store.list([REPO]);
		expect(listed.map((ticket) => ticket.id)).toEqual([2, 10, 1, 3, 4, 5, 6, 7, 8, 9, 11, 12]);
		expect(listed.slice(0, 2).map((ticket) => ticket.rank)).toEqual([1, 1]);
	});
});

describe("placesFiledBy", () => {
	test("lists each place the author filed in once, in the order of its lowest ticket number, with the label of that ticket", () => {
		const store = fresh();
		add(store, { repo: "folder:/b", repoLabel: "b" });
		add(store, { repo: "folder:/a", repoLabel: "a" });
		add(store, { repo: "folder:/b", repoLabel: "renamed" });
		add(store);
		add(store, { repo: "folder:/a", repoLabel: "again" });
		expect(store.placesFiledBy("controller:sp1")).toEqual([
			{ key: "folder:/b", label: "b" },
			{ key: "folder:/a", label: "a" },
			{ key: REPO, label: "r" },
		]);
	});

	test("includes a place whose tickets are all closed", () => {
		const store = fresh();
		add(store, { repo: "folder:/a", repoLabel: "a" });
		add(store);
		store.closeTicket(1, CONTROLLER, "dropped", NOW);
		expect(store.placesFiledBy("controller:sp1")).toEqual([
			{ key: "folder:/a", label: "a" },
			{ key: REPO, label: "r" },
		]);
	});

	test("leaves out the places that only other authors filed in, and is empty for an author with no ticket", () => {
		const store = fresh();
		add(store, { repo: "folder:/a", repoLabel: "a", by: "controller:sp2" });
		add(store, { repo: "/f", repoLabel: "f", by: "sp1/a" });
		add(store, OTHER);
		expect(store.placesFiledBy("controller:sp1")).toEqual([{ key: OTHER.repo, label: OTHER.repoLabel }]);
		expect(store.placesFiledBy("controller:sp2")).toEqual([{ key: "folder:/a", label: "a" }]);
		expect(store.placesFiledBy("controller:sp3")).toEqual([]);
		expect(fresh().placesFiledBy("controller:sp1")).toEqual([]);
	});
});

describe("repos", () => {
	test("is empty for an empty file", () => {
		expect(fresh().repos()).toEqual([]);
	});

	test("lists each repository once with the label of its newest ticket, ordered by label then key", () => {
		const store = fresh();
		add(store, { repo: "/z", repoLabel: "old name" });
		add(store, { repo: "/z", repoLabel: "b" });
		add(store, { repo: "/z", repoLabel: "b" });
		add(store, { repo: "/y", repoLabel: "b" });
		add(store, { repo: "/x", repoLabel: "a" });
		expect(store.repos()).toEqual([
			{ key: "/x", label: "a" },
			{ key: "/y", label: "b" },
			{ key: "/z", label: "b" },
		]);
	});

	test("lists a repository whose tickets are all closed", () => {
		const store = fresh();
		const { id } = add(store);
		MOVE.closed(store, id);
		expect(store.repos()).toEqual([{ key: REPO, label: "r" }]);
	});
});
