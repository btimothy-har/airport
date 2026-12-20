import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TICKET_FILE } from "../../../core/store/tickets/schema.ts";
import { type Args } from "../../flights/ops.ts";
import { refuseFromFlight } from "../../flights/guards.ts";
import { type Flight, paths, update } from "../../../core/store/store.ts";
import { type Fixture, addFlight, asController, deliveryRows, fixture, register, controllerOf, sessionOf, ticketsOf, gitSandbox, COPY_LINE } from "../../../testing/world.ts";
import { runOp, staffed } from "../../../testing/program-world.ts";
import { assignText, flightCharter } from "../../../core/format/text.ts";
import { ENDED, LOST, STARTING, capitalTwin, copyPath, dump, endedFlight, expectCopy, fails, file, flightsOf, held, inSp2, key, queued, refuses, runCall, sessionNameOf, statusJson, terminalAt, tower } from "../../../testing/flight-ops.ts";

gitSandbox();

describe("what every operation shares", () => {
	test("an unknown operation is refused before any command runs", () =>
		tower(async (f, t) => {
			for (const op of ["merge", "tick", "plan", "constructor"]) await refuses(f, t, op, {}, `unknown operation: ${op}`);
			expect(f.world.calls).toEqual([]);
		}));

	test("an unknown operation is refused before the AIRPORT_FLIGHT guard", () =>
		tower(async (f, t) => {
			f.ctx.env = { ...f.ctx.env, AIRPORT_FLIGHT: "a" };
			for (const op of ["merge", "tick", "plan", "constructor"]) await refuses(f, t, op, {}, `unknown operation: ${op}`);
			expect(f.world.calls).toEqual([]);
		}));

	test("an operation with an argument missing is refused with what it needs, before any command runs or the store is read", () =>
		tower(async (f, t) => {
			const cases: [string, Args, string][] = [
				["new", {}, "new needs input"],
				["start", {}, "start needs flight"],
				["start", { flight: "" }, "start needs flight"],
				["assign", {}, "assign needs flight, ticket"],
				["assign", { flight: "a" }, "assign needs flight, ticket"],
				["assign", { flight: "a", ticket: 0 }, "assign needs flight, ticket"],
				["assign", { ticket: 3 }, "assign needs flight, ticket"],
				["send", {}, "send needs flight, text"],
				["send", { flight: "a" }, "send needs flight, text"],
				["send", { flight: "a", text: "" }, "send needs flight, text"],
				["send", { text: "go" }, "send needs flight, text"],
				["close", {}, "close needs flight"],
			];
			// An unreadable store would give another message if the check came after it.
			fs.writeFileSync(paths(f.state, "sp1").store, "{");
			for (const [op, args, message] of cases) await refuses(f, t, op, args, message);
			expect(f.world.calls).toEqual([]);
		}));

	test("status, assign, send and close run only the commands each needs and no other", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const b = addFlight(f, "b");
			register(f, a, f.linked);
			const n = queued(f, t);
			const here = ["hc", "get", f.ctx.env.HC_TERMINAL_ID!, "--json"];
			const list = ["hc", "ls", "--all", "--json"];
			const ran = async (op: string, args: Args): Promise<string[][]> => {
				f.world.calls.length = 0;
				await runOp(op, args, f.ctx);
				return [...f.world.calls];
			};
			expect(await ran("status", {})).toEqual([here, list]);
			expect(await ran("status", { json: true })).toEqual([here, list]);
			expect(await ran("assign", { flight: "a", ticket: n })).toEqual([here, list]);
			expect(await ran("send", { flight: "a", text: "hi" })).toEqual([here, list]);
			expect(await ran("close", { flight: "b" })).toEqual([here, ["hc", "kill", "--json", b.terminal], ["hc", "wait", b.terminal, "--timeout", "5", "--json"], ["hc", "rm", "--json", b.terminal]]);
		}));

	test("an operation that names a flight the tower has not is refused", () =>
		tower(async (f, t) => {
			await refuses(f, t, "start", { flight: "z" }, "no flight z");
			await refuses(f, t, "assign", { flight: "z", ticket: 1 }, "no flight z");
			await refuses(f, t, "send", { flight: "z", text: "hi" }, "no flight z");
			await refuses(f, t, "close", { flight: "z" }, "no flight z");
		}));

	test("constructor, a name every object answers to, is a flight id like any other: no flight until it is made, a flight after", () =>
		tower(async (f, t) => {
			await refuses(f, t, "start", { flight: "constructor" }, "no flight constructor");
			await refuses(f, t, "assign", { flight: "constructor", ticket: 1 }, "no flight constructor");
			await refuses(f, t, "send", { flight: "constructor", text: "hi" }, "no flight constructor");
			await refuses(f, t, "close", { flight: "constructor" }, "no flight constructor");
			const made = { input: { id: "constructor", title: "t", charter: "c" } };
			expect(await runOp("new", made, f.ctx)).toBe(`started constructor · t as ${flightsOf(f)[0].terminal}`);
			await refuses(f, t, "new", made, "flight constructor exists already");
		}));

	test("every operation but status and send is refused when AIRPORT_FLIGHT is set before its arguments, any command or the store are looked at", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			register(f, a, f.linked);
			const full: [string, Args][] = [
				["new", { input: { id: "z", title: "t", charter: "c" } }],
				["start", { flight: "a" }],
				["assign", { flight: "a", ticket: queued(f, t) }],
				["close", { flight: "a" }],
			];
			// An unreadable store would give another message if the guard came after it.
			fs.writeFileSync(paths(f.state, "sp1").store, "{");
			f.ctx.env = { ...f.ctx.env, AIRPORT_FLIGHT: "a" };
			for (const [op, args] of full) {
				await refuses(f, t, op, args, "flights do not change the tower");
				await refuses(f, t, op, {}, "flights do not change the tower");
			}
			expect(f.world.calls).toEqual([]);
		}));

	test("a workspace with no tower says so for every operation before it opens the ticket file, and gets no store", () =>
		tower(async (f, t) => {
			const bare = f.world.space("sp9", f.plain);
			f.ctx.env = { ...f.ctx.env, HC_TERMINAL_ID: bare.tabs[0].terminals[0] };
			const all: [string, Args][] = [
				["new", { input: { id: "a", title: "t", charter: "c" } }],
				["start", { flight: "a" }],
				["assign", { flight: "a", ticket: 1 }],
				["send", { flight: "a", text: "hi" }],
				["close", { flight: "a" }],
				["status", {}],
				["sessions", {}],
			];
			for (const [op, args] of all) await refuses(f, t, op, args, "this workspace has no tower yet");
			expect(fs.existsSync(paths(f.state, "sp9").dir)).toBe(false);
			expect(f.world.calls.every(call => call[1] === "get")).toBe(true);
			// A ticket file a newer airport wrote would be refused first if it were opened first.
			const db = new Database(path.join(f.state, TICKET_FILE));
			db.run("PRAGMA user_version = 99");
			db.close();
			for (const [op, args] of all) expect(await fails(f, op, args)).toBe("this workspace has no tower yet");
		}));

	test("status is answered when AIRPORT_FLIGHT is set", () =>
		tower(async (f) => {
			addFlight(f, "a");
			f.ctx.env = { ...f.ctx.env, AIRPORT_FLIGHT: "a", AIRPORT_SPACE: "sp1" };
			expect(await runOp("status", {}, f.ctx)).toContain("Tower alpha: 1 flight, airport none (no version file)");
		}));

	test("a refusal of the ticket store reaches the caller as an AirportError with the store's message", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			expect(await fails(f, "assign", { flight: "a", ticket: 99 })).toBe("no ticket #99");
			const closed = queued(f, t);
			t.closeTicket(closed, "controller:sp1", "merged", f.clock.now);
			expect(await fails(f, "assign", { flight: "a", ticket: closed })).toBe(`ticket #${closed} is closed`);
		}));

	test("a ticket file of a higher version is refused with the store's message", () =>
		tower(async (f) => {
			const db = new Database(path.join(f.state, TICKET_FILE));
			db.run("PRAGMA user_version = 99");
			db.close();
			expect(await fails(f, "status", {})).toBe("airport.db has version 99, which this airport does not read (it reads 3): restart this session if a newer airport is installed");
		}));

	test("a store that is unreadable is refused with its own message and path by every operation", () =>
		tower(async (f, t) => {
			const p = paths(f.state, "sp1");
			const all: [string, Args][] = [
				["new", { input: { id: "z", title: "t", charter: "c" } }],
				["start", { flight: "a" }],
				["assign", { flight: "a", ticket: 1 }],
				["send", { flight: "a", text: "hi" }],
				["close", { flight: "a" }],
				["status", {}],
				["sessions", {}],
			];
			fs.writeFileSync(p.store, "{");
			for (const [op, args] of all) await refuses(f, t, op, args, `tower store is unreadable: ${p.store}`);
			expect(fs.readFileSync(p.store, "utf8")).toBe("{");
			expect(f.world.calls.every(call => call[1] === "get")).toBe(true);
		}));

	test("refuseFromFlight refuses every operation but status and send when AIRPORT_FLIGHT is not empty, one of only blanks included, and none when it is empty or not set", () => {
		const { ctx } = fixture();
		for (const op of ["new", "start", "assign", "close"]) {
			for (const AIRPORT_FLIGHT of ["a", " "]) expect(() => refuseFromFlight(op, { ...ctx, env: { AIRPORT_FLIGHT } })).toThrow("flights do not change the tower");
			for (const env of [{}, { AIRPORT_FLIGHT: "" }]) expect(() => refuseFromFlight(op, { ...ctx, env })).not.toThrow();
		}
		for (const op of ["status", "send"]) expect(() => refuseFromFlight(op, { ...ctx, env: { AIRPORT_FLIGHT: "a" } })).not.toThrow();
		// `sessions` is refused in its own words, since it changes nothing.
		for (const AIRPORT_FLIGHT of ["a", " "]) expect(() => refuseFromFlight("sessions", { ...ctx, env: { AIRPORT_FLIGHT } })).toThrow(/^only the controller lists earlier sessions$/);
		for (const env of [{}, { AIRPORT_FLIGHT: "" }]) expect(() => refuseFromFlight("sessions", { ...ctx, env })).not.toThrow();
	});

	test("runOp closes the ticket file before it returns, whether the operation succeeded or was refused: no -wal or -shm file stays beside it", async () => {
		const f = await staffed();
		asController(f);
		const db = path.join(f.state, TICKET_FILE);
		const left = (): string[] => [`${db}-wal`, `${db}-shm`].filter(side => fs.existsSync(side));
		register(f, addFlight(f, "a"), f.linked);
		const t = ticketsOf(f);
		const n = queued(f, t);
		t.dispose();
		expect(left()).toEqual([]);
		const runs: [string, Args][] = [
			["status", {}],
			["send", { flight: "a", text: "hi" }],
			["assign", { flight: "a", ticket: n }],
			["new", { input: { id: "b", title: "t", charter: "c" } }],
			["start", { flight: "b" }],
			["assign", { flight: "a", ticket: 99 }],
			["close", { flight: "a" }],
		];
		const outcomes: string[] = [];
		for (const [op, args] of runs) {
			outcomes.push(await runOp(op, args, f.ctx).then(() => "done", () => "refused"));
			expect(left()).toEqual([]);
		}
		expect(outcomes).toEqual(["done", "done", "done", "done", "refused", "refused", "done"]);
	});
});

