import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { mayTake } from "../../../core/store/tickets/names.ts";
import { type Flight, load, paths } from "../../../core/store/store.ts";
import { type Fixture, addFlight, asController, deliveryRows, disarm, git, register, sessionOf, ticketsOf, gitSandbox } from "../../../testing/world.ts";
import { giveTowers, runOp, staffed } from "../../../testing/program-world.ts";
import { assignText, envelope } from "../../../core/format/text.ts";
import { COULD_NOT, ELSEWHERE, ENDED, LOST, NOT_ARMED, NOT_TAKEN, STARTING, capitalTwin, endedFlight, fails, file, held, key, queued, refuses, registerEmpty, repoAt, sessionNameOf, statusJson, terminalAt, tower } from "../../../testing/flight-ops.ts";

gitSandbox();

describe("assign", () => {
	const TEXT_BOUNDS = "assign needs a text of at most 2000 characters, with no control character or line separator but newline and tab";
	const TEXT_TAGS = "assign needs a text with no <hc> or <system-…> tag";
	const ALSO = (other: string): string => `; it was assigned to ${other} too, which has not claimed it: tell its pilot with \`flight send\``;

	test("an unreadable terminal list fails with hc's error and changes nothing", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			register(f, a, f.linked);
			const n = queued(f, t);
			f.world.failHc("ls", "internal");
			await refuses(f, t, "assign", { flight: "a", ticket: n }, LOST);
		}));

	test("a flight that is starting is refused, and nothing is delivered", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			f.world.setState(a.terminal, "live", null);
			register(f, a, f.linked);
			const n = queued(f, t);
			await refuses(f, t, "assign", { flight: "a", ticket: n }, STARTING);
		}));

	const gone: [string, (f: Fixture, a: Flight) => void][] = [
		["a finished terminal", (f, a) => f.world.setState(a.terminal, "finished")],
		["a terminal that is gone", (f, a) => f.world.setState(a.terminal, "gone")],
		["a live terminal with no agent for 120 000 ms", (f, a) => {
			f.world.setState(a.terminal, "live", null);
			f.clock.now += 120_000;
		}],
	];
	for (const [name, arrange] of gone) {
		test(`a flight with ${name} is refused as having no live session, after its tickets are put back`, () =>
			tower(async (f, t) => {
				const a = addFlight(f, "a");
				const session = register(f, a, f.linked);
				const heldN = held(f, t, session);
				const n = queued(f, t);
				arrange(f, a);
				expect(await fails(f, "assign", { flight: "a", ticket: n })).toBe(ENDED);
				expect(t.get(heldN)).toMatchObject({ state: "ready", holder: null });
				expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
				expect(deliveryRows(f)).toEqual([]);
			}));
	}

	test("a live flight with no session row is refused as still starting until 120 000 ms after its launch", () =>
		tower(async (f, t) => {
			addFlight(f, "a");
			f.clock.now += 119_999;
			await refuses(f, t, "assign", { flight: "a", ticket: queued(f, t) }, STARTING);
		}));

	test("a live flight with no session row 120 000 ms after its launch is refused as not having reported in", () =>
		tower(async (f, t) => {
			addFlight(f, "a");
			f.clock.now += 120_000;
			await refuses(f, t, "assign", { flight: "a", ticket: queued(f, t) }, "flight a's session did not report in: close the flight and make it again");
		}));

	test("a live flight whose session row names no worktree is refused as still starting", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"));
			await refuses(f, t, "assign", { flight: "a", ticket: queued(f, t) }, STARTING);
		}));

	test("a live flight whose worktree is the main checkout is refused as having got no worktree", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.repo);
			await refuses(f, t, "assign", { flight: "a", ticket: queued(f, t) }, "flight a got no worktree: start it again");
		}));

	test("a live flight whose worktree another live flight of the tower works in is refused, for the user to decide", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const b = addFlight(f, "b");
			register(f, b, f.linked);
			await refuses(f, t, "assign", { flight: "a", ticket: queued(f, t) }, `flight a shares its worktree ${f.linked} with b (${b.terminal}): bring it to the user`);
		}));

	test("another tower's flight in the same worktree is named with its tower", () =>
		tower(async (f, t) => {
			f.world.space("sp2", f.repo);
			await giveTowers(f.ctx, false);
			register(f, addFlight(f, "a"), f.linked);
			const b = addFlight(f, "b", {}, "sp2");
			register(f, b, f.linked, "sp2");
			const label = load(paths(f.state, "sp2"))!.label;
			await refuses(f, t, "assign", { flight: "a", ticket: queued(f, t) }, `flight a shares its worktree ${f.linked} with b of the ${label} tower (${b.terminal}): bring it to the user`);
			fs.writeFileSync(paths(f.state, "sp2").store, "{");
			await refuses(f, t, "assign", { flight: "a", ticket: queued(f, t) }, `flight a shares its worktree ${f.linked} with b of another workspace (${b.terminal}): bring it to the user`);
		}));

	test("a worktree that only an ended session's row names as well is no reason to refuse", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			register(f, endedFlight(f, "b"), f.linked);
			expect(await runOp("assign", { flight: "a", ticket: queued(f, t) }, f.ctx)).toMatch(/^assigned #\d+ to a$/);
		}));

	test("a send to a flight in a shared worktree is refused, the controller's for the user to decide and a peer's with the controller to message", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const b = addFlight(f, "b");
			register(f, b, f.linked);
			await refuses(f, t, "send", { flight: "a", text: "a task" }, `flight a shares its worktree ${f.linked} with b (${b.terminal}): bring it to the user`);
			addFlight(f, "c");
			f.ctx.env = { ...f.ctx.env, AIRPORT_FLIGHT: "c", AIRPORT_SPACE: "sp1" };
			await refuses(f, t, "send", { flight: "a", text: "a note" }, `flight a shares its worktree ${f.linked} with b (${b.terminal}): send it to the controller instead`);
		}));

	test("a flight of another tower with the same id is another flight", () =>
		tower(async (f, t) => {
			f.world.space("sp2", f.repo);
			await giveTowers(f.ctx, false);
			register(f, addFlight(f, "a"), f.linked);
			const twin = addFlight(f, "a", {}, "sp2");
			register(f, twin, f.linked, "sp2");
			const label = load(paths(f.state, "sp2"))!.label;
			await refuses(f, t, "assign", { flight: "a", ticket: queued(f, t) }, `flight a shares its worktree ${f.linked} with a of the ${label} tower (${twin.terminal}): bring it to the user`);
		}));

	test("status shows each flight of a shared worktree as shared", () =>
		tower(async (f) => {
			register(f, addFlight(f, "a"), f.linked);
			register(f, addFlight(f, "b"), f.linked);
			register(f, addFlight(f, "c"), capitalTwin(f));
			expect((await statusJson(f)).flights.map(view => [view.id, view.condition])).toEqual([["a", "shared"], ["b", "shared"], ["c", undefined]]);
		}));

	const placing: [string, (f: Fixture, a: Flight) => void, string][] = [
		["no session row", () => {}, STARTING],
		["a session row that names no worktree", (f, a) => void register(f, a), STARTING],
		["a session row that names the main checkout", (f, a) => void register(f, a, f.repo), "flight a got no worktree: start it again"],
		["a session row whose worktree is an empty string", registerEmpty, STARTING],
	];
	for (const [name, arrange, message] of placing) {
		test(`a live flight with ${name} gets that refusal, whatever is wrong with the ticket`, () =>
			tower(async (f, t) => {
				arrange(f, addFlight(f, "a"));
				const elsewhere = file(f, t, "elsewhere", ELSEWHERE);
				t.ready(ELSEWHERE, [elsewhere], "controller:sp1", f.clock.now);
				const closed = queued(f, t);
				t.closeTicket(closed, "controller:sp1", "dropped", f.clock.now);
				const taken = queued(f, t);
				t.claim(taken, "sp1/b@t9", f.clock.now);
				for (const ticket of [elsewhere, closed, taken, 99]) await refuses(f, t, "assign", { flight: "a", ticket }, message);
			}));
	}

	test("a flight whose session has ended gets that refusal, not the one about its session row or worktree", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const elsewhere = file(f, t, "elsewhere", ELSEWHERE);
			t.ready(ELSEWHERE, [elsewhere], "controller:sp1", f.clock.now);
			await refuses(f, t, "assign", { flight: "a", ticket: elsewhere }, ENDED);
			register(f, a, f.repo);
			await refuses(f, t, "assign", { flight: "a", ticket: elsewhere }, ENDED);
		}));

	test("a flight that is starting and has no session row is refused as still starting, not as having no session that reported in", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			f.world.setState(a.terminal, "live", null);
			await refuses(f, t, "assign", { flight: "a", ticket: queued(f, t) }, STARTING);
		}));

	test("a ticket of another repository is refused", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const n = file(f, t, "elsewhere", ELSEWHERE);
			t.ready(ELSEWHERE, [n], "controller:sp1", f.clock.now);
			await refuses(f, t, "assign", { flight: "a", ticket: n }, `ticket #${n} is in another place`);
		}));

	test("the repository is checked before the ticket's state and holder: a closed ticket or a held ticket of another repository gets the repository's message", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const closed = file(f, t, "closed", ELSEWHERE);
			t.closeTicket(closed, "controller:sp1", "dropped", f.clock.now);
			const claimed = file(f, t, "claimed", ELSEWHERE);
			t.ready(ELSEWHERE, [claimed], "controller:sp1", f.clock.now);
			t.claim(claimed, "sp1/b@t9", f.clock.now);
			await refuses(f, t, "assign", { flight: "a", ticket: closed }, `ticket #${closed} is in another place`);
			await refuses(f, t, "assign", { flight: "a", ticket: claimed }, `ticket #${claimed} is in another place`);
		}));

	test("an unknown ticket is refused with the store's message", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			await refuses(f, t, "assign", { flight: "a", ticket: 99 }, "no ticket #99");
		}));

	test("a claimed ticket another flight's session holds is refused while that flight is listed, while a done ticket it reported is assigned: nothing delivered for the claimed one", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const theirs = sessionNameOf(addFlight(f, "b"));
			const claimed = held(f, t, theirs);
			const reported = held(f, t, theirs);
			t.done([reported], theirs, "finished", {}, f.clock.now);
			await refuses(f, t, "assign", { flight: "a", ticket: claimed }, `ticket #${claimed} is held by ${theirs}: ask its pilot to let it go`);
			expect(await runOp("assign", { flight: "a", ticket: reported }, f.ctx)).toBe(`assigned #${reported} to a`);
		}));

	test("a claimed ticket held by a session of another workspace whose terminal is live is refused as a flight of another tower, while a done ticket it reported is assigned", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const theirs = `sp2/b@${terminalAt(f, "t9")}`;
			const claimed = held(f, t, theirs);
			const reported = held(f, t, theirs);
			t.done([reported], theirs, "finished", {}, f.clock.now);
			await refuses(f, t, "assign", { flight: "a", ticket: claimed }, `ticket #${claimed} is held by ${theirs}, a flight of another tower: bring it to the user`);
			expect(await runOp("assign", { flight: "a", ticket: reported }, f.ctx)).toBe(`assigned #${reported} to a`);
		}));

	for (const [name, arrange] of [["finished", (f: Fixture) => f.world.setState("t9", "finished")], ["gone", (f: Fixture) => void f.world.terminals.delete("t9")]] as const) {
		test(`a ticket held or reported done by a session of another workspace whose terminal is ${name} is assigned: a claim is put back first, a done report stays`, () =>
			tower(async (f, t) => {
				const session = register(f, addFlight(f, "a"), f.linked);
				const theirs = `sp2/b@${terminalAt(f, "t9")}`;
				const claimed = held(f, t, theirs);
				const reported = held(f, t, theirs);
				t.done([reported], theirs, "finished", {}, f.clock.now);
				arrange(f);
				expect(await runOp("assign", { flight: "a", ticket: claimed }, f.ctx)).toBe(`assigned #${claimed} to a\nBack in the queue: #${claimed}`);
				expect(t.get(claimed)).toMatchObject({ state: "ready", holder: null });
				expect(t.get(claimed).log.slice(-2)).toMatchObject([{ kind: "released", author: theirs, text: "the flight's session ended" }, { kind: "given", author: session }]);
				expect(await runOp("assign", { flight: "a", ticket: reported }, f.ctx)).toBe(`assigned #${reported} to a`);
				expect(t.get(reported)).toMatchObject({ state: "done", holder: theirs });
				expect(t.get(reported).log.at(-1)).toMatchObject({ kind: "given", author: session });
			}));
	}

	test("a ticket reported done by a listed flight whose session has ended is assigned to another flight without closing the reporting flight", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const theirs = sessionNameOf(endedFlight(f, "b"));
			const reported = held(f, t, theirs);
			t.done([reported], theirs, "finished", {}, f.clock.now);
			expect(await runOp("assign", { flight: "a", ticket: reported }, f.ctx)).toBe(`assigned #${reported} to a`);
		}));

	test("a claim of a listed flight's ended session is put back by assign itself, with the reason status writes, and then handed over", () =>
		tower(async (f, t) => {
			const session = register(f, addFlight(f, "a"), f.linked);
			const theirs = sessionNameOf(endedFlight(f, "b"));
			const claimed = held(f, t, theirs);
			expect(await runOp("assign", { flight: "a", ticket: claimed }, f.ctx)).toBe(`assigned #${claimed} to a\nBack in the queue: #${claimed}`);
			expect(t.get(claimed)).toMatchObject({ state: "ready", holder: null });
			expect(t.get(claimed).log.slice(-2)).toMatchObject([{ kind: "released", author: theirs, text: "the flight's session ended" }, { kind: "given", author: session }]);
			expect(deliveryRows(f)).toHaveLength(1);
		}));

	test("a claim of a listed flight whose session is still starting is not put back: assign refuses it and nothing is released", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const starting = addFlight(f, "b", { launched: f.clock.now });
			f.world.setState(starting.terminal, "live", null);
			const theirs = sessionNameOf(starting);
			const claimed = held(f, t, theirs);
			await refuses(f, t, "assign", { flight: "a", ticket: claimed }, `ticket #${claimed} is held by ${theirs}: ask its pilot to let it go`);
		}));

	test("a claim the flight being told lands after the judgement is assigned: the message is delivered, no put-back is named, and the log ends with its claim and the hand-over", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const session = register(f, a, f.linked);
			const old = sessionNameOf(endedFlight(f, "c"));
			const n = held(f, t, old);
			// While the message is handed over, the ended holder gives the ticket up and the flight being told claims it.
			sessionOf(f, a).onSettle = () => {
				t.release(n, old, old, "gave it up", f.clock.now);
				t.claim(n, session, f.clock.now);
			};
			expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
			expect(deliveryRows(f).map(row => row.state)).toEqual(["delivered"]);
			expect(t.get(n)).toMatchObject({ state: "claimed", holder: session });
			expect(t.get(n).log.slice(-2)).toMatchObject([{ kind: "claimed", author: session }, { kind: "given", author: session }]);
		}));

	test("a ticket held or reported done by a session of a closed flight is assigned: a claim is put back first, a done report stays", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const session = register(f, a, f.linked);
			const claimed = held(f, t, "sp1/gone@t9");
			const reported = held(f, t, "sp1/gone@t9");
			t.done([reported], "sp1/gone@t9", "finished", {}, f.clock.now);
			expect(await runOp("assign", { flight: "a", ticket: claimed }, f.ctx)).toBe(`assigned #${claimed} to a\nBack in the queue: #${claimed}`);
			expect(t.get(claimed)).toMatchObject({ state: "ready", holder: null });
			expect(t.get(claimed).log.slice(-2)).toMatchObject([{ kind: "released", author: "sp1/gone@t9", text: "the flight's session ended" }, { kind: "given", author: session }]);
			expect(await runOp("assign", { flight: "a", ticket: reported }, f.ctx)).toBe(`assigned #${reported} to a`);
			expect(t.get(reported)).toMatchObject({ state: "done", holder: "sp1/gone@t9" });
			expect(t.get(reported).log.at(-1)).toMatchObject({ kind: "given", author: session });
		}));

	test("a claimed ticket held by a closed flight's session of this workspace whose terminal still runs is refused until that terminal is not live, while a done ticket it reported is assigned immediately", () =>
		tower(async (f, t) => {
			const session = register(f, addFlight(f, "a"), f.linked);
			const theirs = `sp1/gone@${terminalAt(f, "t9")}`;
			const claimed = held(f, t, theirs);
			const reported = held(f, t, theirs);
			t.done([reported], theirs, "finished", {}, f.clock.now);
			await refuses(f, t, "assign", { flight: "a", ticket: claimed }, `ticket #${claimed} is held by ${theirs}, whose terminal t9 may still run: end it in Herdr`);
			expect(await runOp("assign", { flight: "a", ticket: reported }, f.ctx)).toBe(`assigned #${reported} to a`);
			expect(t.get(claimed).log.map(entry => entry.kind)).not.toContain("released");
			f.world.setState("t9", "finished");
			expect(await runOp("assign", { flight: "a", ticket: claimed }, f.ctx)).toBe(`assigned #${claimed} to a\nBack in the queue: #${claimed}`);
			expect(t.get(claimed)).toMatchObject({ state: "ready", holder: null });
			expect(t.get(claimed).log.slice(-2)).toMatchObject([{ kind: "released", author: theirs, text: "the flight's session ended" }, { kind: "given", author: session }]);
		}));

	test("a claim assign put back whose hand-over then records nothing says it is back in the queue after the told-of message: another pilot's claim between the put-back and the hand-over is not overwritten", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			register(f, a, f.linked);
			const theirs = register(f, addFlight(f, "b"));
			const n = held(f, t, "sp1/gone@t9");
			// The first read of the clock after the put-back is the hand-over's: another pilot claims the ticket just before it.
			const now = f.ctx.now;
			f.ctx.now = () => {
				if (t.get(n).state === "ready") t.claim(n, theirs, f.clock.now);
				return now();
			};
			expect(await fails(f, "assign", { flight: "a", ticket: n })).toBe(
				`told a of #${n}, but ${theirs} holds it now: nothing was recorded; tell a's pilot with \`flight send\` that #${n} is not its ticket\nBack in the queue: #${n}`,
			);
			expect(t.get(n).log.map(entry => entry.kind)).toEqual(["filed", "promoted", "claimed", "released", "claimed"]);
		}));

	test("a ticket the flight's own session holds is assigned again, and stays claimed", () =>
		tower(async (f, t) => {
			const session = register(f, addFlight(f, "a"), f.linked);
			const mine = held(f, t, session);
			expect(await runOp("assign", { flight: "a", ticket: mine }, f.ctx)).toBe(`assigned #${mine} to a`);
			expect(t.get(mine)).toMatchObject({ state: "claimed", holder: session });
			expect(t.get(mine).log.at(-1)).toMatchObject({ kind: "given", author: session });
		}));

	test("a closed ticket is refused with the store's message", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const n = queued(f, t);
			t.closeTicket(n, "controller:sp1", "merged", f.clock.now);
			await refuses(f, t, "assign", { flight: "a", ticket: n }, `ticket #${n} is closed`);
		}));

	test("an assign delivers assignText inside the envelope and answers after the row is delivered; the given entry is written after it", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const session = register(f, a, f.linked);
			const n = queued(f, t);
			const seen: string[][] = [];
			sessionOf(f, a).onSettle = () => seen.push(t.get(n).log.map(entry => entry.kind));
			expect(await runOp("assign", { flight: "a", ticket: n, text: "go" }, f.ctx)).toBe(`assigned #${n} to a`);
			const [row] = deliveryRows(f);
			expect(row).toMatchObject({ session, sender: "controller", text: assignText(n, false, "go"), state: "delivered" });
			expect(sessionOf(f, a).calls.map(call => call.message)).toEqual([envelope("controller", row.nonce, assignText(n, false, "go"))]);
			expect(seen).toEqual([["filed", "promoted"]]);
			expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
			expect(t.get(n).log.filter(entry => entry.kind === "given")).toEqual([{ type: "log", ticket: n, kind: "given", author: session, text: "go", at: f.clock.now }]);
		}));

	test("a new ticket is refused until it is promoted: nothing delivered or recorded", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const n = file(f, t);
			await refuses(f, t, "assign", { flight: "a", ticket: n }, `ticket #${n} is new: promote it with \`ticket ready\` first`);
		}));

	test("the controller's text follows a blank line in the delivered message, trimmed, and is kept in the given entry", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			register(f, a, f.linked);
			const n = queued(f, t);
			await runOp("assign", { flight: "a", ticket: n, text: "  Start with the parser.\nThen the lexer.  " }, f.ctx);
			expect(deliveryRows(f).map(row => row.text)).toEqual([
				`Ticket #${n} has been assigned to you. Read it with \`ticket read\`, and claim it with \`ticket claim\` when you start work.\n\nStart with the parser.\nThen the lexer.`,
			]);
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", text: "Start with the parser.\nThen the lexer." });
		}));

	test("a done ticket is sent back, keeping its state, pull request and branch: the answer says so after the row is delivered, and one sent back entry records it", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const session = register(f, a, f.linked);
			const n = held(f, t, "sp1/a@t3");
			t.done([n], "sp1/a@t3", "finished", { pull: "https://example.test/pull/7", branch: "b1" }, f.clock.now);
			const seen: string[][] = [];
			sessionOf(f, a).onSettle = () => seen.push(t.get(n).log.map(entry => entry.kind));
			expect(await runOp("assign", { flight: "a", ticket: n, text: "Check the review." }, f.ctx)).toBe(`sent #${n} back to a`);
			expect(t.get(n)).toMatchObject({ state: "done", holder: "sp1/a@t3", pull: "https://example.test/pull/7", branch: "b1" });
			expect(t.get(n).log.filter(entry => entry.kind === "sent back")).toMatchObject([{ author: session, text: "Check the review." }]);
			expect(seen.map(kinds => kinds.includes("sent back"))).toEqual([false]);
			const [row] = deliveryRows(f);
			expect([row.state, row.text]).toEqual(["delivered", `Ticket #${n} is back with you after it was reported done. Read the controller's newest note with \`ticket read\`, claim it again with \`ticket claim\` when you start, and report with \`ticket done\` again.\n\nCheck the review.`]);
		}));

	test("a ticket that waits for an open one is assigned as any other: what it waits for is a record, never a gate", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			register(f, a, f.linked);
			const first = queued(f, t);
			const n = queued(f, t);
			t.after(n, [first], f.clock.now);
			expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
			expect(t.get(n)).toMatchObject({ state: "ready", after: [{ id: first, state: "ready" }] });
		}));

	test("a done ticket another flight reported, whose flight is closed, is a first assignment: the flight is told it has been assigned", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const session = register(f, a, f.linked);
			const n = held(f, t, "sp1/b@t9");
			t.done([n], "sp1/b@t9", "finished", { pull: "https://example.test/pull/7", branch: "b1" }, f.clock.now);
			expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
			expect(t.get(n)).toMatchObject({ state: "done", holder: "sp1/b@t9" });
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", author: session });
			expect(deliveryRows(f).map(row => [row.session, row.text])).toEqual([[session, assignText(n, false)]]);
		}));

	test("a text of 2000 code points is delivered and recorded, and one of 2001 is refused: nothing delivered or recorded", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const session = register(f, a, f.linked);
			const [fits, over] = [queued(f, t), queued(f, t)];
			const text = "😀".repeat(2000);
			await runOp("assign", { flight: "a", ticket: fits, text }, f.ctx);
			expect(t.get(fits).log.at(-1)).toMatchObject({ kind: "given", author: session, text });
			expect(deliveryRows(f).map(row => row.text.endsWith(`\n\n${text}`))).toEqual([true]);
			await refuses(f, t, "assign", { flight: "a", ticket: over, text: `${text}😀` }, TEXT_BOUNDS);
		}));

	test("an assign text of 51 lines and one of 60 are delivered whole and recorded: there is no limit of lines", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			register(f, a, f.linked);
			const [first, second] = [queued(f, t), queued(f, t)];
			const lines = (count: number): string => Array.from({ length: count }, (_, i) => `line ${i}`).join("\n");
			await runOp("assign", { flight: "a", ticket: first, text: lines(51) }, f.ctx);
			await runOp("assign", { flight: "a", ticket: second, text: lines(60) }, f.ctx);
			const rows = deliveryRows(f);
			expect(rows.map(row => row.state)).toEqual(["delivered", "delivered"]);
			expect(rows[0].text.endsWith(`\n\n${lines(51)}`)).toBe(true);
			expect(rows[1].text.endsWith(`\n\n${lines(60)}`)).toBe(true);
			expect(t.get(second).log.at(-1)).toMatchObject({ kind: "given", text: lines(60) });
		}));

	test("a text with a control character but newline and tab is refused, and one with a tab and a line break is delivered: nothing delivered or recorded", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const n = queued(f, t);
			for (const text of ["a\u0000b", "a\u001bb", "a\rb", "a\u007fb", "a\u0085b", "a\u2028b", "a\u2029b"]) await refuses(f, t, "assign", { flight: "a", ticket: n, text }, TEXT_BOUNDS);
			await runOp("assign", { flight: "a", ticket: n, text: "a\tb\nc" }, f.ctx);
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", text: "a\tb\nc" });
		}));

	test("a text with an <hc> or <system-notice> tag, in any case and closing or not, is refused: nothing delivered or recorded", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const n = queued(f, t);
			for (const text of ["<hc>", "a </hc> b", "<system-notice>", "<SYSTEM-NOTICE x>", "<Hc", "<system-reminder>", "x</System-Other", "< hc>", "<\u200Bsystem-notice>", "< / hc>", "<\u200B/\u200Bhc>", "<\n/ system-x"]) await refuses(f, t, "assign", { flight: "a", ticket: n, text }, TEXT_TAGS);
		}));

	test("the text is checked first: before the flight is looked up, nothing is listed or delivered", () =>
		tower(async (f, t) => {
			const n = queued(f, t);
			expect(await fails(f, "assign", { flight: "zz", ticket: n, text: "a\u0000b" })).toBe(TEXT_BOUNDS);
			expect(await fails(f, "assign", { flight: "zz", ticket: n, text: "<hc>" })).toBe(TEXT_TAGS);
			expect([f.world.ran("hc", "ls"), deliveryRows(f)]).toEqual([[], []]);
		}));

	test("a ticket another flight claims while the flight is taking the message is not recorded: the command fails and names its holder", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			register(f, a, f.linked);
			const theirs = register(f, addFlight(f, "b"));
			const n = queued(f, t);
			sessionOf(f, a).onSettle = () => {
				t.claim(n, theirs, f.clock.now);
			};
			expect(await fails(f, "assign", { flight: "a", ticket: n })).toBe(`told a of #${n}, but ${theirs} holds it now: nothing was recorded; tell a's pilot with \`flight send\` that #${n} is not its ticket`);
			expect(deliveryRows(f)).toHaveLength(1);
			expect(t.get(n)).toMatchObject({ state: "claimed", holder: theirs });
			expect(t.get(n).log.map(entry => entry.kind)).toEqual(["filed", "promoted", "claimed"]);
		}));

	test("a done ticket reclaimed by its reporting flight while another flight is taking the message is not recorded: the command fails and names its holder", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			register(f, a, f.linked);
			const theirs = register(f, addFlight(f, "b"));
			const n = held(f, t, theirs);
			t.done([n], theirs, "finished", {}, f.clock.now);
			sessionOf(f, a).onSettle = () => {
				t.claim(n, theirs, f.clock.now);
			};
			expect(await fails(f, "assign", { flight: "a", ticket: n })).toBe(`told a of #${n}, but ${theirs} holds it now: nothing was recorded; tell a's pilot with \`flight send\` that #${n} is not its ticket`);
			expect(t.get(n)).toMatchObject({ state: "claimed", holder: theirs });
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "claimed", author: theirs });
		}));

	test("a ticket closed while the flight is taking the message is not recorded: the command fails and says it was closed", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			register(f, a, f.linked);
			const n = queued(f, t);
			sessionOf(f, a).onSettle = () => {
				t.closeTicket(n, "controller:sp1", "dropped", f.clock.now);
			};
			expect(await fails(f, "assign", { flight: "a", ticket: n })).toBe(`told a of #${n}, but it was closed meanwhile: nothing was recorded; tell a's pilot with \`flight send\` that #${n} is not its ticket`);
			expect(t.get(n).log.map(entry => entry.kind)).toEqual(["filed", "promoted", "closed"]);
		}));

	test("a ticket the flight itself claims while it is taking the message is recorded", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const session = register(f, a, f.linked);
			const n = queued(f, t);
			sessionOf(f, a).onSettle = () => {
				t.claim(n, session, f.clock.now);
			};
			expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
			expect(t.get(n)).toMatchObject({ state: "claimed", holder: session });
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", author: session });
		}));

	test("a ticket assigned to another live flight of the tower and not claimed is assigned anyway, and the answer says to tell the first pilot: a done ticket of a closed flight too", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const sessionB = register(f, addFlight(f, "b"), capitalTwin(f));
			const n = queued(f, t);
			expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
			expect(await runOp("assign", { flight: "b", ticket: n }, f.ctx)).toBe(`assigned #${n} to b${ALSO("a")}`);
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", author: sessionB });
			expect(await runOp("assign", { flight: "b", ticket: n }, f.ctx)).toBe(`assigned #${n} to b`);
			const done = held(f, t, "sp1/c@t901");
			t.done([done], "sp1/c@t901", "finished", {}, f.clock.now);
			expect(await runOp("assign", { flight: "a", ticket: done }, f.ctx)).toBe(`assigned #${done} to a`);
			expect(await runOp("assign", { flight: "b", ticket: done }, f.ctx)).toBe(`assigned #${done} to b${ALSO("a")}`);
		}));

	test("whether another flight was assigned the ticket goes by write order: a claim written after the hand-over ends it even when its time is earlier", () =>
		tower(async (f, t) => {
			const sessionA = register(f, addFlight(f, "a"), f.linked);
			register(f, addFlight(f, "b"), capitalTwin(f));
			const n = queued(f, t);
			t.give(n, sessionA, false, "", f.clock.now, null);
			// A closed flight's session claims it next, stamped earlier than the hand-over: its time was read before it waited for the lock.
			t.claim(n, "sp1/c@t9", f.clock.now - 1_000);
			expect(await runOp("assign", { flight: "b", ticket: n }, f.ctx)).toBe(`assigned #${n} to b\nBack in the queue: #${n}`);
		}));

	test("a done ticket sent back to the flight that reported it can still be assigned to another live flight, naming the prior assignment", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			register(f, addFlight(f, "b"), capitalTwin(f));
			const back = held(f, t, "sp1/a@t901");
			t.done([back], "sp1/a@t901", "finished", {}, f.clock.now);
			expect(await runOp("assign", { flight: "a", ticket: back }, f.ctx)).toBe(`sent #${back} back to a`);
			expect(await runOp("assign", { flight: "b", ticket: back }, f.ctx)).toBe(`assigned #${back} to b${ALSO("a")}`);
		}));

	test("a ticket an earlier session of a restarted flight reported done is not held by it in status, can be assigned to another flight, and the restarted flight's current session can still claim and let go of it", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const sessionB = register(f, addFlight(f, "b"), capitalTwin(f));
			const earlier = "sp1/b@t3";
			const n = held(f, t, earlier);
			const m = held(f, t, earlier);
			t.done([n, m], earlier, "finished", {}, f.clock.now);
			const out = await runOp("status", {}, f.ctx);
			expect(out).not.toContain(`  holds: #${n} done`);
			expect(out).not.toContain("assigned, not claimed yet");
			expect(out).toContain(`done: #${n} (b), #${m} (b)`);
			expect(await runOp("assign", { flight: "a", ticket: m }, f.ctx)).toBe(`assigned #${m} to a`);
			expect(t.claim(n, sessionB, f.clock.now, holder => mayTake(sessionB, holder, ["a", "b"]))).toMatchObject({ state: "claimed", holder: sessionB });
			expect(t.letGo(n, sessionB, "too big", undefined, f.clock.now)).toMatchObject({ state: "ready", holder: null });
		}));

	test("a ticket a closed flight's session claimed is put back before it is given: the given entry comes after the released one, and status, start, close and the answer to another flight see it assigned", async () => {
		await tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const sessionB = register(f, addFlight(f, "b"), capitalTwin(f));
			const n = held(f, t, "sp1/c@t9");
			expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a\nBack in the queue: #${n}`);
			expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
			expect(t.get(n).log.slice(-3)).toMatchObject([{ kind: "claimed", author: "sp1/c@t9" }, { kind: "released", author: "sp1/c@t9", text: "the flight's session ended" }, { kind: "given" }]);
			expect(await runOp("status", {}, f.ctx)).toContain(`\n  assigned, not claimed yet: #${n}\n- b [`);
			expect(await runOp("assign", { flight: "b", ticket: n }, f.ctx)).toBe(`assigned #${n} to b${ALSO("a")}`);
			expect(t.assigned(sessionB)).toEqual([n]);
		});
		for (const [op, line] of [["start", "Assigned to its earlier session and not claimed: #1: assign them again"], ["close", "Assigned to it and not claimed: #1: assign them to another flight"]]) {
			await tower(async (f, t) => {
				const a = addFlight(f, "a");
				register(f, a, f.linked);
				const n = held(f, t, "sp1/c@t9");
				await runOp("assign", { flight: "a", ticket: n }, f.ctx);
				if (op === "start") f.world.setState(a.terminal, "finished");
				expect((await runOp(op, { flight: "a" }, f.ctx)).split("\n")).toContain(line.replace("#1", `#${n}`));
			});
		}
	});

	test("a ticket sent back to the flight that reported it shows as assigned (not held as done), and under holds once its pilot claims it", () =>
		tower(async (f, t) => {
			const session = register(f, addFlight(f, "a"), f.linked);
			const n = held(f, t, "sp1/a@t3");
			t.done([n], "sp1/a@t3", "finished", {}, f.clock.now);
			expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`sent #${n} back to a`);
			const before = await runOp("status", {}, f.ctx);
			expect(before).not.toContain(`  holds: #${n} done`);
			expect(before).toContain(`\n  assigned, not claimed yet: #${n}\n`);
			expect(before).toContain(`done: #${n} (a)`);
			t.claim(n, session, f.clock.now, holder => mayTake(session, holder, ["a"]));
			const after = await runOp("status", {}, f.ctx);
			expect(after).toContain(`\n  holds: #${n} claimed\n`);
			expect(after).not.toContain("assigned, not claimed yet");
		}));

	test("the answer names no flight that claimed the ticket and let it go since, nor one whose session ended", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			const b = addFlight(f, "b");
			const sessionB = register(f, b, capitalTwin(f));
			const [letGo, ended] = [queued(f, t), queued(f, t)];
			await runOp("assign", { flight: "b", ticket: letGo }, f.ctx);
			await runOp("assign", { flight: "b", ticket: ended }, f.ctx);
			t.claim(letGo, sessionB, f.clock.now);
			t.letGo(letGo, sessionB, "too big", undefined, f.clock.now);
			expect(await runOp("assign", { flight: "a", ticket: letGo }, f.ctx)).toBe(`assigned #${letGo} to a`);
			f.world.setState(b.terminal, "finished");
			expect(await runOp("assign", { flight: "a", ticket: ended }, f.ctx)).toBe(`assigned #${ended} to a`);
		}));

	test("a flight the tower has not is refused before the terminal list is read", () =>
		tower(async (f, t) => {
			const n = queued(f, t);
			f.world.failHc("ls", "internal");
			await refuses(f, t, "assign", { flight: "zz", ticket: n }, "no flight zz");
		}));

	test("a flight is found by its whole id, as it is spelled", () =>
		tower(async (f, t) => {
			addFlight(f, "ab");
			const a = addFlight(f, "a");
			register(f, a, f.linked);
			const n = queued(f, t);
			expect(await fails(f, "assign", { flight: "A", ticket: n })).toBe("no flight A");
			await runOp("assign", { flight: "a", ticket: n }, f.ctx);
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", author: `sp1/a@${a.terminal}` });
			expect(deliveryRows(f).map(row => row.session)).toEqual([`sp1/a@${a.terminal}`]);
		}));

	test("a worktree reached through a link to the main checkout is the main checkout", () =>
		tower(async (f, t) => {
			const link = path.join(f.state, "link-to-main");
			fs.symlinkSync(f.repo, link);
			register(f, addFlight(f, "a"), link);
			await refuses(f, t, "assign", { flight: "a", ticket: queued(f, t) }, "flight a got no worktree: start it again");
		}));

	test("a main checkout stored through a link is the main checkout of the worktree that names its real path", () =>
		tower(async (f, t) => {
			const link = path.join(f.state, "link-to-main");
			fs.symlinkSync(f.repo, link);
			register(f, addFlight(f, "a", { repo: { key: key(f), label: "alpha", main: link } }), f.repo);
			await refuses(f, t, "assign", { flight: "a", ticket: queued(f, t) }, "flight a got no worktree: start it again");
		}));

	test("a worktree inside the main checkout is not the main checkout", () =>
		tower(async (f, t) => {
			const inner = path.join(f.repo, "inner");
			git(f.repo, "worktree", "add", "-q", "-b", "inner", inner);
			const session = register(f, addFlight(f, "a"), inner);
			const n = queued(f, t);
			expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", author: session });
		}));

	test("a folder that differs from the main checkout only in the case of a letter is not the main checkout", () =>
		tower(async (f, t) => {
			const session = register(f, addFlight(f, "a"), capitalTwin(f));
			const n = queued(f, t);
			expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", author: session });
		}));

	test("a worktree that is gone is not the main checkout", () =>
		tower(async (f, t) => {
			const session = register(f, addFlight(f, "a"), path.join(f.state, "gone"));
			const n = queued(f, t);
			expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", author: session });
		}));

	test("folders that do not exist are the main checkout only when they are the same text, as stored", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a", { repo: { key: key(f), label: "alpha", main: "/nowhere/Main" } });
			for (const gone of ["/nowhere/main", "/nowhere/Main/", "/nowhere/../nowhere/Main"]) {
				const session = register(f, a, gone);
				const n = queued(f, t);
				expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
				expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", author: session });
			}
			register(f, a, "/nowhere/Main");
			await refuses(f, t, "assign", { flight: "a", ticket: queued(f, t) }, "flight a got no worktree: start it again");
		}));

	test("a flight of another repository than the tower's is checked against its own main checkout", () =>
		tower(async (f, t) => {
			const other = repoAt(path.join(f.state, "other"));
			const home = { key: path.join(other, ".git"), label: "other", main: other };
			const a = addFlight(f, "a", { repo: home });
			register(f, a, other);
			const n = file(f, t, "theirs", home.key);
			t.ready(home.key, [n], "controller:sp1", f.clock.now);
			expect(await fails(f, "assign", { flight: "a", ticket: n })).toBe("flight a got no worktree: start it again");
			const session = register(f, a, f.repo);
			expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
			expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", author: session });
			const ours = queued(f, t);
			await refuses(f, t, "assign", { flight: "a", ticket: ours }, `ticket #${ours} is in another place`);
		}));

	test("a flight takes the tickets of its repository when the tower has none of its own", () =>
		tower(
			async (f, t) => {
				const session = register(f, addFlight(f, "a"), f.linked);
				const n = queued(f, t);
				expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
				expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", author: session });
			},
			{ plain: true },
		));

	test("a ticket's repository must be the flight's, spelled exactly", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			for (const spelled of [key(f).toUpperCase(), `${key(f)}x`, f.repo]) {
				const n = file(f, t, "elsewhere", spelled);
				t.ready(spelled, [n], "controller:sp1", f.clock.now);
				expect(await fails(f, "assign", { flight: "a", ticket: n })).toBe(`ticket #${n} is in another place`);
				expect(t.get(n).state).toBe("ready");
			}
		}));

	test("the given entry is stamped with the time of the command", () =>
		tower(async (f, t) => {
			register(f, addFlight(f, "a"), f.linked);
			f.clock.now += 5_000;
			const n = queued(f, t);
			await runOp("assign", { flight: "a", ticket: n }, f.ctx);
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", at: f.clock.now });
		}));

	const untold: [string, (f: Fixture, a: Flight, session: string) => void, string][] = [
		["its session never armed its mailbox", (f, _a, session) => disarm(f, session), NOT_ARMED],
		["its session takes nothing", (f, a) => void (sessionOf(f, a).draining = false), NOT_TAKEN],
		["omp refuses the message", (f, a) => void (sessionOf(f, a).rejects = true), COULD_NOT],
	];
	for (const [name, arrange, message] of untold) {
		test(`a message that was not delivered (${name}) records nothing: the ticket assigned, a done one sent back and the one the session holds are as they were`, () =>
			tower(async (f, t) => {
				const a = addFlight(f, "a");
				const session = register(f, a, f.linked);
				const earlier = held(f, t, session);
				const n = queued(f, t);
				const back = held(f, t, "sp1/a@t3");
				t.done([back], "sp1/a@t3", "finished", { branch: "b1" }, f.clock.now);
				const before = [earlier, n, back].map(id => t.get(id));
				arrange(f, a, session);
				for (const ticket of [n, back]) expect(await fails(f, "assign", { flight: "a", ticket, text: "Go on." })).toBe(message);
				expect([earlier, n, back].map(id => t.get(id))).toEqual(before);
			}));
	}

	test("a workspace other than sp1 names its sessions and its controller after itself", async () => {
		const f = await staffed();
		f.world.space("sp2", f.repo);
		await giveTowers(f.ctx, false);
		asController(f, "sp2");
		f.world.calls.length = 0;
		const t = ticketsOf(f);
		try {
			const a = addFlight(f, "a", {}, "sp2");
			const session = register(f, a, f.linked, "sp2");
			expect(session).toBe(`sp2/a@${a.terminal}`);
			const earlier = held(f, t, session);
			const n = queued(f, t);
			expect(await runOp("assign", { flight: "a", ticket: n }, f.ctx)).toBe(`assigned #${n} to a`);
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "given", author: session });
			sessionOf(f, a, "sp2").rejects = true;
			const m = queued(f, t);
			await fails(f, "assign", { flight: "a", ticket: m });
			expect(t.get(m).log.map(entry => entry.kind)).toEqual(["filed", "promoted"]);
			await runOp("close", { flight: "a" }, f.ctx);
			expect(t.get(earlier)).toMatchObject({ state: "ready", holder: null });
			expect(t.get(earlier).log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp2", text: "the flight was closed" });
			const b = addFlight(f, "b", {}, "sp2");
			f.world.setState(b.terminal, "finished");
			const k = held(f, t, register(f, b, f.linked, "sp2"));
			await runOp("start", { flight: "b" }, f.ctx);
			expect(t.get(k).log.at(-1)).toMatchObject({ kind: "released", author: "controller:sp2", text: "the flight was started again" });
		} finally {
			t.dispose();
		}
	});
});
