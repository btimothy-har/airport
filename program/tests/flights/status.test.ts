import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { TICKET_FILE } from "../../../core/store/tickets/schema.ts";
import { type Tickets } from "../../../core/store/tickets/types.ts";
import { type Args } from "../../flights/ops.ts";
import { IDLE_MS } from "../../flights/status.ts";
import { type Flight } from "../../../core/store/store.ts";
import { type Fixture, addFlight, register, ticketsOf, gitSandbox, COPY_LINE } from "../../../testing/world.ts";
import { runOp } from "../../../testing/program-world.ts";
import { PLAN_MARK } from "../../../core/format/text.ts";
import { ENDED, OMP, STARTING, capitalTwin, dump, endedFlight, fails, filedIn, flightsOf, folderOf, held, key, queued, refuses, registerEmpty, seedPlan, sessionNameOf, statusJson, storeFlights, storeText, terminalAt, tower } from "../../../testing/flight-ops.ts";

gitSandbox();

describe("settling an ended session", () => {
	test("status leaves what the ended session held ready, with a released entry by that session", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const session = register(f, a);
			const n = held(f, t, session);
			await runOp("status", {}, f.ctx);
			const ticket = t.get(n);
			expect([ticket.state, ticket.holder]).toEqual(["ready", null]);
			expect(ticket.log.at(-1)).toMatchObject({ kind: "released", author: session, text: "the flight's session ended" });
		}));

	test("a second status changes nothing", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			held(f, t, register(f, a));
			await runOp("status", {}, f.ctx);
			const settled = dump(f, t);
			await runOp("status", {}, f.ctx);
			expect(dump(f, t)).toEqual(settled);
		}));

	for (const op of ["send", "assign"]) {
		test(`${op} puts back what the ended session held before it refuses`, () =>
			tower(async (f, t) => {
				const a = endedFlight(f);
				const session = register(f, a, f.linked);
				const n = held(f, t, session);
				const target = queued(f, t);
				expect(await fails(f, op, { flight: "a", text: "hi", ticket: target })).toBe(ENDED);
				const ticket = t.get(n);
				expect([ticket.state, ticket.holder]).toEqual(["ready", null]);
				expect(ticket.log.at(-1)).toMatchObject({ kind: "released", author: session, text: "the flight's session ended" });
			}));
	}

	test("only the ended session's claimed tickets are released: a done one, another session's and another flight's stay", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const session = register(f, a);
			const mine = held(f, t, session);
			const reported = held(f, t, session);
			t.done([reported], session, "finished", {}, f.clock.now);
			const [earlierSession, otherSession] = [`sp1/a@${terminalAt(f, "t301")}`, `sp1/b@${terminalAt(f, "t302")}`];
			const earlier = held(f, t, earlierSession);
			const other = held(f, t, otherSession);
			await runOp("status", {}, f.ctx);
			expect([mine, reported, earlier, other].map(id => [t.get(id).state, t.get(id).holder])).toEqual([
				["ready", null],
				["done", session],
				["claimed", earlierSession],
				["claimed", otherSession],
			]);
		}));

	test("a live or starting session is not settled", () =>
		tower(async (f, t) => {
			const live = addFlight(f, "a");
			const starting = addFlight(f, "b");
			f.world.setState(starting.terminal, "live", null);
			const n = held(f, t, register(f, live));
			const m = held(f, t, register(f, starting));
			await runOp("status", {}, f.ctx);
			expect([t.get(n).state, t.get(m).state]).toEqual(["claimed", "claimed"]);
		}));

	for (const op of ["send", "assign"]) {
		test(`${op} leaves what a starting session holds alone`, () =>
			tower(async (f, t) => {
				const a = addFlight(f, "a");
				f.world.setState(a.terminal, "live", null);
				held(f, t, register(f, a, f.linked));
				await refuses(f, t, op, { flight: "a", text: "hi", ticket: queued(f, t) }, STARTING);
			}));

		test(`${op} puts back only what the asked flight's ended session held: not an earlier session of the flight, another flight's ended session, flight ab's or another workspace's flight a's`, () =>
			tower(async (f, t) => {
				const a = endedFlight(f);
				const mine = held(f, t, register(f, a, f.linked));
				const others = [held(f, t, "sp1/a@t3"), held(f, t, register(f, endedFlight(f, "b"), f.linked)), held(f, t, "sp1/ab@t9"), held(f, t, "sp2/a@t300")];
				expect(await fails(f, op, { flight: "a", text: "hi", ticket: queued(f, t) })).toBe(ENDED);
				expect([mine, ...others].map(id => t.get(id).state)).toEqual(["ready", "claimed", "claimed", "claimed", "claimed"]);
			}));

		test(`${op} stamps what it puts back with the time of the command`, () =>
			tower(async (f, t) => {
				const n = held(f, t, register(f, endedFlight(f), f.linked));
				f.clock.now += 5_000;
				expect(await fails(f, op, { flight: "a", text: "hi", ticket: queued(f, t) })).toBe(ENDED);
				expect(t.get(n).log.at(-1)).toMatchObject({ kind: "released", at: f.clock.now });
			}));

		test(`${op} puts back what an ended session held when it has no session row`, () =>
			tower(async (f, t) => {
				const n = held(f, t, sessionNameOf(endedFlight(f)));
				expect(await fails(f, op, { flight: "a", text: "hi", ticket: queued(f, t) })).toBe(ENDED);
				expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
			}));
	}

	for (const json of [false, true]) {
		test(`status ${json ? "--json " : ""}settles every ended flight, with the time of the call`, () =>
			tower(async (f, t) => {
				const a = endedFlight(f, "a");
				const b = endedFlight(f, "b");
				const first = held(f, t, register(f, a));
				const second = held(f, t, register(f, b));
				f.clock.now += 7_000;
				await runOp("status", { json }, f.ctx);
				for (const [n, ended] of [[first, a], [second, b]] as const) {
					const ticket = t.get(n);
					expect([ticket.state, ticket.holder, ticket.updated]).toEqual(["ready", null, f.clock.now]);
					expect(ticket.log.at(-1)).toMatchObject({ kind: "released", author: sessionNameOf(ended), at: f.clock.now });
				}
			}));
	}

	test("status puts back what an ended session held when that session never registered a session row", () =>
		tower(async (f, t) => {
			const n = held(f, t, sessionNameOf(endedFlight(f)));
			await runOp("status", {}, f.ctx);
			expect([t.get(n).state, t.get(n).holder]).toEqual(["ready", null]);
		}));

	test("status puts back what a session held whose terminal the list does not show, though no flight of the store names it", () =>
		tower(async (f, t) => {
			const n = held(f, t, "sp9/a@t77");
			f.clock.now += 3_000;
			await runOp("status", {}, f.ctx);
			expect(t.get(n)).toMatchObject({ state: "ready", holder: null });
			expect(t.get(n).log.at(-1)).toMatchObject({ kind: "released", author: "sp9/a@t77", text: "the flight's session ended", at: f.clock.now });
		}));

	test("status leaves what a session held whose terminal is listed live, whatever its status", () =>
		tower(async (f, t) => {
			terminalAt(f, "t77", null);
			const n = held(f, t, "sp9/a@t77");
			await runOp("status", {}, f.ctx);
			expect(t.get(n)).toMatchObject({ state: "claimed", holder: "sp9/a@t77" });
		}));

	test("status settles before it lists: what an ended session held is queued, what it reported stays under its condition", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const session = register(f, a);
			const claimed = held(f, t, session);
			const reported = held(f, t, session);
			t.done([reported], session, "finished", {}, f.clock.now);
			expect(await runOp("status", {}, f.ctx)).toBe(
				[
					"Tower alpha: 1 flight, airport none (no version file)",
					"- a [ended] a",
					`  repo alpha, terminal ${a.terminal}`,
					COPY_LINE,
					"  condition: ended",
					"",
					"Queue of alpha",
					`ready: #${claimed}`,
					"new: none",
					`done: #${reported} (a)`,
				].join("\n"),
			);
		}));

	test("status gives back what a session held whose terminal is gone, and one that runs a shell with no agent 120 000 ms after its launch", () =>
		tower(async (f, t) => {
			const gone = addFlight(f, "a");
			f.world.setState(gone.terminal, "gone");
			const idle = addFlight(f, "b", { launched: f.clock.now - 120_000 });
			f.world.setState(idle.terminal, "live", null);
			const first = held(f, t, register(f, gone));
			const second = held(f, t, register(f, idle));
			await runOp("status", {}, f.ctx);
			expect([t.get(first), t.get(second)].map(ticket => [ticket.state, ticket.holder])).toEqual([["ready", null], ["ready", null]]);
		}));

	for (const json of [false, true]) {
		test(`status ${json ? "--json " : ""}puts back what a session held in the tower's folder place or in a place the controller filed into, when its terminal is not live, and leaves a place of another controller alone`, () =>
			tower(
				async (f, t) => {
					const mine = filedIn(f, t, folderOf(f));
					const elsewhere = filedIn(f, t, { key: "folder:/x", label: "x" });
					const theirs = t.file({ repo: "folder:/y", repoLabel: "y", title: "Theirs", body: "details", by: "controller:sp2" }, f.clock.now).id;
					const keys = [folderOf(f).key, "folder:/x", "folder:/y"];
					for (const [index, n] of [mine, elsewhere, theirs].entries()) {
						t.ready(keys[index], [n], "controller:sp1", f.clock.now);
						t.claim(n, `sp9/a@t7${index}`, f.clock.now);
					}
					f.clock.now += 3_000;
					await runOp("status", { json }, f.ctx);
					expect([mine, elsewhere].map(n => [t.get(n).state, t.get(n).holder])).toEqual([["ready", null], ["ready", null]]);
					expect(t.get(mine).log.at(-1)).toMatchObject({ kind: "released", author: "sp9/a@t70", text: "the flight's session ended", at: f.clock.now });
					expect(t.get(elsewhere).log.at(-1)).toMatchObject({ kind: "released", author: "sp9/a@t71", text: "the flight's session ended", at: f.clock.now });
					expect(t.get(theirs)).toMatchObject({ state: "claimed", holder: "sp9/a@t72" });
				},
				{ plain: true },
			));
	}

	/** A flight as each of the three sessions it can be read with (its terminal finished, live with no agent yet, live with an agent), and what assign, send and start then answer. */
	const sessions: [string, (f: Fixture) => Flight, (a: Flight, other: number) => Record<string, string>][] = [
		["ended", f => endedFlight(f), () => ({ assign: ENDED, send: ENDED, start: "flight a was started by another command" })],
		[
			"starting",
			f => {
				const a = addFlight(f, "a");
				f.world.setState(a.terminal, "live", null);
				return a;
			},
			a => ({ assign: STARTING, send: STARTING, start: `flight a is already running as ${a.terminal}` }),
		],
		[
			"live",
			f => {
				const a = addFlight(f, "a");
				register(f, a, f.linked);
				return a;
			},
			(a, other) => ({ assign: `assigned #${other} to a`, send: "sent to a", start: `flight a is already running as ${a.terminal}` }),
		],
	];
	const judging: [string, Args][] = [
		["status", {}],
		["assign", { flight: "a" }],
		["send", { flight: "a", text: "hi" }],
		["start", { flight: "a" }],
	];
	for (const [session, make, says] of sessions) {
		for (const [name, args] of judging) {
			test(`${name} judges and acts on a flight as the store held it before the terminal list was read: one read ${session} and started again meanwhile keeps what its new session holds, and no command names its new terminal`, () =>
				tower(async (f, t) => {
					const a = make(f);
					const n = queued(f, t);
					const other = queued(f, t);
					let started = false;
					// Another command's start, between this command's read of the store and its read of the list.
					f.world.before = cmd => {
						if (started || cmd[0] !== "hc" || cmd[1] !== "ls") return;
						started = true;
						storeFlights(f, flights => flights.map(flight => ({ ...flight, terminal: "t900", launched: f.clock.now })));
						terminalAt(f, "t900");
						t.claim(n, "sp1/a@t900", f.clock.now);
					};
					const said = await runOp(name, name === "assign" ? { ...args, ticket: other } : args, f.ctx).catch((refusal: unknown) => (refusal as Error).message);
					expect(started).toBe(true);
					// The answer is the one for the flight as first read; status shows it under the terminal it read.
					const answers: Record<string, string> = { status: `- a [${session}] a\n  repo alpha, terminal ${a.terminal}`, ...says(a, other) };
					expect(said).toContain(answers[name]);
					expect(t.get(n)).toMatchObject({ state: "claimed", holder: "sp1/a@t900" });
					expect(f.world.calls.filter(call => call.includes("t900"))).toEqual([]);
					expect(t.get(other).log.some(entry => entry.kind === "given" && entry.author === `sp1/a@${a.terminal}`)).toBe(name === "assign" && session === "live");
				}));
		}
	}
});