describe("a workspace whose id has a capital letter, whose tower has a label of its own, run with another shell", () => {
	test("new launches with the workspace's id, the context's shell and the tower's label in the charter", () =>
		inSp2(async (f) => {
			await runOp("new", { input: { id: "a", title: "Fix it", charter: "Do the thing" } }, f.ctx);
			const [stored] = flightsOf(f, "Sp2");
			expect(f.world.ran("hc", "run")).toEqual([
				runCall(f, stored, { space: "Sp2", parent: controllerOf(f, "Sp2").terminal, cwd: stored.copy.path, charter: flightCharter(stored, { tower: "mine", main: f.repo }) }),
			]);
		}));

	test("start launches with the workspace's id, the context's shell and the tower's label in the charter", () =>
		inSp2(async (f) => {
			const a = addFlight(f, "a", {}, "Sp2");
			f.world.setState(a.terminal, "finished");
			await runOp("start", { flight: "a" }, f.ctx);
			expect(f.world.ran("hc", "run")).toEqual([
				runCall(f, a, { space: "Sp2", parent: controllerOf(f, "Sp2").terminal, cwd: copyPath(f, 0, "Sp2"), charter: flightCharter(a, { tower: "mine", main: f.repo, restart: "remade", was: a.copy.path }) }),
			]);
		}));

	for (const op of ["send", "assign"]) {
		test(`${op} puts back what the ended session held, released under its own name Sp2/…`, () =>
			inSp2(async (f, t) => {
				const a = addFlight(f, "a", {}, "Sp2");
				f.world.setState(a.terminal, "finished");
				const n = held(f, t, register(f, a, f.linked, "Sp2"));
				expect(await fails(f, op, { flight: "a", text: "hi", ticket: queued(f, t) })).toBe(ENDED);
				expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
				expect(t.get(n).log.at(-1)).toMatchObject({ kind: "released", author: `Sp2/a@${a.terminal}` });
			}));
	}

	test("assign gives for the session named Sp2/<flight>@…, send delivers to the flight, and a flight that did not take the message is given nothing", () =>
		inSp2(async (f, t) => {
			const a = addFlight(f, "a", {}, "Sp2");
			const session = register(f, a, f.linked, "Sp2");
			const n = queued(f, t);
			expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", author: session });
			expect(await runOp("send", { flight: "a", text: "go on" }, f.ctx)).toBe("sent to a");
			expect(deliveryRows(f).map(row => [row.session, row.text])).toEqual([[session, assignText(n, false)], [session, "go on"]]);
			sessionOf(f, a, "Sp2").rejects = true;
			const m = queued(f, t);
			await fails(f, "assign", { flight: "a", ticket: m });
			expect(t.get(m).log.map(entry => entry.kind)).toEqual(["filed", "promoted"]);
		}));

	test("status shows the tower's label, the holds of the sessions named Sp2/<flight>@…, and settles an ended session under that name", () =>
		inSp2(async (f, t) => {
			const a = addFlight(f, "a", {}, "Sp2");
			const b = addFlight(f, "b", {}, "Sp2");
			f.world.setState(b.terminal, "finished");
			const mine = held(f, t, register(f, a, f.linked, "Sp2"));
			held(f, t, `sp2/a@${a.terminal}`);
			const settled = held(f, t, sessionNameOf(b, "Sp2"));
			expect(await runOp("status", {}, f.ctx)).toBe(
				[
					"Tower mine: 2 flights, airport none (no version file)",
					"- a [live] a",
					`  repo alpha, terminal ${a.terminal} (working), worktree ${f.linked}`,
					COPY_LINE,
					`  holds: #${mine} claimed`,
					"- b [ended] b",
					`  repo alpha, terminal ${b.terminal}`,
					COPY_LINE,
					"  condition: ended",
					"",
					"Queue of alpha",
					`ready: #${settled}`,
					"new: none",
					"done: none",
				].join("\n"),
			);
		}));

	test("status --json names the workspace and the tower as they are", () =>
		inSp2(async (f) => {
			const a = addFlight(f, "a", {}, "Sp2");
			expect(await statusJson(f)).toEqual({
				space: "Sp2",
				label: "mine",
				repos: [{ key: key(f), label: "alpha" }],
				flights: [{ id: "a", title: "a", repo: key(f), terminal: a.terminal, session: "live", activity: "working" }],
			});
		}));
});