describe("status: the session, the activity and the condition", () => {
	interface Case {
		name: string;
		shows: { state: "live" | "finished" | "gone"; status?: string | null };
		row: "none" | "bare" | "linked" | "main";
		age?: number;
		session: string;
		activity: string | null;
		condition?: string;
	}
	const cases: Case[] = [
		{ name: "working in a worktree of its own", shows: { state: "live", status: "working" }, row: "linked", session: "live", activity: "working" },
		{ name: "idle with a session row that names no worktree", shows: { state: "live", status: "idle" }, row: "bare", session: "live", activity: "idle" },
		{ name: "blocked on a dialog", shows: { state: "live", status: "blocked" }, row: "linked", session: "live", activity: "blocked", condition: "blocked" },
		{ name: "in an error", shows: { state: "live", status: "error" }, row: "linked", session: "live", activity: "error", condition: "error" },
		{ name: "live in the main checkout", shows: { state: "live", status: "working" }, row: "main", session: "live", activity: "working", condition: "unplaced" },
		{ name: "live with no session row 120 000 ms after the launch", shows: { state: "live", status: "working" }, row: "none", age: 120_000, session: "live", activity: "working", condition: "unregistered" },
		{ name: "live with no session row 119 999 ms after the launch", shows: { state: "live", status: "working" }, row: "none", age: 119_999, session: "live", activity: "working" },
		{ name: "blocked and in the main checkout", shows: { state: "live", status: "blocked" }, row: "main", session: "live", activity: "blocked", condition: "unplaced" },
		{ name: "in an error and in the main checkout", shows: { state: "live", status: "error" }, row: "main", session: "live", activity: "error", condition: "unplaced" },
		{ name: "blocked with no session row for 120 000 ms", shows: { state: "live", status: "blocked" }, row: "none", age: 120_000, session: "live", activity: "blocked", condition: "unregistered" },
		{ name: "in an error with no session row for 120 000 ms", shows: { state: "live", status: "error" }, row: "none", age: 120_000, session: "live", activity: "error", condition: "unregistered" },
		{ name: "blocked with no session row yet and under 120 000 ms old", shows: { state: "live", status: "blocked" }, row: "none", age: 1_000, session: "live", activity: "blocked", condition: "blocked" },
		{ name: "blocked with a session row that names no worktree", shows: { state: "live", status: "blocked" }, row: "bare", age: 500_000, session: "live", activity: "blocked", condition: "blocked" },
		{ name: "finished", shows: { state: "finished" }, row: "linked", session: "ended", activity: null, condition: "ended" },
		{ name: "gone", shows: { state: "gone" }, row: "none", session: "ended", activity: null, condition: "ended" },
		{ name: "finished with a session row in the main checkout", shows: { state: "finished" }, row: "main", session: "ended", activity: null, condition: "ended" },
		{ name: "live with no agent for 120 000 ms", shows: { state: "live", status: null }, row: "none", age: 120_000, session: "ended", activity: null, condition: "ended" },
		{ name: "live with no agent yet", shows: { state: "live", status: null }, row: "none", age: 1_000, session: "starting", activity: null },
		{ name: "starting with a session row in the main checkout", shows: { state: "live", status: null }, row: "main", age: 1_000, session: "starting", activity: null },
	];
	for (const c of cases) {
		test(`a flight ${c.name} is ${c.session} with ${c.condition ? `condition ${c.condition}` : "no condition"}`, () =>
			tower(async (f) => {
				const a = addFlight(f, "a", { launched: f.clock.now - (c.age ?? 0) });
				f.world.setState(a.terminal, c.shows.state, c.shows.status ?? null);
				if (c.row !== "none") register(f, a, { bare: undefined, linked: f.linked, main: f.repo }[c.row]);
				const [shown] = (await statusJson(f)).flights;
				expect(shown).toMatchObject({ session: c.session, activity: c.activity, ...(c.condition ? { condition: c.condition } : {}) });
				if (!c.condition) expect(shown).not.toHaveProperty("condition");
			}));
	}

	test("the worktree is shown from the session row when it names one, and left out when it does not", () =>
		tower(async (f) => {
			register(f, addFlight(f, "a"), f.linked);
			register(f, addFlight(f, "b"));
			addFlight(f, "c");
			const [a, b, c] = (await statusJson(f)).flights;
			expect(a.worktree).toBe(f.linked);
			expect(b).not.toHaveProperty("worktree");
			expect(c).not.toHaveProperty("worktree");
		}));

	test("an unreadable terminal list shows every flight as unknown with no condition, and puts nothing back", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const session = register(f, a, f.linked);
			const n = held(f, t, session);
			addFlight(f, "b");
			f.world.failHc("ls", "internal");
			const before = dump(f, t);
			const shown = await statusJson(f);
			expect(shown.flights).toEqual([
				{ id: "a", title: "a", repo: key(f), terminal: a.terminal, session: "unknown", activity: null, worktree: f.linked },
				{ id: "b", title: "b", repo: key(f), terminal: flightsOf(f)[1].terminal, session: "unknown", activity: null },
			]);
			expect(dump(f, t)).toEqual(before);
			expect(t.get(n).state).toBe("claimed");
		}));

	test("an unreadable terminal list ends the text with the line that says so", () =>
		tower(async (f) => {
			const a = addFlight(f, "a", { title: "Checkout flow" });
			register(f, a, f.linked);
			f.world.failHc("ls", "internal");
			const out = await runOp("status", {}, f.ctx);
			expect(out.split("\n").at(-1)).toBe("The terminals could not be read: flights are shown as unknown.");
			expect(out).toContain(`- a [unknown] Checkout flow\n  repo alpha, terminal ${a.terminal}, worktree ${f.linked}\n`);
			expect(out).not.toContain("condition:");
		}));

	test("a readable terminal list leaves out that line", () =>
		tower(async (f) => {
			addFlight(f, "a");
			expect(await runOp("status", {}, f.ctx)).not.toContain("could not be read");
		}));

	for (const [name, shows, row, condition] of [
		["blocked", "blocked", "linked", "blocked"],
		["in an error", "error", "linked", "error"],
		["unplaced", "working", "main", "unplaced"],
	] as const) {
		test(`the text names the condition of a flight that is ${name}`, () =>
			tower(async (f) => {
				const a = addFlight(f, "a");
				f.world.setState(a.terminal, "live", shows);
				register(f, a, { linked: f.linked, main: f.repo }[row]);
				const worktree = { linked: f.linked, main: f.repo }[row];
				expect(await runOp("status", {}, f.ctx)).toContain(`- a [live] a\n  repo alpha, terminal ${a.terminal} (${shows}), worktree ${worktree}\n${COPY_LINE}\n  condition: ${condition}\n`);
			}));
	}

	describe("the condition idle", () => {
		/** A live flight in a worktree of its own whose agent shows `status`; `age` is how long ago hc says that status began (none: hc says nothing). */
		const sitting = (f: Fixture, age: number | undefined, status = "idle"): { a: Flight; session: string } => {
			const a = addFlight(f, "a", { title: "Nightly export" });
			f.world.setState(a.terminal, "live", status);
			if (age !== undefined) f.world.terminal(a.terminal).status_ms = f.clock.now - age;
			return { a, session: register(f, a, f.linked) };
		};
		const asked = (f: Fixture, a: Flight): string[][] => f.world.ran("hc", "get").filter(call => call[2] === a.terminal);
		const conditionOf = async (f: Fixture): Promise<unknown> => (await statusJson(f)).flights[0].condition;

		test("a claimed ticket and 600 000 ms of idleness is the condition idle, and 599 999 ms is none", () =>
			tower(async (f, t) => {
				expect(IDLE_MS).toBe(600_000);
				const { a, session } = sitting(f, 599_999);
				held(f, t, session);
				expect(await conditionOf(f)).toBeUndefined();
				f.world.terminal(a.terminal).status_ms = f.clock.now - 600_000;
				expect(await conditionOf(f)).toBe("idle");
			}));

		test("an assigned ticket that was never claimed counts as held for it, and 599 999 ms is none", () =>
			tower(async (f, t) => {
				const { a, session } = sitting(f, 599_999);
				t.give(queued(f, t), session, false, "", f.clock.now, null);
				expect(await conditionOf(f)).toBeUndefined();
				f.world.terminal(a.terminal).status_ms = f.clock.now - 600_000;
				expect(await conditionOf(f)).toBe("idle");
			}));

		test("a pilot at rest after its turn, whose status is done, is idle after 600 000 ms with a claimed ticket or an unclaimed assignment, and is not once it works again", () =>
			tower(async (f, t) => {
				const { a, session } = sitting(f, 599_999, "done");
				const n = held(f, t, session);
				expect(await conditionOf(f)).toBeUndefined();
				f.world.terminal(a.terminal).status_ms = f.clock.now - 600_000;
				expect(await conditionOf(f)).toBe("idle");
				expect(await runOp("status", {}, f.ctx)).toContain(`terminal ${a.terminal} (done), worktree ${f.linked}\n${COPY_LINE}\n  condition: idle\n`);
				// It works again: the status changes, so its time does too.
				f.world.setState(a.terminal, "live", "working");
				f.world.terminal(a.terminal).status_ms = f.clock.now;
				expect(await conditionOf(f)).toBeUndefined();
				// Done again, with nothing claimed but one ticket assigned and never claimed.
				f.world.setState(a.terminal, "live", "done");
				f.world.terminal(a.terminal).status_ms = f.clock.now - 600_000;
				t.done([n], session, "finished", {}, f.clock.now);
				expect(await conditionOf(f)).toBeUndefined();
				t.give(queued(f, t), session, false, "", f.clock.now, null);
				expect(await conditionOf(f)).toBe("idle");
			}));

		test("an error flight with a claimed ticket shows error", () =>
			tower(async (f, t) => {
				const { session } = sitting(f, 3 * 600_000, "error");
				held(f, t, session);
				expect(await conditionOf(f)).toBe("error");
			}));

		test("the idle probe is asked with a 3 s limit", () =>
			tower(async (f, t) => {
				const { session } = sitting(f, 600_000);
				held(f, t, session);
				const limits: (number | undefined)[] = [];
				const inner = f.ctx.run;
				f.ctx.run = (cmd, options) => {
					if (cmd[1] === "get") limits.push(options?.timeoutMs);
					return inner(cmd, options);
				};
				expect(await conditionOf(f)).toBe("idle");
				// The status's own `hc get` of the caller's terminal has no limit of its own; the probe is the one that asks for 3 s.
				expect(limits.filter(limit => limit !== undefined)).toEqual([3_000]);
			}));

		test("the text names the condition idle", () =>
			tower(async (f, t) => {
				const { a, session } = sitting(f, IDLE_MS);
				held(f, t, session);
				expect(await runOp("status", {}, f.ctx)).toContain(`- a [live] Nightly export\n  repo alpha, terminal ${a.terminal} (idle), worktree ${f.linked}\n${COPY_LINE}\n  condition: idle\n`);
			}));

		test("a flight whose only ticket is done is not idle", () =>
			tower(async (f, t) => {
				const { session } = sitting(f, IDLE_MS * 3);
				const n = held(f, t, session);
				t.done([n], session, "finished", {}, f.clock.now);
				expect(await conditionOf(f)).toBeUndefined();
			}));

		test("a flight that holds nothing is not idle, and hc is not asked about it", () =>
			tower(async (f) => {
				const { a } = sitting(f, IDLE_MS * 3);
				expect(await conditionOf(f)).toBeUndefined();
				expect(asked(f, a)).toEqual([]);
			}));

		test("a flight that is working is not idle", () =>
			tower(async (f, t) => {
				const { session } = sitting(f, IDLE_MS * 3, "working");
				held(f, t, session);
				expect(await conditionOf(f)).toBeUndefined();
			}));

		test("a blocked flight with a claimed ticket shows blocked", () =>
			tower(async (f, t) => {
				const { session } = sitting(f, IDLE_MS * 3, "blocked");
				held(f, t, session);
				expect(await conditionOf(f)).toBe("blocked");
			}));

		test("a flight whose plan is held shows held, not idle", () =>
			tower(async (f, t) => {
				const { a, session } = sitting(f, IDLE_MS * 3);
				held(f, t, session);
				t.identify(session, a.terminal, OMP);
				seedPlan(t, OMP, f.clock.now, { hold: true });
				expect(await conditionOf(f)).toBe("held");
			}));

		test("an hc get that fails leaves no condition, and status answers", () =>
			tower(async (f, t) => {
				const { a, session } = sitting(f, IDLE_MS * 3);
				held(f, t, session);
				f.world.failHc("get", "internal", undefined, a.terminal);
				const [shown] = (await statusJson(f)).flights;
				expect(shown).toMatchObject({ id: "a", session: "live", activity: "idle" });
				expect(shown).not.toHaveProperty("condition");
				expect(asked(f, a).length).toBeGreaterThan(0);
			}));

		test("an hc get with no status_ms leaves no condition", () =>
			tower(async (f, t) => {
				const { session } = sitting(f, undefined);
				held(f, t, session);
				expect(await conditionOf(f)).toBeUndefined();
			}));

		test("a flight's own status reads the condition and releases nothing", () =>
			tower(async (f, t) => {
				const { session } = sitting(f, IDLE_MS);
				const n = held(f, t, session);
				f.ctx.env = { ...f.ctx.env, AIRPORT_FLIGHT: "a", AIRPORT_SPACE: "sp1" };
				expect(await conditionOf(f)).toBe("idle");
				expect(t.get(n).state).toBe("claimed");
			}));
	});

	describe("a flight plan's line and the condition held", () => {
		/** A live flight in `worktree`, whose agent shows `status`; its session row records the omp session `omp-<id>` unless `identified` is false. */
		const flying = (f: Fixture, t: Tickets, id: string, worktree: string | undefined, { status = "idle", identified = true } = {}): Flight => {
			const added = addFlight(f, id, { title: "Nightly export" });
			f.world.setState(added.terminal, "live", status);
			const session = register(f, added, worktree);
			if (identified) t.identify(session, added.terminal, `omp-${id}`);
			return added;
		};
		const FOUR_MINUTES = 240_000;

		test("a live flight whose plan is held has the condition held and the plan's line, below one line that says the plan's words are the pilot's", () =>
			tower(async (f, t) => {
				const a = flying(f, t, "a", f.linked);
				seedPlan(t, "omp-a", f.clock.now - FOUR_MINUTES, { hold: true });
				const [shown] = (await statusJson(f)).flights;
				expect(shown).toMatchObject({ id: "a", session: "live", condition: "held", planHolds: 1 });
				// What a flight's `flight status` reads has the condition and no plan line.
				expect(shown).not.toHaveProperty("plan");
				const lines = (await runOp("status", {}, f.ctx)).split("\n");
				expect(lines.slice(1, 6)).toEqual([PLAN_MARK, "- a [live] Nightly export", `  repo alpha, terminal ${a.terminal} (idle), worktree ${f.linked}, omp session omp-a`, COPY_LINE, "  condition: held"]);
				expect(lines[6]).toMatch(/^  plan 1 "Nightly export" \(210\) · .*held: failed 4m · failed checks 2 · holds 1$/);
			}));

		test("a plan that is not held shows its line and no condition, and an answer that lifts the hold takes the condition away", () =>
			tower(async (f, t) => {
				flying(f, t, "a", f.linked);
				seedPlan(t, "omp-a", f.clock.now - FOUR_MINUTES, { hold: true });
				expect((await statusJson(f)).flights[0].condition).toBe("held");
				expect(t.plans.act("omp-a", { do: "answer", action: "continue", words: "go on", holds: 1 }, "controller", f.clock.now)).toHaveProperty("plan");
				const [shown] = (await statusJson(f)).flights;
				expect(shown).not.toHaveProperty("condition");
				const text = await runOp("status", {}, f.ctx);
				expect(text).toContain('\n  plan 1 "Nightly export" (210) · ');
				expect(text).not.toContain("held:");
			}));

		for (const [name, status, where, condition] of [
			["blocked on a dialog", "blocked", "linked", "blocked"],
			["in an error", "error", "linked", "error"],
			["in the main checkout", "working", "main", "unplaced"],
		] as const) {
			test(`a held plan of a flight ${name} leaves that condition, which is more pressing, and still shows the plan's line`, () =>
				tower(async (f, t) => {
					flying(f, t, "a", { linked: f.linked, main: f.repo }[where], { status });
					seedPlan(t, "omp-a", f.clock.now - FOUR_MINUTES, { hold: true });
					expect((await statusJson(f)).flights[0].condition).toBe(condition);
					expect(await runOp("status", {}, f.ctx)).toContain(`\n  condition: ${condition}\n  plan 1 "Nightly export" (210) · `);
				}));
		}

		test("an ended flight shows no plan line, however its last session left it, and the condition ended", () =>
			tower(async (f, t) => {
				const a = endedFlight(f);
				t.identify(register(f, a, f.linked), a.terminal, "omp-a");
				seedPlan(t, "omp-a", f.clock.now, { hold: true });
				const [shown] = (await statusJson(f)).flights;
				expect(shown).toMatchObject({ session: "ended", condition: "ended" });
				expect(await runOp("status", {}, f.ctx)).not.toContain("\n  plan ");
			}));

		for (const [name, identified] of [
			["no omp session id yet", false],
			["no plan filed", true],
		] as const) {
			test(`a flight with ${name} shows no plan line and no condition`, () =>
				tower(async (f, t) => {
					flying(f, t, "a", f.linked, { identified });
					const [shown] = (await statusJson(f)).flights;
					expect(shown).not.toHaveProperty("condition");
					const text = await runOp("status", {}, f.ctx);
					expect(text).not.toContain("\n  plan ");
					expect(text).not.toContain(PLAN_MARK);
				}));
		}

		test("a flight whose plan document cannot be read shows no plan line and no condition, and the line of another flight is intact", () =>
			tower(async (f, t) => {
				flying(f, t, "a", f.linked);
				flying(f, t, "b", undefined);
				seedPlan(t, "omp-a", f.clock.now, { hold: true });
				seedPlan(t, "omp-b", f.clock.now);
				const db = new Database(path.join(f.ctx.home, TICKET_FILE));
				db.run("UPDATE flight_plans SET doc = 'x' WHERE session = 'omp-a'");
				db.close();
				const flights = (await statusJson(f)).flights;
				expect(flights.find(({ id }) => id === "a")).not.toHaveProperty("condition");
				const plans = (await runOp("status", {}, f.ctx)).split("\n").filter(text => text.startsWith("  plan "));
				expect(plans).toHaveLength(1);
				expect(plans[0]).toContain('plan 2 "Nightly export" (210) · ');
			}));

		test("a plan's objective is quoted on one line, with its control characters taken out and the bidirectional ones made harmless", () =>
			tower(async (f, t) => {
				flying(f, t, "a", f.linked);
				seedPlan(t, "omp-a", f.clock.now, { objective: "Export\u001b]0;owned\u0007 \u009b2J \u202enow" });
				const text = await runOp("status", {}, f.ctx);
				expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202e]/);
				expect(text).toContain('plan 1 "Export]0;owned 2J \ufffdnow" (210)');
			}));

		test("one marking line stands above the plan lines of several flights, and a flight with no plan has none", () =>
			tower(async (f, t) => {
				for (const id of ["a", "b"]) {
					flying(f, t, id, undefined);
					seedPlan(t, `omp-${id}`, f.clock.now);
				}
				addFlight(f, "c");
				const lines = (await runOp("status", {}, f.ctx)).split("\n");
				expect(lines.filter(text => text === PLAN_MARK)).toHaveLength(1);
				expect(lines[1]).toBe(PLAN_MARK);
				expect(lines.filter(text => text.startsWith("  plan "))).toHaveLength(2);
			}));
	});

	test("the store file's bytes are the same after status, whatever the flights' conditions", () =>
		tower(async (f, t) => {
			held(f, t, register(f, endedFlight(f, "a")));
			register(f, addFlight(f, "b"), f.repo);
			addFlight(f, "c", { launched: f.clock.now - 500_000 });
			f.world.setState(addFlight(f, "d").terminal, "live", null);
			for (const [id, status] of [["e", "blocked"], ["f", "error"]]) {
				const added = addFlight(f, id);
				f.world.setState(added.terminal, "live", status);
				register(f, added, f.linked);
			}
			f.clock.now += 30_000;
			const before = storeText(f);
			await runOp("status", {}, f.ctx);
			await runOp("status", { json: true }, f.ctx);
			f.world.failHc("ls", "internal");
			await runOp("status", {}, f.ctx);
			expect(storeText(f)).toBe(before);
		}));

	test("the store file's bytes are the same after status run with AIRPORT_FLIGHT set", () =>
		tower(async (f, t) => {
			held(f, t, register(f, endedFlight(f, "a")));
			addFlight(f, "b");
			f.ctx.env = { ...f.ctx.env, AIRPORT_FLIGHT: "b", AIRPORT_SPACE: "sp1" };
			const before = storeText(f);
			expect(await runOp("status", {}, f.ctx)).toContain("Tower alpha: 2 flights, airport none (no version file)");
			expect(storeText(f)).toBe(before);
		}));

	test("an unreadable terminal list gives no condition to any flight, whatever its session row and its age say, and still shows the row's worktree", () =>
		tower(async (f) => {
			register(f, addFlight(f, "a"), f.repo);
			addFlight(f, "b", { launched: f.clock.now - 500_000 });
			register(f, addFlight(f, "c", { launched: f.clock.now - 500_000 }), f.linked);
			f.world.failHc("ls", "internal");
			const { flights } = await statusJson(f);
			expect(flights.map(shown => shown.session)).toEqual(["unknown", "unknown", "unknown"]);
			for (const shown of flights) expect(shown).not.toHaveProperty("condition");
			expect(flights.map(shown => shown.worktree)).toEqual([f.repo, undefined, f.linked]);
		}));

	test("an unreadable terminal list shows every flight as unknown whatever hc says is wrong", () =>
		tower(async (f, t) => {
			const a = endedFlight(f);
			const n = held(f, t, register(f, a));
			for (const kind of ["not_found", "denied", "blocked", "internal"]) {
				f.world.failHc("ls", kind);
				expect((await statusJson(f)).flights.map(shown => shown.session)).toEqual(["unknown"]);
				expect(t.get(n).state).toBe("claimed");
			}
		}));

	test("an unreadable terminal list still shows the holds of each flight and the queues, and ends with the line that says so", () =>
		tower(async (f, t) => {
			const a = addFlight(f, "a");
			const session = register(f, a, f.linked);
			const mine = held(f, t, session);
			const waiting = queued(f, t);
			f.world.failHc("ls", "internal");
			expect(await runOp("status", {}, f.ctx)).toBe(
				[
					"Tower alpha: 1 flight, airport none (no version file)",
					"- a [unknown] a",
					`  repo alpha, terminal ${a.terminal}, worktree ${f.linked}`,
					COPY_LINE,
					`  holds: #${mine} claimed`,
					"",
					"Queue of alpha",
					`ready: #${waiting}`,
					"new: none",
					"done: none",
					"",
					"The terminals could not be read: flights are shown as unknown.",
				].join("\n"),
			);
		}));

	test("the worktree of an ended session's row is shown, in the text and in the JSON", () =>
		tower(async (f) => {
			const a = endedFlight(f);
			register(f, a, f.linked);
			expect((await statusJson(f)).flights[0]).toMatchObject({ session: "ended", condition: "ended", worktree: f.linked });
			expect(await runOp("status", {}, f.ctx)).toContain(`- a [ended] a\n  repo alpha, terminal ${a.terminal}, worktree ${f.linked}\n${COPY_LINE}\n  condition: ended\n`);
		}));

	test("the omp session id of a flight's row is shown after the worktree, in the text and in the JSON, and a flight whose row has none shows none", () =>
		tower(async (f) => {
			const a = endedFlight(f);
			const b = endedFlight(f, "b");
			const session = register(f, a, f.linked);
			register(f, b, f.linked);
			const t = ticketsOf(f);
			try {
				t.identify(session, a.terminal, "0198a1b2c3d4");
			} finally {
				t.dispose();
			}
			const [first, second] = (await statusJson(f)).flights;
			expect(first).toMatchObject({ id: "a", omp: "0198a1b2c3d4" });
			expect(second).not.toHaveProperty("omp");
			const text = await runOp("status", {}, f.ctx);
			expect(text).toContain(`- a [ended] a\n  repo alpha, terminal ${a.terminal}, worktree ${f.linked}, omp session 0198a1b2c3d4\n`);
			expect(text).toContain(`- b [ended] b\n  repo alpha, terminal ${b.terminal}, worktree ${f.linked}\n`);
		}));

	test("a session row that names the main checkout by another spelling of its path is unplaced", () =>
		tower(async (f) => {
			const alias = path.join(path.dirname(f.repo), "main-alias");
			fs.symlinkSync(f.repo, alias);
			register(f, addFlight(f, "a"), `${f.repo}/`);
			register(f, addFlight(f, "b"), alias);
			expect((await statusJson(f)).flights.map(shown => shown.condition)).toEqual(["unplaced", "unplaced"]);
		}));

	test("a session row that names a subfolder of the main checkout is unplaced, while a linked worktree nested inside the main checkout is not", () =>
		tower(async (f) => {
			const inside = path.join(f.repo, "sub");
			const nestedWt = path.join(f.repo, "worktrees", "wt-1");
			const nestedSub = path.join(nestedWt, "sub");
			for (const dir of [inside, nestedSub]) fs.mkdirSync(dir, { recursive: true });
			fs.writeFileSync(path.join(nestedWt, ".git"), "gitdir: ../../.git/worktrees/wt-1\n");
			register(f, addFlight(f, "a"), inside);
			register(f, addFlight(f, "b"), nestedSub);
			const [inMain, inNested] = (await statusJson(f)).flights;
			expect([inMain.worktree, inMain.condition]).toEqual([f.repo, "unplaced"]);
			expect(inNested.worktree).toBe(nestedWt);
			expect(inNested).not.toHaveProperty("condition");
		}));

	test("a custom-command copy or folder flight under an ancestor .git entry keeps its recorded folder without walking up", () =>
		tower(async (f) => {
			const customSub = path.join(f.linked, "sub");
			const folderSub = path.join(f.repo, "plain-sub");
			for (const dir of [customSub, folderSub]) fs.mkdirSync(dir, { recursive: true });
			const custom = addFlight(f, "a", { copy: { path: customSub, branch: "", base: "", custom: "20260101-000000" } });
			const plain = addFlight(f, "b", { repo: { key: `folder:${folderSub}`, label: "plain-sub", main: folderSub, folder: true }, copy: { path: folderSub, branch: "", base: "" } });
			register(f, custom, customSub);
			register(f, plain, folderSub);
			const [shownCustom, shownPlain] = (await statusJson(f)).flights;
			expect(shownCustom.worktree).toBe(customSub);
			expect(shownCustom).not.toHaveProperty("condition");
			expect(shownPlain.worktree).toBe(folderSub);
		}));

	test("a session row that names a folder that differs from the main checkout only in the case of a letter is not unplaced", () =>
		tower(async (f) => {
			const twin = capitalTwin(f);
			register(f, addFlight(f, "a"), twin);
			const [shown] = (await statusJson(f)).flights;
			expect(shown.worktree).toBe(twin);
			expect(shown).not.toHaveProperty("condition");
		}));

	test("a flight whose main checkout is gone is judged by the path as stored", () =>
		tower(async (f) => {
			const gone = path.join(f.state, "gone-main");
			const repo = { key: key(f), label: "alpha", main: gone };
			register(f, addFlight(f, "a", { repo }), gone);
			register(f, addFlight(f, "b", { repo }), f.linked);
			expect((await statusJson(f)).flights.map(shown => shown.condition)).toEqual(["unplaced", undefined]);
		}));

	test("an agent status is a condition only when it is exactly blocked or error", () =>
		tower(async (f) => {
			for (const status of ["Blocked", "ERROR"]) {
				const added = addFlight(f, status.toLowerCase());
				f.world.setState(added.terminal, "live", status);
				register(f, added, `${f.linked}-${added.id}`); // each its own: one worktree for two would be a condition of its own
			}
			const { flights } = await statusJson(f);
			expect(flights.map(shown => shown.activity)).toEqual(["Blocked", "ERROR"]);
			for (const shown of flights) expect(shown).not.toHaveProperty("condition");
		}));

	test("an empty agent status is an agent status: the session is live and the JSON shows the activity as an empty string", () =>
		tower(async (f) => {
			const a = addFlight(f, "a");
			f.world.setState(a.terminal, "live", "");
			register(f, a, f.linked);
			expect((await statusJson(f)).flights[0]).toMatchObject({ id: "a", session: "live", activity: "" });
		}));

	test("an agent status that only begins or ends like blocked or error, or has blanks around it, is no condition and is shown as it is", () =>
		tower(async (f) => {
			const shows = ["blocked now", "errors", " blocked", "error ", "blocked\n"];
			shows.forEach((status, index) => {
				const added = addFlight(f, `l${index}`);
				f.world.setState(added.terminal, "live", status);
				register(f, added, `${f.linked}-${added.id}`);
			});
			const { flights } = await statusJson(f);
			expect(flights.map(shown => shown.activity)).toEqual(shows);
			for (const shown of flights) expect(shown).not.toHaveProperty("condition");
		}));

	test("the text shows an activity as it is, blanks around it included", () =>
		tower(async (f) => {
			const a = addFlight(f, "a");
			f.world.setState(a.terminal, "live", " working ");
			expect(await runOp("status", {}, f.ctx)).toContain(`  repo alpha, terminal ${a.terminal} ( working )\n`);
		}));

	test("a session row whose worktree is an empty string names none: the text and the JSON show no worktree", () =>
		tower(async (f) => {
			const a = addFlight(f, "a");
			registerEmpty(f, a);
			expect(await runOp("status", {}, f.ctx)).toContain(`  repo alpha, terminal ${a.terminal} (working)\n`);
			expect((await statusJson(f)).flights[0]).not.toHaveProperty("worktree");
		}));
});