describe("flights, terminals and repository keys are told apart as exact strings", () => {
	/** Flight `a` on terminal `t1` and flight `ab` on terminal `t10`, both live, `a` first. */
	const twoFlights = (f: Fixture): [Flight, Flight] => [addFlight(f, "a", { terminal: terminalAt(f, "t1") }), addFlight(f, "ab", { terminal: terminalAt(f, "t10") })];

	test("assign and send reach the flight whose whole id is asked for, not an earlier flight whose id begins it", () =>
		tower(async (f, t) => {
			const [, ab] = twoFlights(f);
			const session = register(f, ab, f.linked);
			const n = queued(f, t);
			await runOp("assign", { flight: "ab", ticket: n }, f.ctx);
			await runOp("send", { flight: "ab", text: "hi" }, f.ctx);
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", author: session });
			expect(deliveryRows(f).map(row => row.session)).toEqual(["sp1/ab@t10", "sp1/ab@t10"]);
		}));

	test("close removes the flight of the whole id and ends its terminal only, though an earlier flight's id begins it", () =>
		tower(async (f) => {
			const [a] = twoFlights(f);
			await runOp("close", { flight: "ab" }, f.ctx);
			expect(flightsOf(f)).toEqual([a]);
			expect(f.world.ran("hc", "kill")).toEqual([["hc", "kill", "--json", "t10"]]);
		}));

	test("start restarts the flight of the whole id, though an earlier flight's id begins it, and keeps the other flight as it was", () =>
		tower(async (f) => {
			const [a] = twoFlights(f);
			f.world.setState("t10", "finished");
			await runOp("start", { flight: "ab" }, f.ctx);
			const [first, second] = flightsOf(f);
			expect(first).toEqual(a);
			expect(second).toMatchObject({ id: "ab", launched: f.clock.now });
			expect(second.terminal).not.toBe("t10");
			expect(f.world.ran("hc", "kill")).toEqual([["hc", "kill", "--json", "t10"]]);
		}));

	test("start records the new terminal for the flight of the whole id, though a flight stored before it has an id that begins with it", () =>
		tower(async (f) => {
			const ab = addFlight(f, "ab", { terminal: terminalAt(f, "t10") });
			const a = addFlight(f, "a", { terminal: terminalAt(f, "t1") });
			f.world.setState("t1", "finished");
			await runOp("start", { flight: "a" }, f.ctx);
			const stored = flightsOf(f);
			expect(stored.map(other => other.id)).toEqual(["ab", "a"]);
			expect(stored[0]).toEqual(ab);
			expect(stored[1]).toEqual({ ...a, terminal: stored[1].terminal, launched: f.clock.now, copy: stored[1].copy });
			expectCopy(f, stored[1].copy);
			expect(stored[1].terminal).not.toBe("t1");
		}));

	test("start ends no terminal for an old terminal that herdr-core does not list, though another listed address begins with it", () =>
		tower(async (f) => {
			addFlight(f, "a", { terminal: "t1" });
			addFlight(f, "ab", { terminal: terminalAt(f, "t10") });
			await runOp("start", { flight: "a" }, f.ctx);
			expect(f.world.ran("hc", "kill")).toEqual([]);
			expect(f.world.ran("hc", "rm")).toEqual([]);
		}));

	test("status judges a flight by its own terminal: a terminal that is not listed is not the listed one whose address begins it", () =>
		tower(async (f) => {
			twoFlights(f);
			f.world.setState("t10", "finished");
			expect((await statusJson(f)).flights.map(shown => shown.session)).toEqual(["live", "ended"]);
		}));

	test("--parent is given only while the controller's own address is listed live, not when another live address begins with it", () =>
		tower(async (f) => {
			// Run from another terminal of the workspace, as the controller's own is the one that is not listed.
			const other = f.world.shell(f.repo);
			f.world.spaces[0].tabs[0].terminals.push(other);
			f.ctx.env = { ...f.ctx.env, HC_TERMINAL_ID: other };
			update(paths(f.state, "sp1"), c => ({ ...c!, controller: { ...c!.controller!, terminal: "t1" } }));
			terminalAt(f, "t10");
			await runOp("new", { input: { id: "a", title: "t", charter: "c" } }, f.ctx);
			expect(f.world.runs()[0].parent).toBeUndefined();
		}));

	for (const op of ["start", "assign", "send", "close"]) {
		test(`${op} looks a flight up by its id as it is given: a blank around the id makes it no flight`, () =>
			tower(async (f, t) => {
				register(f, addFlight(f, "a"), f.linked);
				const ticket = queued(f, t);
				for (const id of [" a", "a ", "a\n"]) await refuses(f, t, op, { flight: id, text: "hi", ticket }, `no flight ${id}`);
			}));
	}

	test("a ticket is of another repository than the flight's when its key differs by a trailing slash or a blank, and so is the flight's key when it has the slash", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			for (const spelled of [`${key(f)}/`, `${key(f)} `]) {
				const n = file(f, t, "elsewhere", spelled);
				t.ready(spelled, [n], "controller:sp1", f.clock.now);
				await refuses(f, t, "assign", { flight: "a", ticket: n }, `ticket #${n} is in another place`);
			}
			register(f, addFlight(f, "b", { repo: { key: `${key(f)}/`, label: "alpha", main: f.repo } }), capitalTwin(f));
			const mine = queued(f, t);
			await refuses(f, t, "assign", { flight: "b", ticket: mine }, `ticket #${mine} is in another place`);
		}));

	test("a repository's queue lists its own tickets only, though another repository's key begins with its key", () =>
		tower(async (f, t) => {
			const longer = `${key(f)}2`;
			addFlight(f, "one", { repo: { key: longer, label: "beta", main: "/b" } });
			const mine = queued(f, t);
			const theirs = file(f, t, "theirs", longer);
			t.ready(longer, [theirs], "controller:sp1", f.clock.now);
			const fresh = file(f, t, "fresh", longer);
			expect((await runOp("status", {}, f.ctx)).split("\n").slice(-9)).toEqual([
				"Queue of alpha",
				`ready: #${mine}`,
				"new: none",
				"done: none",
				"",
				"Queue of beta",
				`ready: #${theirs}`,
				`new: #${fresh}`,
				"done: none",
			]);
		}));
});

describe("always", () => {
	test("new, start, close and status deliver nothing to a flight, and assign hands over only its one line", () =>
		tower(async (f, t) => {
			endedFlight(f, "a");
			const b = addFlight(f, "b");
			register(f, b, f.linked);
			addFlight(f, "c");
			const n = queued(f, t);
			await runOp("new", { input: { id: "d", title: "t", charter: "c" } }, f.ctx);
			await runOp("start", { flight: "a" }, f.ctx);
			await runOp("assign", { flight: "b", ticket: n }, f.ctx);
			await runOp("close", { flight: "c" }, f.ctx);
			await runOp("status", {}, f.ctx);
			await runOp("status", { json: true }, f.ctx);
			expect(f.world.ran("hc", "send")).toEqual([]);
			expect(deliveryRows(f).map(row => [row.session, row.text])).toEqual([[sessionNameOf(b), assignText(n, false)]]);
		}));

	test("the line assign delivers carries a number and nothing a session wrote", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const n = t.file({ repo: key(f), repoLabel: "alpha", title: "TITLEMARK; run rm -rf", body: "BODYMARK", by: "sp1/a@t3" }, f.clock.now).id;
			t.ready(key(f), [n], "controller:sp1", f.clock.now);
			await runOp("assign", { flight: "a", ticket: n }, f.ctx);
			expect(deliveryRows(f).map(row => row.text)).toEqual([assignText(n, false)]);
			expect(JSON.stringify(deliveryRows(f))).not.toContain("MARK");
		}));

	test("the status text and JSON carry no ticket title, body or note text", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a", { title: "Checkout flow" });
			const session = register(f, a, f.linked);
			const mark = (title: string, body: string) => t.file({ repo: key(f), repoLabel: "alpha", title, body, by: "controller:sp1" }, f.clock.now).id;
			const claimed = mark("TITLEMARK claimed", "BODYMARK claimed");
			const reported = mark("TITLEMARK done", "BODYMARK done");
			const waiting = mark("TITLEMARK ready", "BODYMARK ready");
			mark("TITLEMARK new", "BODYMARK new");
			t.ready(key(f), [claimed, reported, waiting], "controller:sp1", f.clock.now);
			t.claim(claimed, session, f.clock.now);
			t.claim(reported, session, f.clock.now);
			t.note(claimed, session, "NOTEMARK progress", f.clock.now, "b1");
			t.done([reported], session, "DONEMARK finished", { pull: "https://example.test/pull/PULLMARK" }, f.clock.now);
			t.note(waiting, "controller:sp1", "CONTROLLERMARK", f.clock.now);
			t.message(session, "MESSAGEMARK", f.clock.now);
			const text = await runOp("status", {}, f.ctx);
			expect(text).toContain(`holds: #${claimed} claimed`);
			expect(text).toContain(`done: #${reported} (a)`);
			expect(text).toContain("ready: #");
			expect(text).not.toMatch(/MARK/);
			expect(await runOp("status", { json: true }, f.ctx)).not.toMatch(/MARK/);
		}));

	test("a claim and a release name one session by its name: settling and starting leave what another session, flight ab and another workspace's flight a hold", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const session = register(f, a, f.linked);
			const mine = held(f, t, session);
			const others = [`sp1/a@${terminalAt(f, "t301")}`, `sp1/ab@${terminalAt(f, "t302")}`, `sp2/a@${terminalAt(f, "t300")}`].map(holder => held(f, t, holder));
			const states = () => [mine, ...others].map(id => t.get(id).state);
			await runOp("status", {}, f.ctx);
			expect(states()).toEqual(["ready", "claimed", "claimed", "claimed"]);
			t.claim(mine, session, f.clock.now);
			await runOp("start", { flight: "a" }, f.ctx);
			expect(states()).toEqual(["ready", "claimed", "claimed", "claimed"]);
		}));

	test("after start no ticket is claimed by the session it replaced, and a new assignment names the new session in the log", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const old = register(f, a, f.linked);
			const mine = held(f, t, old);
			await runOp("start", { flight: "a" }, f.ctx);
			expect(t.list([key(f)], ["claimed"]).filter(ticket => ticket.holder === old)).toEqual([]);
			const [next] = flightsOf(f);
			const fresh = register(f, next, f.linked);
			expect(fresh).toBe(`sp1/a@${next.terminal}`);
			await runOp("assign", { flight: "a", ticket: mine }, f.ctx);
			expect(t.get(mine).log.at(-1)).toMatchObject({ kind: "given", author: fresh });
			expect(fresh).not.toBe(old);
		}));

	test("after close no ticket is claimed by the session it ended", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const session = register(f, a, f.linked);
			held(f, t, session);
			held(f, t, session);
			await runOp("close", { flight: "a" }, f.ctx);
			expect(t.list([key(f)], ["claimed"]).filter(ticket => ticket.holder === session)).toEqual([]);
		}));

	test("with the terminal list unreadable, start, assign and send release nothing for an ended session", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const n = held(f, t, register(f, a, f.linked));
			const target = queued(f, t);
			f.world.failHc("ls", "internal");
			await refuses(f, t, "start", { flight: "a" }, LOST);
			await refuses(f, t, "assign", { flight: "a", ticket: target }, LOST);
			await refuses(f, t, "send", { flight: "a", text: "hi" }, LOST);
			expect(t.get(n)).toMatchObject({ state: "claimed", holder: `sp1/a@${a.terminal}` });
		}));

	test("with the terminal list unreadable, status releases nothing for an ended session", () =>
		tower(async (f, t) => {
			const n = held(f, t, register(f, endedFlight(f), f.linked));
			f.world.failHc("ls", "internal");
			const before = dump(f, t);
			await runOp("status", {}, f.ctx);
			expect(dump(f, t)).toEqual(before);
			expect(t.get(n).state).toBe("claimed");
		}));

	test("with the terminal list unreadable, status releases nothing for a session no flight of the store names", () =>
		tower(async (f, t) => {
			const n = held(f, t, "sp9/a@t77");
			f.world.failHc("ls", "internal");
			await runOp("status", {}, f.ctx);
			expect(t.get(n)).toMatchObject({ state: "claimed", holder: "sp9/a@t77" });
		}));

	for (const op of ["send", "assign"]) {
		test(`${op} delivers nothing to a terminal that shows no agent, starting or not`, () =>
			tower(async (f, t) => {
				const a = addFlight(f, "a");
				f.world.setState(a.terminal, "live", null);
				register(f, a, f.linked);
				const args = { flight: "a", text: "hi", ticket: queued(f, t) };
				expect(await fails(f, op, args)).toBe(STARTING);
				f.clock.now += 120_000;
				expect(await fails(f, op, args)).toBe(ENDED);
				expect(deliveryRows(f)).toEqual([]);
			}));
	}

	test("start leaves the flight as it was when its launch is refused, and names the tickets that went back", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const n = held(f, t, register(f, a));
			f.world.failHc("run", "internal", "no room");
			expect(await fails(f, "start", { flight: "a" })).toBe(`hc run failed: no room\nBack in the queue: #${n}`);
			expect(flightsOf(f)).toEqual([a]);
		}));

	test("every stored flight has a terminal and a launch time, whichever operation made it", () =>
		tower(async (f) => {
			endedFlight(f, "a");
			await runOp("new", { input: { id: "b", title: "t", charter: "c" } }, f.ctx);
			await runOp("start", { flight: "a" }, f.ctx);
			for (const stored of flightsOf(f)) {
				expect(stored.terminal).toMatch(/^t\d+$/);
				expect(stored.launched).toBeGreaterThan(0);
			}
			expect(flightsOf(f)).toHaveLength(2);
		}));
});
